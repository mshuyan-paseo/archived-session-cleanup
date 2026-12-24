/**
 * Dispatch 102-A F1-01: worst-case timing adversarial regression for the
 * Antigravity batch-CLI failure fallback in `cleanupArchivedSessions`.
 *
 * Root cause (audit-101-f1 §2.4): the fallback branch reused the shard-time
 * snapshot `candidate.allRecords` captured BEFORE `deleteNativeBatch` ran. A
 * sharer claiming the native session DURING the batch execution window (batch
 * CLI fails on a write lock, the adapter's internal per-item fallback also
 * fails, then the service-level per-item fallback runs seconds later) was
 * invisible to that stale snapshot, so `cleanupArchivedAgent` deleted native
 * data now owned by a live session — asymmetric with the reconciler's
 * `deleteAndAudit`, which re-reads the live list immediately before every
 * fallback delete (G1-01 ③).
 *
 * These tests drive the REAL batch path: the real `antigravityAdapter` with
 * its real `deleteNativeBatch` (pre-probe + batch CLI + post-probe; any target
 * it cannot confirm-gone stays UNSETTLED — M2, dispatch 137-A, no internal
 * physical delete) on a sandbox disk with a
 * real `node:sqlite` fixture store; the CLI is intercepted ONLY at the shared
 * `runProviderCommand` boundary (never a real spawn). The worst-case injection
 * lands INSIDE the batch CLI call itself — after the shard re-check captured
 * its snapshot, while the batch is failing — never an idealized
 * "verify-then-event" order. The old code deletes the claimed target (red);
 * the fix re-runs `recheckLiveBeforeDelete` through the SAME gated reader
 * immediately before the fallback delete and refuses it (green), keeping both
 * the native data and the Paseo record. A control case proves the guard does
 * not over-reject: a batch failure without a new sharer still falls back and
 * deletes normally.
 *
 * Fixture pattern mirrors reconciler-execution-guard.test.ts (mkdtemp sandbox
 * root via the authoritative ANTIGRAVITY_HOME env override, node:sqlite
 * fixture, counting CLI mock).
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { antigravityAdapter } from "./adapters/antigravity";
import type { CleanupResult } from "./cleanup";
import type { LiveListGuard } from "./live-list";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import { cleanupArchivedSessions } from "./service";

// Intercept the CLI at the shared util boundary (never a real spawn). Every
// other util export (sleep / lock-error classification) stays REAL so the
// adapter's lock-error classification and failure semantics run untouched.
const cliMocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./adapters/util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./adapters/util")>();
  return { ...actual, runProviderCommand: cliMocks.run };
});

let home: string;
let root: string;
let liveAgents: PaseoAgentRecord[];
let gateway: PaseoGateway;
let guardState: { seq: number; healthy: boolean };
let guard: LiveListGuard;
let locked: boolean;
let failReads: boolean;
let injected: boolean;
let inject: (() => void | Promise<void>) | null;
let cliCalls: string[][];
let settled: CleanupResult[];
let batchSpy: ReturnType<typeof vi.spyOn>;

// The production per-target refresh guard is active: agents.ref exists.
const paseo = { agents: { ref: vi.fn(() => ({ reload: vi.fn() })) } } as unknown as PaseoApi;

function uuid(n: number): string {
  return `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, "0")}`;
}

interface FixtureDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  close(): void;
}
async function openFixtureDb(dbPath: string): Promise<FixtureDb> {
  const specifier = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (p: string) => FixtureDb };
  return new DatabaseSync(dbPath);
}
async function makeSummaryDb(rows: Array<[string, number]>): Promise<void> {
  await mkdir(root, { recursive: true });
  const db = await openFixtureDb(path.join(root, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
  const insert = db.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)");
  for (const [id, steps] of rows) insert.run(id, steps);
  db.close();
}
async function makeConversationFile(id: string): Promise<void> {
  const convDir = path.join(root, "conversations");
  await mkdir(convDir, { recursive: true });
  await writeFile(path.join(convDir, `${id}.db`), "");
}
async function deleteFromStore(ids: readonly string[]): Promise<void> {
  const db = await openFixtureDb(path.join(root, "conversation_summaries.db"));
  const del = db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?");
  for (const id of ids) del.run(id);
  db.close();
  for (const id of ids) await rm(path.join(root, "conversations", `${id}.db`), { force: true });
}
async function summaryRowExists(id: string): Promise<boolean> {
  const db = await openFixtureDb(path.join(root, "conversation_summaries.db"));
  const rows = db.prepare("SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?").all(id);
  db.close();
  return rows.length > 0;
}

function agRecord(id: string, nativeSessionId: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: "ws-archived",
    title: `Title ${id}`,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider: "antigravity", sessionId: nativeSessionId },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "closed",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

/** A LIVE Paseo agent claiming the native session (the worst-case sharer). */
function sharer(id: string, nativeSessionId: string): PaseoAgentRecord {
  return agRecord(id, nativeSessionId, {
    archivedAt: null,
    workspaceId: "ws-live",
    status: "idle",
  });
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-svc-fallback-guard-"));
  // G1-03 contract: the ANTIGRAVITY_HOME override value IS the data root.
  root = path.join(home, "antigravity-cli");
  liveAgents = [];
  cliCalls = [];
  settled = [];
  locked = true;
  failReads = false;
  injected = false;
  inject = null;
  guardState = { seq: 0, healthy: true };
  guard = { getMutationSeq: () => guardState.seq, isHealthy: () => guardState.healthy };
  // One shared list mock for both gateway read routes (routing itself is
  // proven by the gateway-level projectless suite). A read failure can be
  // armed to land exactly in the fallback window.
  const list = vi.fn(async () => {
    if (failReads) throw new Error("agent list unavailable");
    return [...liveAgents];
  });
  gateway = {
    listAgents: list,
    listLocalAgents: list,
    refreshAgent: vi.fn(async (_paseo: unknown, id: string) => liveAgents.find((agent) => agent.id === id) ?? null),
    deleteAgent: vi.fn(async (agentId: string) => {
      liveAgents = liveAgents.filter((agent) => agent.id !== agentId);
    }),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;

  cliMocks.run.mockReset();
  cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
    cliCalls.push(args);
    // The FIRST CLI call is the batch call: the injection lands inside the
    // batch execution window, after the shard re-check captured its snapshot.
    if (!injected) {
      injected = true;
      await inject?.();
    }
    if (locked) throw new Error("database is locked by another process");
    const ids = args.slice(3);
    await deleteFromStore(ids);
    return { stdout: `Cleaned ${ids.length}`, stderr: "" };
  });

  // The REAL deleteNativeBatch runs end to end (pre-probe, batch CLI,
  // post-probe; unconfirmed targets stay UNSETTLED — M2, dispatch 137-A).
  // The wrapper only models the transient lock window ENDING once the batch
  // phase completes — the service-level fallback then faces a working CLI.
  const realBatch = antigravityAdapter.deleteNativeBatch!.bind(antigravityAdapter);
  batchSpy = vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockImplementation(async (targets, deps) => {
    try {
      return await realBatch(targets, deps);
    } finally {
      locked = false;
    }
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe("Dispatch 102-A F1-01: batch-CLI failure fallback re-verifies live before delete (worst-case timing)", () => {
  test("F1-01: a sharer claiming a target DURING the batch-CLI failure window is refused by the per-item fallback", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    liveAgents = [agRecord("ag-0", z1), agRecord("ag-1", z2)];
    inject = () => {
      liveAgents.push(sharer("late-sharer", z1));
      guardState.seq += 1; // the observation stream sees the create/update
    };

    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
      onResult: (result) => {
        settled.push(result);
      },
    });

    // The real batch path ran: ONE batch CLI call carrying both ids, which
    // failed under the lock; the adapter leaves both targets UNSETTLED (M2).
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(cliCalls[0]!.slice(3)).toEqual([z1, z2]);
    const byId = new Map(outcome.results.map((result) => [result.agentId, result]));
    // The claimed target is refused by the fallback; the still-safe one deletes.
    expect(byId.get("ag-0")).toMatchObject({
      status: "provider_shared",
      providerDeleted: false,
      paseoDeleted: false,
      error: "Provider session is shared by another Paseo record",
      nativeSessionId: z1,
    });
    expect(byId.get("ag-1")).toMatchObject({ status: "deleted", providerDeleted: true, paseoDeleted: true });
    // Native data of the claimed target survives on disk (file + summary row);
    // its Paseo record survives too. The safe target is fully cleaned.
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).resolves.toBeDefined();
    expect(await summaryRowExists(z1)).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "ag-0")).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "late-sharer")).toBe(true);
    await expect(stat(path.join(root, "conversations", `${z2}.db`))).rejects.toThrow();
    expect(await summaryRowExists(z2)).toBe(false);
    expect(liveAgents.some((agent) => agent.id === "ag-1")).toBe(false);
    // The refusal is settled immediately with the real native identity.
    expect(settled.find((result) => result.agentId === "ag-0")).toMatchObject({
      status: "provider_shared",
      nativeSessionId: z1,
    });
  });

  test("F1-01: seq-gated freshness forces a real re-read when the sharer lands within the reader TTL", async () => {
    const z1 = uuid(1);
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    liveAgents = [agRecord("ag-0", z1)];
    inject = () => {
      liveAgents.push(sharer("late-sharer", z1));
      guardState.seq += 1;
    };

    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
    });

    // Single target: the batch fails fast (no internal backoff since M2), so
    // only the mutation-seq bump can force the fresh re-read within the TTL.
    // Reads: batch-head (1) + first reader fetch (2) + fallback refetch (3).
    expect(gateway.listLocalAgents).toHaveBeenCalledTimes(3);
    expect(outcome.results[0]).toMatchObject({
      status: "provider_shared",
      providerDeleted: false,
      paseoDeleted: false,
      nativeSessionId: z1,
    });
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).resolves.toBeDefined();
    expect(await summaryRowExists(z1)).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "ag-0")).toBe(true);
  });

  test("F1-01 control: batch failure without a new sharer still falls back and deletes", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    liveAgents = [agRecord("ag-0", z1), agRecord("ag-1", z2)];
    // No injection: the lock window ends with the batch phase and nothing
    // claims either native session — the fallback must NOT over-reject.

    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
    });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(outcome.results.map((result) => result.status)).toEqual(["deleted", "deleted"]);
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).rejects.toThrow();
    await expect(stat(path.join(root, "conversations", `${z2}.db`))).rejects.toThrow();
    expect(await summaryRowExists(z1)).toBe(false);
    expect(await summaryRowExists(z2)).toBe(false);
    expect(liveAgents).toEqual([]);
  });

  test("F1-01: a live-list re-read failure during the fallback fails closed and keeps native data", async () => {
    const z1 = uuid(1);
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    liveAgents = [agRecord("ag-0", z1)];
    inject = () => {
      failReads = true; // the full-list read breaks exactly in the fallback window
      guardState.seq += 1;
    };

    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
    });

    expect(outcome.results[0]).toMatchObject({
      status: "provider_failed",
      providerDeleted: false,
      paseoDeleted: false,
      nativeSessionId: z1,
    });
    expect(outcome.results[0]!.error).toContain("fail-closed");
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).resolves.toBeDefined();
    expect(await summaryRowExists(z1)).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "ag-0")).toBe(true);
  });

  test("F1-01: a target unarchived DURING the batch-CLI failure window is refused by the fallback", async () => {
    const z1 = uuid(1);
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    liveAgents = [agRecord("ag-0", z1)];
    inject = () => {
      // The user prompted the session mid-batch: the host now reports it live.
      liveAgents = liveAgents.map((agent) => (agent.id === "ag-0" ? { ...agent, archivedAt: null } : agent));
      guardState.seq += 1;
    };

    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
    });

    expect(outcome.results[0]).toMatchObject({
      status: "not_archived",
      providerDeleted: false,
      paseoDeleted: false,
      nativeSessionId: z1,
    });
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).resolves.toBeDefined();
    expect(await summaryRowExists(z1)).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "ag-0")).toBe(true);
  });
});

describe("G1-ASC-01: batch post-delete settle is never aborted or budget-skipped", () => {
  test("G1-ASC-01: abort arriving during deleteNativeBatch still finishes Paseo delete + settle + audit for settled targets, and skips unsettled fallback", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    liveAgents = [agRecord("ag-0", z1), agRecord("ag-1", z2)];
    const controller = new AbortController();
    // Simulate real batch execution physically deleting z1, aborting mid-flight,
    // and leaving z2 unsettled (would require a new per-item fallback delete).
    batchSpy.mockImplementationOnce(async () => {
      await deleteFromStore([z1]);
      controller.abort();
      return new Map<string, "deleted" | "missing" | "unsupported">([[z1, "deleted"]]);
    });

    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      signal: controller.signal,
      onResult: (result) => {
        settled.push(result);
      },
    });

    // z1 was already physically deleted: MUST delete Paseo record, settle and audit.
    expect(gateway.deleteAgent).toHaveBeenCalledWith("ag-0");
    expect(outcome.results.find((r) => r.agentId === "ag-0")).toMatchObject({
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      nativeSessionId: z1,
    });
    expect(settled.find((r) => r.agentId === "ag-0")).toMatchObject({ status: "deleted", nativeSessionId: z1 });
    expect(outcome.remainingIds).not.toContain("ag-0");
    // z2 was NOT deleted by the batch: abort MUST skip its fallback and report it remaining.
    expect(outcome.remainingIds).toContain("ag-1");
    expect(outcome.results.find((r) => r.agentId === "ag-1")).toBeUndefined();
    expect(gateway.deleteAgent).not.toHaveBeenCalledWith("ag-1");
    await expect(stat(path.join(root, "conversations", `${z2}.db`))).resolves.toBeDefined();
  });

  test("G1-ASC-01: budget expiry during deleteNativeBatch still settles already-deleted targets and skips unsettled fallback", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    liveAgents = [
      agRecord("ag-0", z1),
      agRecord("ag-1", z2),
      agRecord("non-existent-head", uuid(9), { archivedAt: null }),
    ];
    let clock = 0;
    batchSpy.mockImplementationOnce(async () => {
      await deleteFromStore([z1]);
      clock = 25_000; // synchronous budget expired during the batch CLI call (processed > 0)
      return new Map<string, "deleted" | "missing" | "unsupported">([[z1, "deleted"]]);
    });

    const outcome = await cleanupArchivedSessions(["non-existent-head", "ag-0", "ag-1"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      now: () => clock,
      budgetMs: 20_000,
      onResult: (result) => {
        settled.push(result);
      },
    });

    expect(gateway.deleteAgent).toHaveBeenCalledWith("ag-0");
    expect(outcome.results.find((r) => r.agentId === "ag-0")).toMatchObject({ status: "deleted", nativeSessionId: z1 });
    expect(settled.find((r) => r.agentId === "ag-0")).toMatchObject({ status: "deleted", nativeSessionId: z1 });
    expect(outcome.remainingIds).not.toContain("ag-0");
    expect(outcome.remainingIds).toContain("ag-1");
    expect(gateway.deleteAgent).not.toHaveBeenCalledWith("ag-1");
  });
});

/**
 * Dispatch 137-A M2 (audit-136-z1 必修): the adapter-INTERNAL per-item fallback
 * bypassed the live shared re-check. F1-01 above modeled the internal fallback
 * ALSO failing (lock held throughout), so the unsettle → service re-check path
 * was exercised. The worst case left open: the batch CLI fails on a transient
 * lock, the lock window ENDS during the adapter's internal lock backoff, and a
 * late sharer claims the same native id meanwhile — the old internal fallback
 * then physically deletes and settles "deleted", and the service finishes the
 * Paseo record deletion WITHOUT any re-check (G1-ASC-01 settled path).
 *
 * Fix contract: the adapter internal fallback never physically deletes / settles;
 * it leaves the targets UNSETTLED so the caller's single-source authoritative
 * re-check (service recheckLiveBeforeDelete / reconciler deleteAndAudit) runs
 * immediately before the per-item fallback delete. These tests drive the REAL
 * adapter + REAL service batch path; the CLI mock fails ONLY the first (batch)
 * call and succeeds afterwards — the exact worst-case lock-release timing.
 */
describe("Dispatch 137-A M2: batch failure with lock release before fallback — internal fallback must not bypass the live re-check", () => {
  test("M2 worst case: late sharer claims z1 while the lock releases → fallback refuses provider_shared, native data intact", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    liveAgents = [agRecord("ag-0", z1), agRecord("ag-1", z2)];
    let cliCallCount = 0;
    cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
      cliCalls.push(args);
      cliCallCount += 1;
      if (cliCallCount === 1) {
        // The injection lands INSIDE the batch CLI failure window — after the
        // shard re-check captured its snapshot, before any fallback delete.
        liveAgents.push(sharer("late-sharer", z1));
        guardState.seq += 1;
        throw new Error("database is locked by another process");
      }
      // The lock window has ENDED: any per-item CLI call now succeeds. The old
      // adapter-internal fallback physically deletes here without a re-check.
      const ids = args.slice(3);
      await deleteFromStore(ids);
      return { stdout: `Cleaned ${ids.length}`, stderr: "" };
    });

    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
      onResult: (result) => {
        settled.push(result);
      },
    });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(cliCalls[0]!.slice(3)).toEqual([z1, z2]);
    const byId = new Map(outcome.results.map((result) => [result.agentId, result]));
    expect(byId.get("ag-0")).toMatchObject({
      status: "provider_shared",
      providerDeleted: false,
      paseoDeleted: false,
      error: "Provider session is shared by another Paseo record",
      nativeSessionId: z1,
    });
    expect(byId.get("ag-1")).toMatchObject({ status: "deleted", providerDeleted: true, paseoDeleted: true });
    // No per-item CLI call ever targeted the claimed id — no physical delete attempt.
    expect(cliCalls.some((call) => call.length === 4 && call[3] === z1)).toBe(false);
    // Native data + Paseo record of the claimed target survive; the sharer stays live.
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).resolves.toBeDefined();
    expect(await summaryRowExists(z1)).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "ag-0")).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "late-sharer")).toBe(true);
    // The still-safe target is fully cleaned by the caller's re-checked fallback.
    await expect(stat(path.join(root, "conversations", `${z2}.db`))).rejects.toThrow();
    expect(await summaryRowExists(z2)).toBe(false);
    expect(liveAgents.some((agent) => agent.id === "ag-1")).toBe(false);
    expect(settled.find((result) => result.agentId === "ag-0")).toMatchObject({
      status: "provider_shared",
      nativeSessionId: z1,
    });
  });

  test("M2 control: batch fails and lock releases with NO sharer → caller fallback still deletes both", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    liveAgents = [agRecord("ag-0", z1), agRecord("ag-1", z2)];
    let cliCallCount = 0;
    cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
      cliCalls.push(args);
      cliCallCount += 1;
      if (cliCallCount === 1) throw new Error("database is locked by another process");
      const ids = args.slice(3);
      await deleteFromStore(ids);
      return { stdout: `Cleaned ${ids.length}`, stderr: "" };
    });

    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      liveListGuard: guard,
    });

    expect(outcome.results.map((result) => result.status)).toEqual(["deleted", "deleted"]);
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).rejects.toThrow();
    await expect(stat(path.join(root, "conversations", `${z2}.db`))).rejects.toThrow();
    expect(await summaryRowExists(z1)).toBe(false);
    expect(await summaryRowExists(z2)).toBe(false);
    expect(liveAgents).toEqual([]);
  });
});

/**
 * Dispatch 220-A / ASC-Z2-02-R1 worst-case timing ② on the REAL batch/fallback disk fixture:
 * deleteNativeBatch runs, fails under the transient lock and leaves the target UNSETTLED, so the
 * service-level per-item fallback re-runs recheckLiveBeforeDelete. Cancellation lands while THAT
 * fallback re-check is awaiting its live list read; after the read resolves ok the old code still
 * called cleanupArchivedAgent -> real adapter deleteNative and physically deleted the native files.
 * The unified cancellation gate must stop before starting the new per-item delete.
 */
describe("Dispatch 220-A / ASC-Z2-02-R1: cancellation during the Antigravity per-item fallback recheck", () => {
  test("worst case ②: batch unsettled + cancel during fallback recheck await -> per-item deleteNative 0, native files remain", async () => {
    const z1 = uuid(1);
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    liveAgents = [agRecord("ag-0", z1)];
    const controller = new AbortController();
    let listCalls = 0;
    const list = vi.fn(async () => {
      listCalls += 1;
      // #1 batch-head snapshot, #2 dispatch-phase recheck, #3 batch-phase recheck,
      // #4 per-item fallback recheck after the batch left the target unsettled.
      if (listCalls === 4) controller.abort();
      return [...liveAgents];
    });
    gateway.listAgents = list;
    gateway.listLocalAgents = list;
    const perItem = vi.spyOn(antigravityAdapter, "deleteNative");

    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo,
      gateway,
      env: { ANTIGRAVITY_HOME: root },
      signal: controller.signal,
      onResult: (result) => {
        settled.push(result);
      },
    });

    expect(listCalls).toBe(4);
    expect(controller.signal.aborted).toBe(true);
    // The real batch CLI call ran and failed under the lock -> target stayed unsettled.
    expect(batchSpy).toHaveBeenCalledTimes(1);
    // Only the failed batch CLI invocation happened; no per-item fallback CLI was ever spawned.
    expect(cliCalls).toHaveLength(1);
    // Cancellation won while the fallback recheck awaited: no new per-item native delete started.
    expect(perItem).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    expect(settled).toEqual([]);
    expect(outcome.results).toEqual([]);
    expect(outcome.remainingIds).toEqual(["ag-0"]);
    expect(outcome.truncated).toBe(true);
    // Native files and the Paseo record are intact on the real sandbox disk/db.
    await expect(stat(path.join(root, "conversations", `${z1}.db`))).resolves.toBeDefined();
    expect(await summaryRowExists(z1)).toBe(true);
    expect(liveAgents.some((agent) => agent.id === "ag-0")).toBe(true);
  });
});
