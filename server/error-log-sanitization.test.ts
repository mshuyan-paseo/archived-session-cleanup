import { describe, expect, test, vi } from "vitest";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PaseoApi } from "@getpaseo/client";

import { recheckLiveBeforeDelete, type ArchivedAgentRecord } from "./cleanup";
import { cleanupArchivedSessions, cleanupResultFromReceipt } from "./service";
import { createRecordEngine } from "./cleanup/record-engine";
import { capText, sanitizeDisplayText } from "../shared/sanitize";
import { createOperationManager } from "./operation-manager";
import { runConsistencyAudit, runConsistencyRepair } from "./audit/reconciler";
import { createArchiveGuard } from "./safety/archive-guard";
import { createPaseoGateway, type PaseoAgentRecord } from "./paseo/gateway";
import { createSessionObserver } from "./state/session-observer";

/**
 * Dispatch 65-A R2-G1-04 (C2): every ASC error-log exit must converge on the repo's
 * redact + length-cap contract. A raw Error object / unredacted message must never reach a
 * log call. These tests inject secret-bearing failures into REAL modules and capture the
 * logger arguments, asserting (a) no credential material survives and (b) only strings are
 * logged (never a raw Error object, whose .message/stack would bypass redaction).
 */

const SECRET =
  "dial failed: token=abc123secret Bearer eyJhbGciOi.verylongtoken https://user:pass123@host.example:6767/ws";

function expectSanitized(args: unknown[]) {
  // No raw Error/object may be passed straight to a log call.
  for (const arg of args) {
    expect(typeof arg).toBe("string");
  }
  const joined = args.map((a) => String(a)).join(" ");
  expect(joined).not.toContain("abc123secret");
  expect(joined).not.toContain("eyJhbGciOi.verylongtoken");
  expect(joined).not.toContain("pass123");
  expect(joined).not.toContain("user:pass123");
  expect(joined).toContain("<REDACTED>");
  // Length-capped (repo audit cap is 500; allow a small margin for the prefix/id args).
  expect(joined.length).toBeLessThanOrEqual(700);
}

describe("R2-G1-04 error-log exits converge on redact + cap", () => {
  test("archive-guard refresh failure logs a sanitized string, never the raw error", async () => {
    const captured: unknown[][] = [];
    const guard = createArchiveGuard({ logger: { warn: (...args: unknown[]) => captured.push(args) } });
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error(SECRET);
          },
          archive: async () => ({ archivedAt: "2026-12-20T00:00:00.000Z" }),
        }),
      },
    } as unknown as PaseoApi;
    const gateway = { listAgents: vi.fn(async () => []) } as never;
    const outcome = await guard.archiveAgentSafely({ paseo, gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(captured.length).toBeGreaterThan(0);
    for (const args of captured) expectSanitized(args);
  });

  test("session-observer resurrection dequeue failure logs a sanitized string", async () => {
    const captured: unknown[][] = [];
    const ledger = {
      loaded: true,
      hasRevocable: () => true,
      transact: async () => {
        throw new Error(SECRET);
      },
    };
    const observer = createSessionObserver({
      ledger: ledger as never,
      logger: { warn: (...args: unknown[]) => captured.push(args) },
    });
    const record = {
      id: "revived",
      provider: "codex",
      cwd: "x",
      workspaceId: null,
      title: null,
      archivedAt: null,
      persistence: null,
      runtimeInfo: null,
      labels: null,
      background: false,
      status: "idle",
      waitingOn: null,
      backgroundWork: null,
    } as PaseoAgentRecord;
    observer.applyUpdate(record);
    await observer.flushResurrectionDequeues();
    expect(captured.length).toBeGreaterThan(0);
    for (const args of captured) expectSanitized(args);
  });
});

/**
 * Dispatch 89-A R3-G1-03 (C2 display convergence): the SAME secret-bearing provider CLI
 * stderr that is redacted before the durable audit trail must ALSO be redacted before it
 * reaches a user-visible surface — CleanupResult.error, OperationSnapshot.error,
 * RepairResult.error and the audit/gateway warnings rendered verbatim by the client.
 * These inject a secret-bearing failure into the REAL modules and assert the display text
 * is redacted + length-capped while keeping a readable diagnostic summary.
 */
const SECRET_CLI =
  "agy conversations clean failed: account user@example.com Bearer eyJhbGciOiJIUzI1NiJ9.supersecrettoken api_key=sk-live-abcdef123456 https://user:pass123@host.example:6767/ws";

function expectSanitizedText(text: string | null | undefined) {
  expect(typeof text).toBe("string");
  const s = String(text);
  expect(s).not.toContain("user@example.com");
  expect(s).not.toContain("supersecrettoken");
  expect(s).not.toContain("sk-live-abcdef123456");
  expect(s).not.toContain("pass123");
  expect(s).toContain("<REDACTED>");
  // Readable diagnostic prefix survives; redacted text stays length-capped.
  expect(s.length).toBeLessThanOrEqual(600);
}

const localHosts = () =>
  ({ hosts: { list: async () => ({ self: { serverId: "srv_local", label: "local" }, hosts: [] }) } }) as unknown as PaseoApi;

describe("89-A R3-G1-03 display/result error exits converge on redact + cap", () => {
  test("cleanup provider_failed result.error is redacted, never the raw CLI stderr", async () => {
    const rec = {
      id: "a1",
      provider: "antigravity",
      cwd: "x",
      archivedAt: "2026-12-20T00:00:00.000Z",
      persistence: { provider: "antigravity", sessionId: "11111111-2222-3333-4444-555555555555" },
    } as ArchivedAgentRecord;
    const adapter = {
      id: "antigravity",
      matches: (provider: string) => provider === "antigravity",
      hardDelete: true,
      inspect: async () => ({ verdict: "present" as const, residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }] }),
      purge: async () => {
        throw new Error(SECRET_CLI);
      },
    };
    const engine = createRecordEngine({
      ledger: {} as never,
      getAdapter: (provider) => (provider === "antigravity" ? (adapter as never) : null),
      guardArchived: async () => ({ ok: true }),
      deletePaseoAgent: async () => {},
    });
    const receipt = await engine.cleanupArchived(rec);
    const result = cleanupResultFromReceipt(receipt, rec);
    expect(result.status).toBe("provider_failed");
    expectSanitizedText(result.error);
    expectSanitizedText(receipt.error);
  });

  test("operation-manager failed snapshot.error is redacted, never the raw engine error", async () => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      createAuditDependencies: () => ({}) as never,
      createCleanupDependencies: () =>
        ({ gateway: { listLocalAgents: async () => { throw new Error(SECRET_CLI); } } as never, engine: {} as never }) as never,
    });
    const snap = manager.start({ kind: "cleanup", agentIds: ["a1"] });
    let cur = manager.status(snap.id)!;
    while (cur.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 5));
      cur = manager.status(snap.id)!;
    }
    expect(cur.status).toBe("failed");
    expectSanitizedText(cur.error);
    await manager.dispose();
  });

  test("audit report.warnings embed a redacted agent-list failure, never the raw error", async () => {
    const report = await runConsistencyAudit({
      paseo: localHosts(),
      gateway: {
        listAgents: async () => { throw new Error(SECRET_CLI); },
        listLocalAgents: async () => { throw new Error(SECRET_CLI); },
        resolveWorkspaceStatuses: async () => ({ statuses: new Map(), warnings: [] }),
      } as never,
      ledger: { load: async () => {}, committed: () => ({ version: 2, nextGeneration: 1, records: [] }) } as never,
      engine: {} as never,
      adapters: [],
      collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
    });
    expect(report.warnings.length).toBeGreaterThan(0);
    expectSanitizedText(report.warnings.join(" "));
  });

  test("repair archive-failed result.error is redacted, never the raw guard error", async () => {
    const orphan = {
      id: "T",
      provider: "dsh",
      cwd: "x",
      workspaceId: "ws-archived",
      title: null,
      archivedAt: null,
      persistence: null,
      runtimeInfo: null,
      labels: null,
      background: false,
      status: "idle",
      waitingOn: null,
      backgroundWork: null,
    } as PaseoAgentRecord;
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      {
        paseo: localHosts(),
        gateway: {
          listAgents: async () => [orphan],
          listLocalAgents: async () => [orphan],
          resolveWorkspaceStatuses: async (_p: PaseoApi, ids: readonly string[]) =>
            ({ statuses: new Map(ids.map((id) => [id, "archived" as const])), warnings: [] }),
        } as never,
        ledger: { load: async () => {}, committed: () => ({ version: 2, nextGeneration: 1, records: [] }) } as never,
        engine: {} as never,
        adapters: [],
        archiveAgent: async () => { throw new Error(SECRET_CLI); },
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      },
    );
    const failed = report.results.find((r) => r.status === "failed");
    expect(failed).toBeTruthy();
    expectSanitizedText(failed!.error);
  });

  test("gateway workspace-membership warnings embed a redacted failure, never the raw error", async () => {
    // G1-05: the active workspace list rides the managed connection; inject
    // the client/API factories so the failing workspaces.list stays hermetic.
    const home = await mkdtemp(path.join(tmpdir(), "asc-sanitize-membership-"));
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
    try {
      const daemon = {
        isConnected: false,
        connect: vi.fn(async () => {
          daemon.isConnected = true;
        }),
        close: vi.fn(async () => {}),
        deleteAgent: vi.fn(async () => {}),
        listArchivedWorkspaces: vi.fn(async () => ({ workspaces: [], hasMore: false })),
        subscribe: vi.fn(() => () => {}),
      };
      const api = {
        workspaces: { list: async () => { throw new Error(SECRET_CLI); } },
        dispose: vi.fn(async () => {}),
      };
      const gw = createPaseoGateway({
        paseoHome: home,
        createDaemonClient: () => daemon as never,
        createApi: () => api as never,
      });
      const res = await gw.resolveWorkspaceStatuses({} as never, ["ws-1"]);
      expect(res.warnings.length).toBeGreaterThan(0);
      expectSanitizedText(res.warnings.join(" "));
      await gw.dispose();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

/**
 * Dispatch 93 (R4-A-01): EVERY CleanupResult.error leaving service.ts settle() or cleanup.ts
 * result() must be redacted AND strictly <=500 chars (marker counted within the cap), no matter
 * which construction site produced it. The Antigravity batch paseo_failed site (service.ts:471)
 * formerly used the raw adapters/util errorMessage; the prefix-concatenation refusal paths
 * (cleanup.ts:239/261) could exceed the cap because the prefix rode ON TOP of an inner cap.
 * These inject a secret-bearing >600-char failure into the REAL modules and assert the display
 * contract at the exit boundary, plus guard idempotence (double funnel application is stable).
 */
const SECRET_LONG =
  "agy conversations clean failed: " +
  "account user@example.com Bearer eyJhbGciOiJIUzI1NiJ9.supersecrettoken api_key=sk-live-abcdef123456 https://user:pass123@host.example:6767/ws ".repeat(6);

function expectDisplaySafe(text: string | null | undefined) {
  expect(typeof text).toBe("string");
  const s = String(text);
  expect(s).not.toContain("user@example.com");
  expect(s).not.toContain("supersecrettoken");
  expect(s).not.toContain("sk-live-abcdef123456");
  expect(s).not.toContain("pass123");
  expect(s).toContain("<REDACTED>");
  // Dispatch 93: STRICT total-length bound, truncation marker included.
  expect(s.length).toBeLessThanOrEqual(500);
}

describe("93 R4-A-01: CleanupResult.error exit-boundary guard (batch + prefix + strict cap)", () => {
  test("batch paseo_failed after confirmed native delete is redacted and strictly capped at the settle exit", async () => {
    const rec = {
      id: "a1",
      provider: "antigravity",
      cwd: "x",
      archivedAt: "2026-12-20T00:00:00.000Z",
      persistence: { provider: "antigravity", sessionId: "11111111-2222-3333-4444-555555555555" },
    } as ArchivedAgentRecord;
    let purged = false;
    const adapter = {
      id: "antigravity",
      matches: (provider: string) => provider === "antigravity",
      hardDelete: true,
      inspect: async () =>
        purged
          ? { verdict: "clean" as const }
          : { verdict: "present" as const, residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }] },
      purge: async () => {
        purged = true;
        return {};
      },
    };
    const engine = createRecordEngine({
      ledger: {} as never,
      now: () => new Date("2026-12-24T00:00:00.000Z"),
      getAdapter: (provider) => (provider === "antigravity" ? (adapter as never) : null),
      guardArchived: async () => ({ ok: true }),
      deletePaseoAgent: async () => {
        throw new Error(SECRET_LONG);
      },
    });
    const audited: unknown[] = [];
    const outcome = await cleanupArchivedSessions(["a1"], {
      gateway: {
        listLocalAgents: async () => [rec],
      } as never,
      engine,
      onResult: (r) => {
        audited.push(r);
      },
    });
    const failed = outcome.results.find((r) => r.agentId === "a1");
    expect(failed?.status).toBe("paseo_failed");
    expect(failed?.providerDeleted).toBe(true);
    expect(failed?.paseoDeleted).toBe(false);
    expectDisplaySafe(failed?.error);
    expect(String(failed?.error)).toContain("agy conversations clean failed");
    // The same sanitized text travels to the per-item audit sink (onResult), never the raw one.
    expect(audited.length).toBe(1);
    expectDisplaySafe((audited[0] as { error: string | null }).error);
    expectDisplaySafe(failed?.receipt?.error);
  });

  test("pre-delete refresh refusal prefix path is redacted and strictly capped at the result exit", async () => {
    const rec = {
      id: "a2",
      provider: "antigravity",
      cwd: "x",
      archivedAt: "2026-12-20T00:00:00.000Z",
      persistence: { provider: "antigravity", sessionId: "22222222-3333-4444-5555-666666666666" },
    } as ArchivedAgentRecord;
    const outcome = await recheckLiveBeforeDelete({
      paseo: { agents: { ref: () => ({ refresh: async () => null }) } } as never,
      gateway: {
        refreshAgent: async () => {
          throw new Error(SECRET_LONG);
        },
        listAgents: async () => [rec],
        listLocalAgents: async () => [rec],
      } as never,
      record: rec,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.result.status).toBe("provider_failed");
    expectDisplaySafe(outcome.result.error);
    expect(String(outcome.result.error)).toContain("Pre-delete live refresh failed");
  });

  test("static refusal strings pass the exit guards unchanged", async () => {
    const rec = {
      id: "a3",
      provider: "antigravity",
      cwd: "x",
      archivedAt: "2026-12-20T00:00:00.000Z",
      persistence: { provider: "antigravity", sessionId: "shared-native" },
    } as ArchivedAgentRecord;
    const adapter = {
      id: "antigravity",
      matches: (provider: string) => provider === "antigravity",
      hardDelete: true,
      inspect: async () => ({ verdict: "present" as const, residues: [{ category: "x", location: "y" }] }),
      purge: async () => ({}),
    };
    const engine = createRecordEngine({
      ledger: {} as never,
      getAdapter: (provider) => (provider === "antigravity" ? (adapter as never) : null),
      guardArchived: async () => ({ ok: false, status: "skipped", reason: "provider_shared" }),
      deletePaseoAgent: async () => {},
    });
    const receipt = await engine.cleanupArchived(rec);
    const result = cleanupResultFromReceipt(receipt, rec);
    expect(receipt.status).toBe("skipped");
    expect(receipt.reason).toBe("provider_shared");
    expect(result.status).toBe("provider_shared");
    expect(result.error).toBe("Provider session is shared by another Paseo record");
  });

  test("display funnel is idempotent and capText counts the marker within the cap", () => {
    const once = sanitizeDisplayText(SECRET_LONG);
    expect(sanitizeDisplayText(once)).toBe(once);
    const capped = capText("x".repeat(900), 500);
    expect(capped.length).toBe(500);
    expect(capped.endsWith("…[truncated]")).toBe(true);
    expect(capText("short", 500)).toBe("short");
  });
});
