/**
 * R137 / ASC-1 (red-first regression):
 * When the provider's native session has already been permanently deleted,
 * but the Paseo-side finish is cancelled, refused by a live re-check, or
 * throws, the receipt, service summary, operation snapshot and durable
 * append-only audit line must all say so explicitly (providerDeleted +
 * partialDeletion), never presenting the result as an untouched cancellation.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOperationManager } from "../server/operation-manager";
import type { AuditDependencies } from "../server/audit/reconciler";
import { appendDeletionAuditEntry } from "../server/audit/audit-log";
import { createResidualLedger } from "../server/cleanup/ledger";
import { createRuntimeEngine } from "../server/cleanup/runtime";
import type { ArchivedRecord, GuardOutcome, NativeInspection, RecordReceipt } from "../server/cleanup/types";
import type { PaseoAgentRecord, PaseoGateway } from "../server/paseo/gateway";
import type { CleanupSessionsDependencies } from "../server/service";
import { operationSnapshotSchema, type CleanupResult, type OperationSnapshot } from "../shared/contracts";

const NOW = () => new Date("2026-12-25T12:00:00.000Z");
const temps: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc-r137-asc1-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function archivedRecord(id = "arch-1"): ArchivedRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\fixture",
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider: "dsh", sessionId: `native-${id}` },
  };
}

interface AuditLine {
  source: string;
  category: string;
  targetId: string;
  status: string;
  verdict?: string;
  providerDeleted?: boolean;
  paseoDeleted?: boolean;
  partialDeletion?: boolean;
  error: string | null;
}

async function setupEngine(options: {
  abortOnPurge?: boolean;
  guardArchived?: (record: ArchivedRecord, phase: "purge" | "paseoDelete") => Promise<GuardOutcome>;
  isStillAllowed?: () => boolean;
  deleteError?: Error;
} = {}) {
  const dir = await tempDir("engine");
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: NOW,
    logger: { warn: () => {} },
  });
  await ledger.load();
  let nativeGone = false;
  const controller = new AbortController();
  const adapter = {
    id: "dsh",
    matches: (provider: string) => provider === "dsh",
    hardDelete: true,
    inspect: vi.fn(async (): Promise<NativeInspection> =>
      nativeGone
        ? { verdict: "clean" }
        : { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<UUID>/" }] },
    ),
    purge: vi.fn(async () => {
      nativeGone = true;
      if (options.abortOnPurge) controller.abort();
      return {};
    }),
  };
  const deletePaseoAgent = vi.fn(async () => {
    if (options.deleteError) throw options.deleteError;
  });
  const engine = createRuntimeEngine({
    ledger,
    getAdapter: () => adapter as never,
    guardArchived: options.guardArchived ?? (async () => ({ ok: true })),
    ...(options.isStillAllowed ? { isStillAllowed: options.isStillAllowed } : {}),
    deletePaseoAgent,
    persistentAudit: true,
    paseoHome: dir,
    now: NOW,
  });
  const receipt = await engine.cleanupArchived(archivedRecord(), { signal: controller.signal });
  const auditPath = path.join(dir, "plugin-data", "archived-session-cleanup", "audit-log.jsonl");
  const rawAudit = await readFile(auditPath, "utf8");
  const lines = rawAudit.trim().split("\n").map((line) => JSON.parse(line) as AuditLine);
  return { dir, ledger, adapter, deletePaseoAgent, receipt, lines, rawAudit, auditPath };
}

describe("R137 ASC-1 archived cleanup: provider already deleted, Paseo finish did not complete", () => {
  it("ASC-1a: user cancellation after the native purge keeps providerDeleted/partialDeletion in receipt and audit line", async () => {
    const { receipt, lines, deletePaseoAgent, adapter } = await setupEngine({ abortOnPurge: true });
    expect(adapter.purge).toHaveBeenCalledTimes(1);
    expect(deletePaseoAgent).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
      status: "cancelled",
      reason: "cancelled",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      source: "cleanup_rpc",
      category: "archivedSessions",
      targetId: "arch-1",
      verdict: "cancelled",
      providerDeleted: true,
      paseoDeleted: false,
      partialDeletion: true,
    });
  });

  it("ASC-1b: live re-check refusal after the native purge is recorded as a partial deletion, not a plain skip", async () => {
    const { receipt, lines, deletePaseoAgent } = await setupEngine({
      guardArchived: async (_record, phase) =>
        phase === "purge" ? { ok: true } : { ok: false, status: "skipped", reason: "not_archived" },
    });
    expect(deletePaseoAgent).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
      status: "skipped",
      reason: "not_archived",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
    });
    expect(lines[0]).toMatchObject({
      targetId: "arch-1",
      verdict: "skipped",
      providerDeleted: true,
      paseoDeleted: false,
      partialDeletion: true,
    });
  });

  it("ASC-1c: DELETE_PASEO gate refusal (not_allowed) after native purge is also an explicit partial deletion", async () => {
    // One durable record has no ledger-backed purge intent: commitGate(PURGE)
    // checks isStillAllowed twice (before/after the synchronous section), then
    // commitGate(DELETE_PASEO) sees the live state changed and refuses.
    let checks = 0;
    const { receipt, lines, deletePaseoAgent } = await setupEngine({
      isStillAllowed: () => {
        checks += 1;
        return checks <= 2;
      },
    });
    expect(deletePaseoAgent).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
      status: "cancelled",
      reason: "not_allowed",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
    });
    expect(lines[0]).toMatchObject({
      targetId: "arch-1",
      verdict: "cancelled",
      providerDeleted: true,
      paseoDeleted: false,
      partialDeletion: true,
    });
  });

  it("ASC-1d: Paseo delete failure after native purge stays truthful in receipt and sanitized audit JSON", async () => {
    const { receipt, lines, rawAudit } = await setupEngine({
      deleteError: new Error("daemon denied Bearer top-secret-token for C:\\Users\\alice\\private token=raw-secret-42"),
    });
    expect(receipt).toMatchObject({
      status: "failed",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
    });
    expect(receipt.error).toMatch(/^删除 Paseo 记录失败/);
    expect(receipt.error).toContain("daemon denied");
    expect(receipt.error).not.toContain("top-secret-token");
    expect(receipt.error).not.toContain("alice");
    expect(lines[0]).toMatchObject({
      targetId: "arch-1",
      status: "failed",
      verdict: "failed",
      providerDeleted: true,
      paseoDeleted: false,
      partialDeletion: true,
    });
    expect(rawAudit).not.toContain("top-secret-token");
    expect(rawAudit).not.toContain("alice");
    expect(rawAudit).not.toContain("raw-secret-42");
  });

  it("ASC-1e: a fully completed cleanup records providerDeleted true, paseoDeleted true and partialDeletion false", async () => {
    const { receipt, lines } = await setupEngine();
    expect(receipt).toMatchObject({
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      nativeClean: true,
      partialDeletion: false,
    });
    expect(lines[0]).toMatchObject({
      targetId: "arch-1",
      status: "deleted",
      verdict: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      partialDeletion: false,
    });
  });

  it("ASC-1 legacy audit lines without providerDeleted/partialDeletion still parse and are never marked partial", async () => {
    const auditModule = await import("../server/audit/audit-log");
    const parseDeletionAuditEntry = (auditModule as unknown as {
      parseDeletionAuditEntry?: (line: string) => AuditLine | null;
    }).parseDeletionAuditEntry;
    const isPartialDeletionAuditEntry = (auditModule as unknown as {
      isPartialDeletionAuditEntry?: (entry: AuditLine) => boolean;
    }).isPartialDeletionAuditEntry;
    expect(typeof parseDeletionAuditEntry).toBe("function");
    expect(typeof isPartialDeletionAuditEntry).toBe("function");
    if (!parseDeletionAuditEntry || !isPartialDeletionAuditEntry) return;
    const dir = await tempDir("legacy-audit");
    const filePath = path.join(dir, "audit-log.jsonl");
    const legacy = JSON.stringify({
      timestamp: "2026-12-01T00:00:00.000Z",
      source: "cleanup_rpc",
      category: "archivedSessions",
      targetId: "old-target",
      provider: "codex",
      nativeSessionId: "old-native",
      status: "deleted",
      error: null,
    });
    await appendDeletionAuditEntry({ ...JSON.parse(legacy) } as never, { filePath });
    await appendDeletionAuditEntry(
      {
        timestamp: "2026-12-25T12:00:00.000Z",
        source: "cleanup_rpc",
        category: "archivedSessions",
        targetId: "new-partial",
        provider: "dsh",
        nativeSessionId: "new-native",
        status: "failed",
        verdict: "failed",
        providerDeleted: true,
        paseoDeleted: false,
        partialDeletion: true,
        error: "删除 Paseo 记录失败: daemon denied",
      },
      { filePath },
    );
    const parsedLines = (await readFile(filePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => parseDeletionAuditEntry(line));
    expect(parsedLines).toHaveLength(2);
    expect(parsedLines[0]).toMatchObject({ targetId: "old-target", status: "deleted" });
    expect(parsedLines[0]?.providerDeleted).toBeUndefined();
    expect(parsedLines[0]?.partialDeletion).toBeUndefined();
    expect(isPartialDeletionAuditEntry(parsedLines[0]!)).toBe(false);
    expect(parsedLines[1]).toMatchObject({
      targetId: "new-partial",
      providerDeleted: true,
      paseoDeleted: false,
      partialDeletion: true,
    });
    expect(isPartialDeletionAuditEntry(parsedLines[1]!)).toBe(true);
    expect(parseDeletionAuditEntry("not json")).toBeNull();
  });

  it("ASC-1f: service result and operation summary carry providerDeleted + partialDeletion, also schema-valid", async () => {
    const partialReceipt: RecordReceipt = {
      targetId: "arch-1",
      status: "failed",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
      error: "删除 Paseo 记录失败: daemon denied",
    };
    const completedReceipt: RecordReceipt = {
      targetId: "arch-2",
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      nativeClean: true,
      partialDeletion: false,
      error: null,
    };
    const paseoRecord = (id: string): PaseoAgentRecord => ({
      id,
      provider: "dsh",
      cwd: "C:\\fixture",
      workspaceId: "ws-1",
      title: null,
      archivedAt: "2026-12-20T00:00:00.000Z",
      persistence: { provider: "dsh", sessionId: `native-${id}` },
      runtimeInfo: null,
      labels: null,
      background: false,
      status: "idle",
      waitingOn: null,
      backgroundWork: null,
    });
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) =>
        target.id === "arch-1" ? partialReceipt : completedReceipt,
      ),
    };
    const gateway = {
      listLocalAgents: vi.fn(async () => [paseoRecord("arch-1"), paseoRecord("arch-2")]),
    };
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: NOW,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: gateway as unknown as PaseoGateway,
        engine: engine as never,
        signal,
      }),
    });
    const started = manager.start({ kind: "cleanup", agentIds: ["arch-1", "arch-2"] });
    let done: OperationSnapshot | null = null;
    for (let i = 0; i < 100; i += 1) {
      done = manager.status(started.id);
      if (done && done.status !== "running") break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(done?.status).toBe("completed");
    const results = done?.cleanupResults ?? [];
    expect(results).toHaveLength(2);
    const partial = results.find((row) => row.agentId === "arch-1") as CleanupResult;
    const completed = results.find((row) => row.agentId === "arch-2") as CleanupResult;
    expect(partial).toMatchObject({
      status: "paseo_failed",
      providerDeleted: true,
      paseoDeleted: false,
      partialDeletion: true,
    });
    expect(completed).toMatchObject({
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      partialDeletion: false,
    });
    expect(partial.receipt).toMatchObject({ providerDeleted: true, partialDeletion: true });
    expect(done?.cleanupSummary).toMatchObject({
      submitted: 2,
      processed: 2,
      deleted: 1,
      failed: 1,
      skipped: 0,
      providerDeletedCount: 2,
      paseoDeletedCount: 1,
      partialDeletionCount: 1,
      providerDeletedAgentIds: ["arch-1", "arch-2"],
      partialDeletionAgentIds: ["arch-1"],
    });
    expect(() => operationSnapshotSchema.parse(done)).not.toThrow();
  });
});
