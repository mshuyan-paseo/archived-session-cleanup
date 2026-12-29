/**
 * R137 / ASC-2 (red-first regression):
 * Archived cleanup persists a durable `purging` intent (redacted, atomic,
 * corruption tolerant) and restores it read-only after an abnormal process
 * termination. Startup reconciliation never deletes anything: it reports what
 * is actually present and settles the intent to an archived terminal state
 * only after the in-process job really finishes.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOperationManager } from "../operation-manager";
import type { AuditDependencies } from "../audit/reconciler";
import type { ArchivedRecord, NativeInspection, RecordReceipt } from "./types";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { cleanupArchivedSessions } from "../service";
import { operationSnapshotSchema, type OperationSnapshot } from "../../shared/contracts";
import type { ArchivedCleanupIntent } from "./archived-intent";

const NOW = () => new Date("2026-12-26T08:00:00.000Z");
const temps: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc-r137-asc2-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function paseoRecord(id: string, provider = "dsh"): PaseoAgentRecord {
  return {
    id,
    provider,
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider, sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

function deletedReceipt(id: string): RecordReceipt {
  return {
    targetId: id,
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: true,
    nativeClean: true,
    partialDeletion: false,
    error: null,
  };
}

type JournalModule = {
  createArchivedCleanupIntentJournal: (options: {
    filePath: string;
    now?: () => Date;
    logger?: { warn: (...args: unknown[]) => void };
  }) => {
    beginJob: (input: {
      operationId: string;
      targets: Array<{ agentId: string; provider: string | null; nativeSessionId: string | null }>;
    }) => Promise<void>;
    markTargetStarted: (agentId: string) => Promise<void>;
    recordTargetResult: (result: {
      agentId: string;
      status: string;
      providerDeleted: boolean;
      paseoDeleted: boolean;
      partialDeletion?: boolean;
      error?: string | null;
    }) => Promise<void>;
    finishJob: (state: "completed" | "cancelled" | "failed") => Promise<void>;
    loadRecovery: () => Promise<{
      interrupted: boolean;
      intent: null | {
        version: number;
        operationId: string;
        state: string;
        startedAt: string;
        updatedAt: string;
        finishedAt: string | null;
        total: number;
        progress: { processed: number; succeeded: number; skipped: number; failed: number };
        targets: Array<{
          agentId: string;
          provider: string | null;
          nativeSessionId: string | null;
          state: string;
          outcome: string | null;
          providerDeleted: boolean;
          paseoDeleted: boolean;
          partialDeletion: boolean;
          error: string | null;
        }>;
      };
      warnings: string[];
      corruptBackupPath?: string | null;
    }>;
  };
  defaultArchivedCleanupIntentPath: (paseoHome?: string) => string;
};

async function loadJournalModule(): Promise<JournalModule> {
  const mod = (await import("./archived-intent")) as unknown as JournalModule;
  expect(typeof mod.createArchivedCleanupIntentJournal).toBe("function");
  expect(typeof mod.defaultArchivedCleanupIntentPath).toBe("function");
  return mod;
}

async function waitForFileJson<T>(filePath: string, predicate: (value: T) => boolean, attempts = 200): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as T;
      if (predicate(parsed)) return parsed;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw lastError ?? new Error("condition was not reached before the timeout");
}

describe("R137 ASC-2 archived cleanup durable purging intent", () => {
  it("persists purging + known progress, survives abnormal termination, and reconciles read-only after restart", async () => {
    const { createArchivedCleanupIntentJournal, defaultArchivedCleanupIntentPath } = await loadJournalModule();
    const runtimeModule = (await import("./runtime")) as unknown as {
      reconcileArchivedCleanupIntent?: (options: {
        intent: ArchivedCleanupIntent;
        listAgents: () => Promise<PaseoAgentRecord[]>;
        getAdapter: (provider: string) => unknown;
        now?: () => Date;
      }) => Promise<{
        operationId: string;
        state: string;
        interrupted: boolean;
        knownProgress: { processed: number; total: number; succeeded: number; skipped: number; failed: number };
        targets: Array<{
          agentId: string;
          assessment: string;
          paseoRecordPresent: boolean | null;
          nativeInspection: string | null;
          journalState: string;
        }>;
        warnings: string[];
      }>;
    };
    expect(typeof runtimeModule.reconcileArchivedCleanupIntent).toBe("function");
    if (!runtimeModule.reconcileArchivedCleanupIntent) return;

    const dir = await tempDir("crash");
    const filePath = defaultArchivedCleanupIntentPath(dir);
    expect(filePath.startsWith(path.join(dir, "plugin-data", "archived-session-cleanup"))).toBe(true);
    const journal1 = createArchivedCleanupIntentJournal({
      filePath,
      now: NOW,
      logger: { warn: () => {} },
    });
    let a1Started!: () => void;
    const a1StartedPromise = new Promise<void>((resolve) => {
      a1Started = resolve;
    });
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        if (target.id === "a1") {
          a1Started();
          // Simulate a process that dies after the purge gate was entered:
          // this promise intentionally never settles.
          return await new Promise<RecordReceipt>(() => {});
        }
        return deletedReceipt(target.id);
      }),
    };
    const gateway = {
      listLocalAgents: vi.fn(async () => [paseoRecord("a1"), paseoRecord("a2")]),
    };
    const hanging = cleanupArchivedSessions(["a1", "a2"], {
      gateway: gateway as unknown as PaseoGateway,
      engine: engine as never,
      intentJournal: journal1 as never,
      operationId: "op-r137-crash",
    });
    void hanging;
    await a1StartedPromise;
    const onDisk = await waitForFileJson<{
      state: string;
      operationId: string;
      progress: { processed: number };
      targets: Array<{ agentId: string; state: string }>;
    }>(filePath, (doc) => doc.progress.processed === 1 && doc.targets.some((t) => t.agentId === "a1" && t.state === "purging"));
    expect(onDisk).toMatchObject({
      version: 1,
      operationId: "op-r137-crash",
      state: "purging",
      total: 2,
      progress: { processed: 1, succeeded: 1, skipped: 0, failed: 0 },
    });
    expect(onDisk.targets).toHaveLength(2);
    expect(onDisk.targets.find((t) => t.agentId === "a1")?.state).toBe("purging");
    expect(onDisk.targets.find((t) => t.agentId === "a2")?.state).toBe("settled");

    // "Restart": a brand-new journal instance reads the same file without the
    // old in-memory state and without mutating it.
    const rawBeforeRecovery = await readFile(filePath, "utf8");
    const journal2 = createArchivedCleanupIntentJournal({ filePath, now: NOW, logger: { warn: () => {} } });
    const recovery = await journal2.loadRecovery();
    expect(recovery.interrupted).toBe(true);
    expect(recovery.warnings).toEqual([]);
    expect(recovery.intent).toMatchObject({
      version: 1,
      operationId: "op-r137-crash",
      state: "purging",
      total: 2,
      finishedAt: null,
      progress: { processed: 1, succeeded: 1, skipped: 0, failed: 0 },
    });
    expect(recovery.intent?.targets.find((t) => t.agentId === "a1")).toMatchObject({
      provider: "dsh",
      nativeSessionId: "native-a1",
      state: "purging",
      outcome: null,
      providerDeleted: false,
      paseoDeleted: false,
      partialDeletion: false,
    });
    expect(recovery.intent?.targets.find((t) => t.agentId === "a2")).toMatchObject({
      state: "settled",
      outcome: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      partialDeletion: false,
    });
    expect(await readFile(filePath, "utf8")).toBe(rawBeforeRecovery);

    // Read-only reconciliation: a2 is truly gone from Paseo and native is
    // clean; a1's Paseo record is still present while its native data is
    // already clean → honest partial-deletion assessment. Nothing is purged.
    let inspectCount = 0;
    const adapter = {
      id: "dsh",
      matches: (provider: string) => provider === "dsh",
      hardDelete: true,
      inspect: vi.fn(async (_target: unknown): Promise<NativeInspection> => {
        inspectCount += 1;
        return { verdict: "clean" };
      }),
      purge: vi.fn(async () => {
        throw new Error("startup reconciliation must never purge");
      }),
    };
    const listAgents = vi.fn(async () => [paseoRecord("a1")]);
    const report = await runtimeModule.reconcileArchivedCleanupIntent({
      intent: recovery.intent as unknown as ArchivedCleanupIntent,
      listAgents,
      getAdapter: () => adapter,
      now: NOW,
    });
    expect(report).toMatchObject({
      operationId: "op-r137-crash",
      state: "purging",
      interrupted: true,
      knownProgress: { processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0 },
    });
    expect(report.targets.find((t) => t.agentId === "a1")).toMatchObject({
      journalState: "purging",
      assessment: "partial_deletion",
      paseoRecordPresent: true,
      nativeInspection: "clean",
    });
    expect(report.targets.find((t) => t.agentId === "a2")).toMatchObject({
      journalState: "settled",
      assessment: "completed",
      paseoRecordPresent: false,
      nativeInspection: "clean",
    });
    expect(adapter.purge).not.toHaveBeenCalled();
    expect(adapter.inspect).toHaveBeenCalledTimes(2);
    expect(inspectCount).toBe(2);
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(await readFile(filePath, "utf8")).toBe(rawBeforeRecovery);
    // Still interrupted for a later read: reconciliation never pretends the job finished.
    expect((await createArchivedCleanupIntentJournal({ filePath, now: NOW, logger: { warn: () => {} } }).loadRecovery()).interrupted).toBe(true);
  });

  it("archives/clears the purging intent after normal completion so restart no longer reports an interruption", async () => {
    const { createArchivedCleanupIntentJournal, defaultArchivedCleanupIntentPath } = await loadJournalModule();
    const dir = await tempDir("complete");
    const filePath = defaultArchivedCleanupIntentPath(dir);
    const journal = createArchivedCleanupIntentJournal({ filePath, now: NOW, logger: { warn: () => {} } });
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => deletedReceipt(target.id)),
    };
    const gateway = { listLocalAgents: vi.fn(async () => [paseoRecord("a1"), paseoRecord("a2")]) };
    const outcome = await cleanupArchivedSessions(["a1", "a2"], {
      gateway: gateway as unknown as PaseoGateway,
      engine: engine as never,
      intentJournal: journal as never,
      operationId: "op-r137-complete",
    });
    expect(outcome.results.map((row) => row.agentId)).toEqual(["a1", "a2"]);
    const finalDoc = JSON.parse(await readFile(filePath, "utf8")) as {
      state: string;
      finishedAt: string | null;
      progress: { processed: number; succeeded: number; skipped: number; failed: number };
      targets: Array<{ state: string; providerDeleted: boolean; paseoDeleted: boolean; partialDeletion: boolean }>;
    };
    expect(finalDoc).toMatchObject({
      state: "completed",
      operationId: "op-r137-complete",
      finishedAt: NOW().toISOString(),
      progress: { processed: 2, succeeded: 2, skipped: 0, failed: 0 },
    });
    expect(finalDoc.targets.every((t) => t.state === "settled")).toBe(true);
    expect(finalDoc.targets.every((t) => t.providerDeleted && t.paseoDeleted && t.partialDeletion === false)).toBe(true);

    const restarted = createArchivedCleanupIntentJournal({ filePath, now: NOW, logger: { warn: () => {} } });
    const recovery = await restarted.loadRecovery();
    expect(recovery.interrupted).toBe(false);
    expect(recovery.intent).toMatchObject({ state: "completed", operationId: "op-r137-complete" });
  });

  it("redacts persisted errors and tolerates a corrupt intent file with a byte-exact backup", async () => {
    const { createArchivedCleanupIntentJournal, defaultArchivedCleanupIntentPath } = await loadJournalModule();
    const dir = await tempDir("redact-corrupt");
    const filePath = defaultArchivedCleanupIntentPath(dir);
    const journal = createArchivedCleanupIntentJournal({ filePath, now: NOW, logger: { warn: () => {} } });
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord): Promise<RecordReceipt> => ({
        targetId: target.id,
        status: "failed",
        providerDeleted: false,
        paseoDeleted: false,
        nativeClean: false,
        partialDeletion: false,
        error: "daemon denied Bearer top-secret-token for C:\\Users\\alice\\private token=raw-secret-42",
      })),
    };
    const gateway = { listLocalAgents: vi.fn(async () => [paseoRecord("a1")]) };
    const outcome = await cleanupArchivedSessions(["a1"], {
      gateway: gateway as unknown as PaseoGateway,
      engine: engine as never,
      intentJournal: journal as never,
      operationId: "op-r137-redact",
    });
    expect(outcome.results[0]?.error).toContain("daemon denied");
    const raw = await readFile(filePath, "utf8");
    expect(raw).not.toContain("top-secret-token");
    expect(raw).not.toContain("alice");
    expect(raw).not.toContain("raw-secret-42");
    const persisted = JSON.parse(raw) as { state: string; targets: Array<{ error: string | null; outcome: string | null }> };
    expect(persisted.state).toBe("completed");
    expect(persisted.targets[0]?.outcome).toBe("provider_failed");
    expect(persisted.targets[0]?.error).toContain("daemon denied");
    expect(persisted.targets[0]?.error).not.toContain("top-secret-token");

    // Corrupt bytes are isolated byte-exact; recovery returns a warning and never throws.
    const corruptDir = await tempDir("corrupt");
    const corruptPath = defaultArchivedCleanupIntentPath(corruptDir);
    await (await import("node:fs/promises")).mkdir(path.dirname(corruptPath), { recursive: true });
    const corruptBytes = Buffer.from('{"version":1,"state":"purging","targets": [BROKEN', "utf8");
    await writeFile(corruptPath, corruptBytes);
    const logs: string[] = [];
    const corruptJournal = createArchivedCleanupIntentJournal({
      filePath: corruptPath,
      now: NOW,
      logger: { warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")) },
    });
    const recovered = await corruptJournal.loadRecovery();
    expect(recovered.interrupted).toBe(false);
    expect(recovered.intent).toBeNull();
    expect(recovered.warnings.length).toBeGreaterThan(0);
    expect(recovered.warnings.join("\n")).toMatch(/corrupt/i);
    expect(recovered.corruptBackupPath).toBeTruthy();
    expect(await readFile(recovered.corruptBackupPath!, "utf8")).toBe(corruptBytes.toString("utf8"));
    expect(path.dirname(recovered.corruptBackupPath!)).toBe(path.dirname(corruptPath));
    expect(logs.join("\n")).toMatch(/corrupt/i);
    expect(logs.join("\n")).not.toContain(corruptDir);
    const files = await readdir(path.dirname(corruptPath));
    expect(files.some((name) => name.includes(".corrupt-"))).toBe(true);
    // Second load is clean: the quarantined file is gone and no new backup is produced.
    const second = await createArchivedCleanupIntentJournal({ filePath: corruptPath, now: NOW, logger: { warn: () => {} } }).loadRecovery();
    expect(second).toMatchObject({ interrupted: false, intent: null, warnings: [] });
    expect((await readdir(path.dirname(corruptPath))).filter((name) => name.includes(".corrupt-"))).toHaveLength(1);
  });

  it("OperationManager exposes a recovered interrupted cleanup snapshot without pretending it is still running", async () => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: NOW,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: () => ({}) as never,
    });
    expect(manager.status()).toBeNull();
    const recovery = {
      operationId: "op-r137-recovered",
      state: "purging",
      interrupted: true,
      reconciledAt: "2026-12-26T08:05:00.000Z",
      knownProgress: { processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0 },
      targets: [
        {
          agentId: "a1",
          provider: "dsh",
          nativeSessionId: "native-a1",
          journalState: "purging",
          journalOutcome: null,
          providerDeleted: false,
          paseoDeleted: false,
          partialDeletion: false,
          paseoRecordPresent: true,
          nativeInspection: "clean",
          assessment: "partial_deletion",
          detail: "原生数据已核实不在，Paseo 记录仍在；重试仅完成剩余收尾",
        },
      ],
      warnings: [],
    };
    const reportRecovered = (manager as unknown as {
      reportRecoveredArchivedCleanup?: (input: typeof recovery) => void;
    }).reportRecoveredArchivedCleanup;
    expect(typeof reportRecovered).toBe("function");
    if (!reportRecovered) return;
    reportRecovered.call(manager, recovery);
    const snapshot = manager.status() as (OperationSnapshot & { archivedCleanupRecovery?: typeof recovery }) | null;
    expect(snapshot).toMatchObject({
      id: "op-r137-recovered",
      kind: "cleanup",
      status: "interrupted",
      agentIds: ["a1"],
      archivedCleanupRecovery: {
        operationId: "op-r137-recovered",
        interrupted: true,
        knownProgress: { processed: 1, total: 2 },
      },
    });
    expect(snapshot?.archivedCleanupRecovery?.targets[0]).toMatchObject({ agentId: "a1", assessment: "partial_deletion" });
    expect(() => operationSnapshotSchema.parse(snapshot)).not.toThrow();
  });
});
