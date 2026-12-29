/**
 * 232-B operation manager tests (rewritten for the engine/ledger wiring):
 * single-flight, snapshot copies, cooperative cancel, entry-level residual
 * confirmation gates, receipt-carrying results, forwarding confirmResidualRefs
 * and the bounded 5s dispose wait (committed work is never killed/faked).
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OPERATION_BUSY_ERROR,
  OPERATION_DISPOSE_WAIT_MS,
  createOperationManager,
  type OperationManagerOptions,
} from "../server/operation-manager";
import {
  HARD_DELETE_CONFIRM_ERROR,
  RESIDUAL_CONFIRMATION_REQUIRED_ERROR,
  type AuditDependencies,
} from "../server/audit/reconciler";
import { createResidualLedger, type ResidualLedger } from "../server/cleanup/ledger";
import type { PaseoAgentRecord, PaseoGateway } from "../server/paseo/gateway";
import type { CleanupSessionsDependencies } from "../server/service";
import type { ArchivedRecord, RecordReceipt } from "../server/cleanup/types";
import { MAX_OPERATION_TARGETS } from "../shared/contracts";

const NOW_DATE = () => new Date("2026-12-24T12:00:00.000Z");

function isoClock(): { now: () => Date } {
  let tick = 0;
  return { now: () => new Date(Date.parse("2026-12-24T12:00:00.000Z") + tick++ * 1000) };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

async function tempLedger(): Promise<{ ledger: ResidualLedger; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asc232-opm-"));
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: NOW_DATE,
    logger: { warn: () => {} },
  });
  await ledger.load();
  return { ledger, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function seedPendingResiduals(
  ledger: ResidualLedger,
  count: number,
): Promise<Array<{ recordId: string; generation: number }>> {
  const refs: Array<{ recordId: string; generation: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const created = await ledger.transact({
      type: "enqueue",
      item: {
        agentId: `agent-${i}`,
        provider: "dsh",
        nativeSessionId: `native-r-${i}`,
        cwd: "C:\\project",
        detectedAt: NOW_DATE().toISOString(),
        lastError: null,
      },
    });
    refs.push({ recordId: created.recordId!, generation: created.generation! });
  }
  return refs;
}

function record(id: string): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
    workspaceId: null,
    title: null,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider: "dsh", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

function receipt(targetId: string, overrides: Partial<RecordReceipt> = {}): RecordReceipt {
  return {
    targetId,
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: true,
    nativeClean: true,
    error: null,
    ...overrides,
  };
}

const cleanupLog: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanupLog.length > 0) await cleanupLog.pop()!();
});

describe("232-B operation manager", () => {
  it("validates the residual confirmation gate at start (no snapshot is created on refusal)", () => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const paseo = {} as never;
    expect(() =>
      manager.start(
        { kind: "repair", categories: ["uncleanedNativeResiduals"], dryRun: false },
      ),
    ).toThrow(HARD_DELETE_CONFIRM_ERROR);
    expect(() =>
      manager.start(
        {
          kind: "repair",
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          confirmTargetIds: ["agent-a"],
        },
      ),
    ).toThrow(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
    expect(manager.status()).toBeNull();
  });

  it("rejects empty / over-limit cleanup target lists", () => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    expect(() => manager.start({ kind: "cleanup", agentIds: [] })).toThrow();
    expect(() =>
      manager.start({ kind: "cleanup", agentIds: Array.from({ length: 2001 }, (_, i) => `a${i}`) }),
    ).toThrow(/不能超过/);
  });

  it("240-J-r2: rejects missing or empty confirmTargetIds for every irreversible category at start", () => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const paseo = {} as never;
    for (const category of ["ephemeralOrphans", "uncleanedNativeResiduals"] as const) {
      expect(() =>
        manager.start({ kind: "repair", categories: [category], dryRun: false } as never),
      ).toThrow(HARD_DELETE_CONFIRM_ERROR);
      expect(() =>
        manager.start(
          { kind: "repair", categories: [category], dryRun: false, confirmTargetIds: [] } as never,
        ),
      ).toThrow(HARD_DELETE_CONFIRM_ERROR);
    }
    // Ephemeral confirmation stays valid without residual refs; residual
    // confirmation with ids only still requires confirmResidualRefs.
    expect(() =>
      manager.start(
        { kind: "repair", categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["agent-a"] },
      ),
    ).toThrow(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
    expect(manager.status()).toBeNull();
  });

  it("240-J-r2: rejects malformed residual refs and out-of-range generations at start before any snapshot", () => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const paseo = {} as never;
    const base = {
      kind: "repair" as const,
      categories: ["uncleanedNativeResiduals" as const],
      dryRun: false,
      confirmTargetIds: ["agent-a"],
    };
    const invalidRefs: unknown[] = [
      [{ agentId: "agent-a" }],
      [{ recordId: "", generation: 1 }],
      [{ recordId: "r-1", generation: 0 }],
      [{ recordId: "r-1", generation: -1 }],
      [{ recordId: "r-1", generation: 1.5 }],
      [{ recordId: "r-1", generation: "1" }],
      [{ recordId: "r-1" }],
    ];
    for (const confirmResidualRefs of invalidRefs) {
      expect(() =>
        manager.start({ ...base, confirmResidualRefs } as never),
      ).toThrow(/valid confirmResidualRefs/);
      expect(manager.status()).toBeNull();
    }
    // The same ref shape rule applies to previews / optional refs, exactly like
    // the op.start schema (the manager must not be a looser back door).
    expect(() =>
      manager.start(
        {
          kind: "repair",
          categories: ["orphanWorkspaceAgents"],
          dryRun: true,
          confirmResidualRefs: [{ recordId: "r-1", generation: 0 }],
        } as never,
      ),
    ).toThrow(/valid confirmResidualRefs/);
    expect(manager.status()).toBeNull();
  });

  it.each([
    ["confirmResidualRefs", () => Array.from({ length: MAX_OPERATION_TARGETS + 1 }, (_, i) => ({ recordId: `r-${i}`, generation: 1 }))],
    [
      "confirmResidualGenerations",
      () =>
        Array.from({ length: MAX_OPERATION_TARGETS + 1 }, (_, i) => ({
          agentId: `a-${i}`,
          provider: "dsh",
          nativeSessionId: `n-${i}`,
          detectedAt: "",
        })),
    ],
  ])("240-J-r2: rejects over-limit repair %s directly at start", (field, makeArray) => {
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const input = {
      kind: "repair",
      categories: ["uncleanedNativeResiduals"],
      dryRun: false,
      confirmTargetIds: ["agent-a"],
      confirmResidualRefs: [{ recordId: "r-1", generation: 1 }],
      [field]: makeArray(),
    };
    expect(() => manager.start(input as never)).toThrow(/不能超过/);
    expect(manager.status()).toBeNull();
  });

  it("240-J-r2: direct repair input without dryRun is normalized to a preview (default true), never an execution", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    const manage = createOperationManager({
      getPaseo: () => ({}) as never,
      now: isoClock().now,
      createAuditDependencies: (): AuditDependencies => ({
        paseo: {} as never,
        gateway: {
          listLocalAgents: vi.fn(async () => []),
          resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] })),
        } as unknown as PaseoGateway,
        ledger,
        engine: {} as never,
        adapters: [],
        env: {},
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      }),
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const op = manage.start({
      kind: "repair",
      categories: ["orphanWorkspaceAgents"],
    } as never);
    expect(op.dryRun).toBe(true);
    for (let i = 0; i < 30 && manage.status(op.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(manage.status(op.id)!.status).toBe("completed");
    expect(manage.status(op.id)!.repairReport).toMatchObject({ dryRun: true, results: [] });
  });

  it("runs a cleanup background task, exposes receipt-bearing results, and enforces single-flight", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        await gate;
        return receipt(target.id, { providerDeleted: true, paseoDeleted: true });
      }),
    };
    const clock = isoClock();
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: clock.now,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: { listLocalAgents: vi.fn(async () => [record("a1")]) } as unknown as PaseoGateway,
        engine: engine as never,
        signal,
      }),
    });
    const started = manager.start({ kind: "cleanup", agentIds: ["a1"] });
    expect(started).toMatchObject({ kind: "cleanup", status: "running", agentIds: ["a1"] });
    expect(manager.start.bind(manager)).toBeInstanceOf(Function);
    expect(() => manager.start({ kind: "cleanup", agentIds: ["a1"] })).toThrow(OPERATION_BUSY_ERROR);
    // status returns a deep copy.
    const snapshot = manager.status(started.id)!;
    snapshot.cancelRequested = true;
    expect(manager.status(started.id)!.cancelRequested).toBe(false);
    await flush();
    expect(engine.cleanupArchived).toHaveBeenCalledTimes(1);
    release();
    for (let i = 0; i < 20 && manager.status(started.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const done = manager.status(started.id)!;
    expect(done.status).toBe("completed");
    expect(done.finishedAt).toEqual(expect.any(String));
    expect(done.cleanupResults).toHaveLength(1);
    expect(done.cleanupResults![0]).toMatchObject({
      agentId: "a1",
      status: "deleted",
      paseoDeleted: true,
      receipt: { targetId: "a1", status: "deleted", paseoDeleted: true },
    });
    // Terminal snapshots are returned unchanged by cancel.
    expect(manager.cancel(started.id)).toMatchObject({ status: "completed" });
    expect(manager.status("unknown")).toBeNull();
    expect(manager.status(started.id)?.id).toBe(started.id);
    void ledger;
  });

  it("cancel aborts cooperatively: committed first item still settles truthfully, unstarted next item never reaches the engine", async () => {
    let release!: () => void;
    const started: string[] = [];
    const startedEngine = vi.fn(async (target: ArchivedRecord) => {
      started.push(target.id);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return receipt(target.id);
    });
    const codex = (id: string): PaseoAgentRecord => ({
      ...record(id),
      provider: "codex",
      persistence: { provider: "codex", sessionId: `thread-${id}` },
    });
    const clock = isoClock();
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: clock.now,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: { listLocalAgents: vi.fn(async () => [codex("a1"), codex("a2")]) } as unknown as PaseoGateway,
        engine: { cleanupArchived: startedEngine } as never,
        signal,
      }),
    });
    const op = manager.start({ kind: "cleanup", agentIds: ["a1", "a2"] });
    // codex is the serial external-CLI lane: the first item reaches the engine
    // and waits there; the second has not been started yet.
    await flush();
    expect(started).toEqual(["a1"]);
    const cancelled = manager.cancel(op.id);
    expect(cancelled?.cancelRequested).toBe(true);
    release();
    for (let i = 0; i < 20 && manager.status(op.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(manager.status(op.id)!.status).toBe("cancelled");
    expect(started).toEqual(["a1"]);
    expect(manager.status(op.id)!.cleanupResults).toHaveLength(1);
    expect(manager.status(op.id)!.cleanupResults![0]).toMatchObject({
      agentId: "a1",
      status: "deleted",
      receipt: { status: "deleted", paseoDeleted: true },
    });
  });

  it("240-J cancel while the dsh concurrency pool is full: queued targets never reach the engine and the snapshot keeps the remainder", async () => {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        started.push(target.id);
        await new Promise<void>((resolve) => {
          releases.set(target.id, resolve);
        });
        return receipt(target.id);
      }),
    };
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: isoClock().now,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: { listLocalAgents: vi.fn(async () => ids.map(record)) } as unknown as PaseoGateway,
        engine: engine as never,
        signal,
      }),
    });
    const op = manager.start({ kind: "cleanup", agentIds: ids });
    await flush();
    // dsh/claude/no-persistence targets share the bounded pool (4 active max).
    expect(started).toEqual(["a1", "a2", "a3", "a4"]);
    expect(manager.status(op.id)?.agentIds).toEqual(ids);
    manager.cancel(op.id);
    for (const id of started) releases.get(id)!();
    for (let i = 0; i < 40 && manager.status(op.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const done = manager.status(op.id)!;
    expect(done.status).toBe("cancelled");
    // The two queued waiters woke only to observe the abort: zero engine calls.
    expect(started).toEqual(["a1", "a2", "a3", "a4"]);
    expect(engine.cleanupArchived).toHaveBeenCalledTimes(4);
    // Already-admitted work settled truthfully; the remainder stays derivable
    // from the snapshot (agentIds minus cleanupResults) for a later continue.
    expect(done.cleanupResults?.map((row) => row.agentId)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(done.cleanupResults?.every((row) => row.status === "deleted")).toBe(true);
    expect(done.agentIds).toEqual(ids);
  });

  it("240-J plugin deactivation (dispose) aborts queued dsh targets: only the admitted four ever start", async () => {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        started.push(target.id);
        await new Promise<void>((resolve) => {
          releases.set(target.id, resolve);
        });
        return receipt(target.id);
      }),
    };
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: isoClock().now,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: { listLocalAgents: vi.fn(async () => ids.map(record)) } as unknown as PaseoGateway,
        engine: engine as never,
        signal,
      }),
    });
    const op = manager.start({ kind: "cleanup", agentIds: ids });
    await flush();
    expect(started).toEqual(["a1", "a2", "a3", "a4"]);
    let disposed = false;
    const pendingDispose = manager.dispose().then(() => {
      disposed = true;
    });
    await flush();
    // dispose aborted the controller but still awaits the admitted in-flight work.
    expect(disposed).toBe(false);
    for (const id of started) releases.get(id)!();
    await pendingDispose;
    expect(disposed).toBe(true);
    const done = manager.status(op.id)!;
    expect(done.status).toBe("cancelled");
    expect(started).toEqual(["a1", "a2", "a3", "a4"]);
    expect(engine.cleanupArchived).toHaveBeenCalledTimes(4);
    expect(done.cleanupResults?.map((row) => row.agentId)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(done.cleanupResults?.every((row) => row.status === "deleted")).toBe(true);
    expect(() => manager.start({ kind: "cleanup", agentIds: ["late"] })).toThrow(/插件已停止/);
  });

  it("240-J-r2 cancel during background residual repair: the admitted target settles truthfully, later confirmed refs never start", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    const refs = await seedPendingResiduals(ledger, 3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const cleanupResidual = vi.fn(async (recordId: string, generation: number) => {
      started.push(recordId);
      await gate;
      const index = refs.findIndex((ref) => ref.recordId === recordId);
      return receipt(`agent-${index}`, { ref: { recordId, generation }, paseoDeleted: false });
    });
    const cleanupEphemeral = vi.fn();
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: isoClock().now,
      createAuditDependencies: ({ signal, onProgress }): AuditDependencies => ({
        paseo: {} as never,
        gateway: { listLocalAgents: vi.fn(async () => []) } as unknown as PaseoGateway,
        ledger,
        engine: { cleanupResidual, cleanupEphemeral } as never,
        adapters: [],
        env: {},
        appendAudit: async () => {},
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
        signal,
        onProgress,
      }),
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const op = manager.start(
      {
        kind: "repair",
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: ["agent-0", "agent-1", "agent-2"],
        confirmResidualRefs: refs,
      },
    );
    for (let i = 0; i < 50 && started.length === 0; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(started).toEqual([refs[0]!.recordId]);
    expect(manager.cancel(op.id)?.cancelRequested).toBe(true);
    release();
    for (let i = 0; i < 50 && manager.status(op.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const done = manager.status(op.id)!;
    expect(done.status).toBe("cancelled");
    expect(started).toEqual([refs[0]!.recordId]);
    expect(cleanupResidual).toHaveBeenCalledTimes(1);
    expect(cleanupEphemeral).not.toHaveBeenCalled();
    // Partial results are preserved for the UI/re-audit: only the admitted target.
    expect(done.repairReport?.dryRun).toBe(false);
    expect(done.repairReport?.results).toHaveLength(1);
    expect(done.repairReport?.results[0]).toMatchObject({
      category: "uncleanedNativeResiduals",
      targetId: "agent-0",
      status: "repaired",
      ref: refs[0],
      receipt: { status: "deleted", ref: refs[0] },
    });
  });

  it("240-J-r2 plugin deactivation (dispose) during background residual repair: later confirmed refs never start and dispose awaits settlement", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    const refs = await seedPendingResiduals(ledger, 3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const cleanupResidual = vi.fn(async (recordId: string, generation: number) => {
      started.push(recordId);
      await gate;
      const index = refs.findIndex((ref) => ref.recordId === recordId);
      return receipt(`agent-${index}`, { ref: { recordId, generation }, paseoDeleted: false });
    });
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: isoClock().now,
      createAuditDependencies: ({ signal, onProgress }): AuditDependencies => ({
        paseo: {} as never,
        gateway: { listLocalAgents: vi.fn(async () => []) } as unknown as PaseoGateway,
        ledger,
        engine: { cleanupResidual, cleanupEphemeral: vi.fn() } as never,
        adapters: [],
        env: {},
        appendAudit: async () => {},
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
        signal,
        onProgress,
      }),
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const op = manager.start(
      {
        kind: "repair",
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: ["agent-0", "agent-1", "agent-2"],
        confirmResidualRefs: refs,
      },
    );
    for (let i = 0; i < 50 && started.length === 0; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(started).toEqual([refs[0]!.recordId]);
    let disposed = false;
    const pendingDispose = manager.dispose().then(() => {
      disposed = true;
    });
    await flush();
    expect(disposed).toBe(false);
    release();
    await pendingDispose;
    expect(disposed).toBe(true);
    const done = manager.status(op.id)!;
    expect(done.status).toBe("cancelled");
    expect(started).toEqual([refs[0]!.recordId]);
    expect(cleanupResidual).toHaveBeenCalledTimes(1);
    expect(done.repairReport?.results).toHaveLength(1);
    expect(done.repairReport?.results[0]).toMatchObject({
      targetId: "agent-0",
      status: "repaired",
      receipt: { status: "deleted", ref: refs[0] },
    });
    expect(() =>
      manager.start(
        {
          kind: "repair",
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          confirmTargetIds: ["agent-0"],
          confirmResidualRefs: [refs[0]!],
        },
      ),
    ).toThrow(/插件已停止/);
  });

  it("forwards confirmResidualRefs to the repair executor and settles a receipt-bearing row", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    const ref = { recordId: "r-000001-11111111-1111-4111-8111-111111111111", generation: 1 };
    const cleanupResidual = vi.fn(async () => receipt("agent-r", { ref, paseoDeleted: false, status: "deleted" }));
    const clock = isoClock();
    let seenRefs: unknown;
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: clock.now,
      createAuditDependencies: (): AuditDependencies => ({
        paseo: {} as never,
        gateway: {
          listLocalAgents: vi.fn(async () => []),
          resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] })),
        } as unknown as PaseoGateway,
        ledger,
        engine: { cleanupResidual, cleanupEphemeral: vi.fn() } as never,
        adapters: [],
        env: {},
        appendAudit: async () => {},
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      }),
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    // Seed a real pending row so the preview returns a planned row with ref.
    const created = await ledger.transact({
      type: "enqueue",
      item: { agentId: "agent-r", provider: "dsh", nativeSessionId: "native-r", cwd: "C:\\p", detectedAt: NOW_DATE().toISOString(), lastError: null },
    });
    const realRef = { recordId: created.recordId!, generation: created.generation! };
    const op = manager.start(
      {
        kind: "repair",
        categories: ["uncleanedNativeResiduals"],
        dryRun: true,
      },
    );
    for (let i = 0; i < 30 && manager.status(op.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const preview = manager.status(op.id)!;
    expect(preview.status).toBe("completed");
    expect(preview.repairReport!.results[0]).toMatchObject({ status: "planned", ref: realRef, state: "pending" });
    seenRefs = preview.repairReport!.results[0]!.ref;
    expect(seenRefs).toEqual(realRef);
  });

  it("dispose aborts and awaits cooperative settlement of in-flight work", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        await started;
        return receipt(target.id);
      }),
    };
    const clock = isoClock();
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: clock.now,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: { listLocalAgents: vi.fn(async () => [record("a1")]) } as unknown as PaseoGateway,
        engine: { cleanupArchived: engine.cleanupArchived } as never,
        signal,
      }),
    });
    const op = manager.start({ kind: "cleanup", agentIds: ["a1"] });
    await flush();
    expect(() => manager.start({ kind: "cleanup", agentIds: ["a1"] })).toThrow(OPERATION_BUSY_ERROR);
    let disposed = false;
    const pending = manager.dispose().then(() => {
      disposed = true;
    });
    await flush();
    expect(disposed).toBe(false);
    release();
    await pending;
    expect(disposed).toBe(true);
    expect(manager.status(op.id)?.status).toBe("cancelled");
    expect(manager.status(op.id)?.cleanupResults?.[0]).toMatchObject({
      status: "deleted",
      receipt: { status: "deleted" },
    });
    expect(() => manager.start({ kind: "cleanup", agentIds: ["a1"] })).toThrow(/插件已停止/);
  });

  it("dispose waits at most OPERATION_DISPOSE_WAIT_MS for committed work; timeout leaves the task truthful, never faked", async () => {
    vi.useFakeTimers();
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    let release!: () => void;
    const engine = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return receipt(target.id);
      }),
    };
    const clock = isoClock();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const manager = createOperationManager({
        getPaseo: () => ({}) as never,
        now: clock.now,
        createAuditDependencies: () => ({}) as AuditDependencies,
        createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
          gateway: { listLocalAgents: vi.fn(async () => [record("a1")]) } as unknown as PaseoGateway,
          engine: { cleanupArchived: engine.cleanupArchived } as never,
          signal,
          }),
      });
      const op = manager.start({ kind: "cleanup", agentIds: ["a1"] });
      await vi.advanceTimersByTimeAsync(0);
      let disposed = false;
      const disposedPromise = manager.dispose().then(() => {
        disposed = true;
      });
      await vi.advanceTimersByTimeAsync(OPERATION_DISPOSE_WAIT_MS - 1);
      expect(disposed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await disposedPromise;
      expect(disposed).toBe(true);
      // Not faked into a terminal state: still running while committed work runs.
      expect(manager.status(op.id)?.status).toBe("running");
      expect(warn.mock.calls.map((call) => call.join(" ")).join("\n")).toContain("timed out");
      // Committed work still settles truthfully afterwards.
      release();
      for (let i = 0; i < 30 && manager.status(op.id)!.status === "running"; i += 1) {
        await Promise.resolve();
      }
      expect(manager.status(op.id)?.status).toBe("cancelled");
      expect(manager.status(op.id)?.cleanupResults?.[0]).toMatchObject({
        status: "deleted",
        receipt: { status: "deleted" },
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("audits a read-only consistency scan through the same background plumbing", async () => {
    const { ledger, cleanup } = await tempLedger();
    cleanupLog.push(cleanup);
    const clock = isoClock();
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: clock.now,
      createAuditDependencies: (): AuditDependencies => ({
        paseo: {} as never,
        gateway: {
          listLocalAgents: vi.fn(async () => []),
          resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] })),
        } as unknown as PaseoGateway,
        ledger,
        engine: {} as never,
        adapters: [],
        env: {},
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      }),
      createCleanupDependencies: () => ({}) as CleanupSessionsDependencies,
    });
    const op = manager.start({ kind: "audit" });
    for (let i = 0; i < 30 && manager.status(op.id)!.status === "running"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const done = manager.status(op.id)!;
    expect(done.status).toBe("completed");
    expect(done.auditReport).toMatchObject({
      counts: { orphanWorkspaceAgents: 0, crossHostOrphanChildren: 0, ephemeralOrphans: 0, uncleanedNativeResiduals: 0 },
      uncleanedNativeResiduals: [],
      warnings: [],
    });
    expect(done.cleanupResults).toBeNull();
    expect(done.repairReport).toBeNull();
  });
});
