/**
 * Dispatch 232-B integration tests: service scheduler → RecordEngine and
 * consistency repair → RecordEngine/ledger, using ONLY temporary ledgers and
 * synthetic provider doubles. No real session data is touched.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  ARCHIVE_REPAIR_BATCH_LIMIT,
  DEFAULT_REPAIR_BUDGET_MS,
  HARD_DELETE_CONFIRM_ERROR,
  REPAIR_BATCH_LIMIT,
  RESIDUAL_CONFIRMATION_REQUIRED_ERROR,
  isNativeSessionSharedWithLiveAgents,
  runConsistencyAudit,
  runConsistencyRepair,
  type AuditDependencies,
} from "../audit/reconciler";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import type { LifecycleAdapter } from "../adapters/types";
import { cleanupArchivedSessions, type CleanupSessionsDependencies } from "../service";
import { createLiveListReader } from "../live-list";
import { MAX_BATCH_SIZE } from "../../shared/contracts";
import { createResidualLedger, type ResidualLedger } from "./ledger";
import { createRecordEngine, type RecordEngine } from "./record-engine";
import type {
  ArchivedRecord,
  GuardOutcome,
  NativeInspection,
  ProviderLifecycleAdapter,
  RecordReceipt,
  ResidualRecord,
} from "./types";
import type { EphemeralExecutor } from "./record-engine";

const NOW = () => new Date("2026-12-24T12:00:00.000Z");
const ARCHIVED_AT = "2026-12-20T00:00:00.000Z";

function liveRecord(
  id: string,
  overrides: Partial<PaseoAgentRecord> = {},
): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "dsh", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

async function withLedger<T>(
  prefix: string,
  run: (ledger: ResidualLedger, filePath: string, dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc232-${prefix}-`));
  try {
    const filePath = path.join(dir, "residual-ledger.v2.json");
    const ledger = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
    await ledger.load();
    return await run(ledger, filePath, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type FakeAdapter = ProviderLifecycleAdapter & {
  inspect: ReturnType<typeof vi.fn>;
  purge: ReturnType<typeof vi.fn>;
}

function fakeAdapter(options: {
  id?: string;
  inspect: (target: { provider: string; nativeSessionId: string; cwd: string }) => Promise<NativeInspection>;
  purge?: (target: { provider: string; nativeSessionId: string; cwd: string }) => Promise<Record<string, never> | { refused: { reason: string } }>;
}): FakeAdapter {
  const id = options.id ?? "dsh";
  return {
    id,
    matches: (provider: string) => provider === id,
    hardDelete: true,
    inspect: vi.fn(options.inspect),
    purge: vi.fn(options.purge ?? (async () => ({}))),
  } as unknown as FakeAdapter;
}

function gatewayOf(records: PaseoAgentRecord[]): PaseoGateway {
  return {
    listLocalAgents: vi.fn(async () => records),
    listAgents: vi.fn(async () => records),
    refreshAgent: vi.fn(async (_paseo: unknown, id: string) => records.find((r) => r.id === id) ?? null),
    deleteAgent: vi.fn(async () => {}),
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] })),
  } as unknown as PaseoGateway;
}

function makeEngine(
  ledger: ResidualLedger,
  adapter: FakeAdapter,
  overrides: {
    guardArchived?: (record: ArchivedRecord, phase: "purge" | "paseoDelete") => Promise<GuardOutcome>;
    guardResidual?: (record: ResidualRecord) => Promise<GuardOutcome>;
    isStillAllowed?: () => boolean;
    deletePaseoAgent?: (record: ArchivedRecord) => Promise<void>;
    onAudit?: (entry: unknown) => void;
    ephemeral?: EphemeralExecutor;
    guardEphemeral?: (target: unknown) => Promise<GuardOutcome>;
  } = {},
): RecordEngine {
  const deleted: string[] = [];
  void deleted;
  return createRecordEngine({
    ledger,
    now: NOW,
    getAdapter: (provider) => (provider === adapter.id ? adapter : null),
    guardArchived: overrides.guardArchived
      ? async (record, phase) => overrides.guardArchived!(record, phase)
      : async () => ({ ok: true }),
    guardResidual: overrides.guardResidual ?? (async () => ({ ok: true })),
    isStillAllowed: overrides.isStillAllowed,
    deletePaseoAgent: overrides.deletePaseoAgent ?? (async () => {}),
    onAudit: overrides.onAudit as never,
    ephemeral: overrides.ephemeral,
    guardEphemeral: overrides.guardEphemeral as never,
  });
}

function auditDeps(
  ledger: ResidualLedger,
  engine: RecordEngine,
  gateway: PaseoGateway,
  overrides: Partial<AuditDependencies> = {},
): AuditDependencies {
  return {
    paseo: {} as never,
    gateway,
    ledger,
    engine,
    adapters: [],
    now: NOW,
    ...overrides,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Service scheduler → engine
// ───────────────────────────────────────────────────────────────────────────

describe("232-B cleanupArchivedSessions delegates every archived target to the engine", () => {
  it("normal loop: inspect → gate → purge → fresh inspect → Paseo delete; receipt carries ancillary notice", async () => {
    await withLedger("svc-normal", async (ledger) => {
      const order: string[] = [];
      let purged = false;
      const adapter = fakeAdapter({
        inspect: async () => {
          order.push("inspect");
          return purged
            ? { verdict: "clean", ancillary: [{ category: "antigravity.brain", location: "brain/<UUID>/" }] }
            : { verdict: "present", residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }] };
        },
        purge: async () => {
          order.push("purge");
          purged = true;
          return {};
        },
      });
      const records = [
        liveRecord("a1", { provider: "dsh", archivedAt: ARCHIVED_AT }),
      ];
      const gateway = gatewayOf(records);
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          order.push(`paseo:${record.id}`);
        },
      });
      const seen: unknown[] = [];
      const outcome = await cleanupArchivedSessions(["a1"], {
        gateway,
        engine,
        budgetMs: 20_000,
        now: () => 0,
        onResult: (result) => {
          seen.push(result);
        },
      });
      expect(outcome.remainingIds).toEqual([]);
      expect(outcome.truncated).toBe(false);
      expect(outcome.results).toHaveLength(1);
      const result = outcome.results[0]!;
      expect(result).toMatchObject({
        agentId: "a1",
        status: "deleted",
        providerDeleted: true,
        paseoDeleted: true,
        error: null,
        provider: "dsh",
        nativeSessionId: "native-a1",
      });
      expect(result.receipt).toMatchObject({
        targetId: "a1",
        status: "deleted",
        providerDeleted: true,
        paseoDeleted: true,
        nativeClean: true,
        notice: {
          code: "deleted_with_ancillary_residue",
          message: "会话已删除，仍有附属数据",
          categories: ["antigravity.brain"],
        },
      });
      expect(result.receipt!.notice!.hint).toContain("一致性体检");
      expect(seen).toHaveLength(1);
      expect(order).toEqual(["inspect", "purge", "inspect", "paseo:a1"]);
      expect(adapter.inspect).toHaveBeenCalledTimes(2);
    });
  });

  it("already-clean native side skips purge yet still goes through the DELETE_PASEO gate", async () => {
    await withLedger("svc-clean", async (ledger) => {
      const adapter = fakeAdapter({ inspect: async () => ({ verdict: "clean" }) });
      const deleted: string[] = [];
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          deleted.push(record.id);
        },
      });
      const outcome = await cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
        engine,
        now: () => 0,
      });
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(deleted).toEqual(["a1"]);
      expect(outcome.results[0]).toMatchObject({
        status: "deleted",
        providerDeleted: false,
        paseoDeleted: true,
        receipt: { status: "deleted", nativeClean: true, paseoDeleted: true, providerDeleted: false },
      });
    });
  });

  it("purge reports success but blocking residue remains → failed, record/Paseo untouched, never counted deleted", async () => {
    await withLedger("svc-residue", async (ledger) => {
      const adapter = fakeAdapter({
        inspect: async () => ({
          verdict: "present",
          residues: [{ category: "antigravity.conversations.db-wal", location: "conversations/<UUID>.db-wal" }],
        }),
        purge: async () => ({}),
      });
      const deleted: string[] = [];
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          deleted.push(record.id);
        },
      });
      const outcome = await cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
        engine,
        now: () => 0,
      });
      expect(deleted).toEqual([]);
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(adapter.inspect).toHaveBeenCalledTimes(2);
      const result = outcome.results[0]!;
      expect(result).toMatchObject({ status: "provider_failed", providerDeleted: false, paseoDeleted: false });
      expect(result.receipt).toMatchObject({ status: "failed", providerDeleted: false, paseoDeleted: false, nativeClean: false });
      expect(result.receipt!.error).toContain("仍有阻断残留");
      expect(result.receipt!.residues).toEqual([
        { category: "antigravity.conversations.db-wal", location: "conversations/<UUID>.db-wal" },
      ]);
    });
  });

  it("explicit purge refusal with residue → needs_attention receipt, no Paseo delete", async () => {
    await withLedger("svc-refused", async (ledger) => {
      const adapter = fakeAdapter({
        inspect: async () => ({
          verdict: "present",
          residues: [{ category: "claude.sibling", location: "sessions/<UUID>/" }],
        }),
        purge: async () => ({ refused: { reason: "no transcript anchor; refusing destructive delete" } }),
      });
      const deleted: string[] = [];
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          deleted.push(record.id);
        },
      });
      const outcome = await cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { provider: "dsh", archivedAt: ARCHIVED_AT })]),
        engine,
        now: () => 0,
      });
      expect(deleted).toEqual([]);
      expect(outcome.results[0]!.status).toBe("provider_failed");
      expect(outcome.results[0]!.receipt).toMatchObject({
        status: "needs_attention",
        paseoDeleted: false,
        providerDeleted: false,
        reason: "no transcript anchor; refusing destructive delete",
      });
    });
  });

  it("purge throws a transient error but the fresh inspect is clean → clean wins (report is not the conclusion)", async () => {
    await withLedger("svc-error-clean", async (ledger) => {
      let purged = false;
      const adapter = fakeAdapter({
        inspect: async () => (purged ? { verdict: "clean" } : { verdict: "present", residues: [{ category: "x", location: "y" }] }),
        purge: async () => {
          purged = true;
          throw new Error("CLI exited 1 after deleting");
        },
      });
      const deleted: string[] = [];
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          deleted.push(record.id);
        },
      });
      const outcome = await cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
        engine,
        now: () => 0,
      });
      expect(outcome.results[0]).toMatchObject({
        status: "deleted",
        providerDeleted: true,
        paseoDeleted: true,
        receipt: { status: "deleted", nativeClean: true },
      });
      expect(deleted).toEqual(["a1"]);
    });
  });

  it("guard refusals (shared / unarchived / vanished) never purge and never delete Paseo", async () => {
    for (const refusal of ["provider_shared", "not_archived", "not_found", "stale"] as const) {
      await withLedger(`svc-guard-${refusal}`, async (ledger) => {
        const adapter = fakeAdapter({
          inspect: async () => ({ verdict: "present", residues: [{ category: "x", location: "y" }] }),
        });
        const deletePaseoAgent = vi.fn(async () => {});
        const engine = makeEngine(ledger, adapter, {
          guardArchived: async () => ({ ok: false, status: refusal === "not_found" ? "skipped" : "skipped", reason: refusal }),
          deletePaseoAgent,
        });
        const outcome = await cleanupArchivedSessions(["a1"], {
          gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
          engine,
          now: () => 0,
        });
        expect(adapter.purge).not.toHaveBeenCalled();
        expect(deletePaseoAgent).not.toHaveBeenCalled();
        const result = outcome.results[0]!;
        expect(result.receipt).toMatchObject({ status: "skipped", reason: refusal, providerDeleted: false, paseoDeleted: false });
        if (refusal === "provider_shared") expect(result.status).toBe("provider_shared");
        if (refusal === "not_archived") expect(result.status).toBe("not_archived");
        if (refusal === "not_found") expect(result.status).toBe("not_found");
        if (refusal === "stale") expect(result.status).toBe("provider_failed");
      });
    }
  });

  it("restored/unarchived while the Paseo delete is about to commit → receipt cancelled, Paseo record kept", async () => {
    await withLedger("svc-restore", async (ledger) => {
      const adapter = fakeAdapter({ inspect: async () => ({ verdict: "clean" }) });
      let allowed = true;
      const deletePaseoAgent = vi.fn(async () => {});
      const engine = makeEngine(ledger, adapter, {
        isStillAllowed: () => allowed,
        guardArchived: async (_record, phase) => {
          if (phase === "paseoDelete") allowed = false;
          return { ok: true };
        },
        deletePaseoAgent,
      });
      const outcome = await cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
        engine,
        now: () => 0,
      });
      expect(deletePaseoAgent).not.toHaveBeenCalled();
      expect(outcome.results[0]!.receipt).toMatchObject({
        status: "cancelled",
        reason: "not_allowed",
        paseoDeleted: false,
        providerDeleted: false,
      });
    });
  });

  it("cancellation before any work returns remainingIds and starts nothing; committed purge still settles", async () => {
    await withLedger("svc-cancel", async (ledger) => {
      const adapter = fakeAdapter({
        inspect: async () => ({ verdict: "present", residues: [{ category: "x", location: "y" }] }),
      });
      const deletePaseoAgent = vi.fn(async () => {});
      const engine = makeEngine(ledger, adapter, { deletePaseoAgent });
      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      const none = await cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
        engine,
        signal: alreadyAborted.signal,
        now: () => 0,
      });
      expect(none.results).toEqual([]);
      expect(none.remainingIds).toEqual(["a1"]);
      expect(none.truncated).toBe(true);
      expect(adapter.inspect).not.toHaveBeenCalled();
      expect(adapter.purge).not.toHaveBeenCalled();

      // Cancellation landing AFTER the native purge was committed does not
      // retract it: the native side still settles truthfully (providerDeleted
      // true, nativeClean true). But DELETE_PASEO is a NEW irreversible action
      // whose gate sees the abort → the Paseo record is kept (E7).
      const controller = new AbortController();
      let releasePurge!: () => void;
      let purged = false;
      const slowAdapter = fakeAdapter({
        inspect: async () => (purged ? { verdict: "clean" } : { verdict: "present", residues: [{ category: "x", location: "y" }] }),
        purge: async () => {
          await new Promise<void>((resolve) => {
            releasePurge = () => {
              purged = true;
              resolve();
            };
          });
          return {};
        },
      });
      const slowEngine = makeEngine(ledger, slowAdapter, { deletePaseoAgent });
      const pending = cleanupArchivedSessions(["a1"], {
        gateway: gatewayOf([liveRecord("a1", { archivedAt: ARCHIVED_AT })]),
        engine: slowEngine,
        signal: controller.signal,
        now: () => 0,
      });
      while (slowAdapter.purge.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1));
      controller.abort();
      releasePurge();
      const settled = await pending;
      expect(settled.results[0]!.receipt).toMatchObject({
        status: "cancelled",
        reason: "cancelled",
        providerDeleted: true,
        nativeClean: true,
        paseoDeleted: false,
      });
      expect(deletePaseoAgent).not.toHaveBeenCalled();
    });
  });

  it("budget stops starting new serial items; results keep input order and remainingIds lists the rest", async () => {
    await withLedger("svc-budget", async (ledger) => {
      let clock = 0;
      const adapter = fakeAdapter({ id: "codex", inspect: async () => ({ verdict: "clean" }) });
      const deleted: string[] = [];
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          deleted.push(record.id);
          clock += 25;
        },
      });
      const records = ["c1", "c2", "c3"].map((id) => liveRecord(id, { provider: "codex", archivedAt: ARCHIVED_AT }));
      const outcome = await cleanupArchivedSessions(["c1", "c2", "c3"], {
        gateway: gatewayOf(records),
        engine,
        budgetMs: 20,
        now: () => clock,
      });
      expect(outcome.results.map((r) => r.agentId)).toEqual(["c1"]);
      expect(outcome.remainingIds).toEqual(["c2", "c3"]);
      expect(outcome.truncated).toBe(true);
      expect(deleted).toEqual(["c1"]);
    });
  });

  it("instant not_found / not_archived never reach the engine and carry no receipt", async () => {
    await withLedger("svc-instant", async (ledger) => {
      const adapter = fakeAdapter({ inspect: async () => ({ verdict: "clean" }) });
      const deleted: string[] = [];
      const engine = makeEngine(ledger, adapter, {
        deletePaseoAgent: async (record) => {
          deleted.push(record.id);
        },
      });
      const outcome = await cleanupArchivedSessions(["missing", "live"], {
        gateway: gatewayOf([liveRecord("live", { archivedAt: null })]),
        engine,
        now: () => 0,
      });
      expect(outcome.results.map((r) => [r.agentId, r.status, r.receipt])).toEqual([
        ["missing", "not_found", undefined],
        ["live", "not_archived", undefined],
      ]);
      expect(adapter.inspect).not.toHaveBeenCalled();
      expect(deleted).toEqual([]);
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Consistency audit / repair → ledger refs + engine
// ───────────────────────────────────────────────────────────────────────────

async function enqueue(
  ledger: ResidualLedger,
  agentId: string,
  overrides: { provider?: string; nativeSessionId?: string } = {},
): Promise<{ recordId: string; generation: number }> {
  const result = await ledger.transact({
    type: "enqueue",
    item: {
      agentId,
      provider: overrides.provider ?? "dsh",
      nativeSessionId: overrides.nativeSessionId ?? `native-${agentId}`,
      cwd: "C:\\fixture",
      detectedAt: NOW().toISOString(),
      lastError: null,
    },
  });
  return { recordId: result.recordId!, generation: result.generation! };
}

function presentFor(provider = "dsh") {
  const purged = new Set<string>();
  const adapter = fakeAdapter({
    id: provider,
    inspect: async (target) =>
      purged.has(target.nativeSessionId)
        ? { verdict: "clean" }
        : { verdict: "present", residues: [{ category: `${provider}.session`, location: "sessions/<UUID>" }] },
    purge: async (target) => {
      purged.add(target.nativeSessionId);
      return {};
    },
  });
  return { adapter, purged };
}

describe("232-B consistency audit reads only the committed v2 ledger", () => {
  it("lists every non-excluded record (pending / purging / needs_attention) with ref/state/reason/locations", async () => {
    await withLedger("audit-list", async (ledger) => {
      const pending = await enqueue(ledger, "pending-agent");
      const shared = await enqueue(ledger, "shared-agent", { nativeSessionId: "native-shared" });
      const purging = await enqueue(ledger, "purging-agent");
      await ledger.transact({ type: "beginAttempts", attemptId: "at-q", refs: [purging] });
      const attention = await enqueue(ledger, "attention-agent");
      await ledger.transact({
        type: "markNeedsAttention",
        ref: attention,
        reason: "schema not recognised",
        residues: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
      });
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const gateway = gatewayOf([
        liveRecord("live-owner", { persistence: { provider: "dsh", sessionId: "native-shared" } }),
      ]);
      const report = await runConsistencyAudit(
        auditDeps(ledger, engine, gateway, {
          collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
        }),
      );
      const rows = report.uncleanedNativeResiduals;
      expect(rows.map((row) => row.agentId)).toEqual(["pending-agent", "purging-agent", "attention-agent"]);
      expect(rows.map((row) => row.state)).toEqual(["pending", "purging", "needs_attention"]);
      expect(rows[0]).toMatchObject({
        agentId: "pending-agent",
        provider: "dsh",
        nativeSessionId: "native-pending-agent",
        ref: pending,
        reason: null,
        residueLocations: [],
      });
      expect(rows[1]).toMatchObject({ ref: purging, state: "purging" });
      expect(rows[2]).toMatchObject({
        ref: attention,
        state: "needs_attention",
        reason: "schema not recognised",
        residueLocations: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
      });
      expect(report.counts.uncleanedNativeResiduals).toBe(3);
      // Layer 2: the shared-native record never surfaces as a cleanup target.
      expect(rows.some((row) => row.agentId === "shared-agent")).toBe(false);
      expect(shared.recordId).not.toBe(pending.recordId);
      expect(adapter.inspect).not.toHaveBeenCalled();
      expect(adapter.purge).not.toHaveBeenCalled();
    });
  });

  it("layer 2 also withholds execution: confirming a ref whose native session is now shared never reaches the engine, but yields an audited skipped row and advances progress", async () => {
    await withLedger("layer2-exec", async (ledger) => {
      const ref = await enqueue(ledger, "shared-exec", { nativeSessionId: "native-shared-exec" });
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const gateway = gatewayOf([
        liveRecord("live-owner", { persistence: { provider: "dsh", sessionId: "native-shared-exec" } }),
      ]);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const progress: Array<{ phase?: string; processed?: number; skipped?: number; succeeded?: number; failed?: number; total?: number | null }> = [];
      const report = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["shared-exec"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gateway, { appendAudit, onProgress: (update) => progress.push({ ...update }) }),
      );
      // Suggest-1: a protected confirmed target is never silently swallowed.
      // The engine is not called, but the row is explicitly skipped + audited
      // and counts toward processed/skipped progress so the UI cannot report
      // "repair complete" as if the deletion had succeeded.
      expect(report.results).toHaveLength(1);
      expect(report.results[0]).toMatchObject({
        category: "uncleanedNativeResiduals",
        targetId: "shared-exec",
        status: "skipped",
        error: "原生会话仍被其他活跃会话共享，跳过删除",
        ref,
        state: "pending",
        reason: "provider_shared",
      });
      expect(adapter.inspect).not.toHaveBeenCalled();
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(appendAudit).toHaveBeenCalledTimes(1);
      expect(appendAudit).toHaveBeenCalledWith(expect.objectContaining({
        source: "consistency_repair",
        category: "uncleanedNativeResiduals",
        targetId: "shared-exec",
        provider: "dsh",
        nativeSessionId: "native-shared-exec",
        status: "skipped",
        error: "原生会话仍被其他活跃会话共享，跳过删除",
        recordId: ref.recordId,
        generation: ref.generation,
        verdict: "skipped",
      }));
      expect(progress.find((update) => update.phase === "running")).toMatchObject({ total: 1, processed: 0 });
      const lastProgress = progress.filter((update) => update.processed !== undefined).at(-1);
      expect(lastProgress).toMatchObject({ processed: 1, skipped: 1, succeeded: 0, failed: 0 });
      expect(ledger.committed().records).toMatchObject([{ recordId: ref.recordId, state: "pending", activeAttemptId: null }]);
    });
  });
});

describe("232-B consistency repair binds residual confirmation to recordId+generation", () => {
  it("dry-run plans only pending rows with their ref/state; purging and needs_attention rows are non-confirmable skips", async () => {
    await withLedger("dryrun", async (ledger) => {
      const pending = await enqueue(ledger, "p");
      const purgingRef = await enqueue(ledger, "q");
      await ledger.transact({ type: "beginAttempts", attemptId: "at-old", refs: [purgingRef] });
      const attention = await enqueue(ledger, "u");
      await ledger.transact({
        type: "markNeedsAttention",
        ref: attention,
        reason: "unknown schema",
        residues: [{ category: "codex.state_db", location: "state_5.sqlite" }],
      });
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const gateway = gatewayOf([]);
      const report = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: true },
        auditDeps(ledger, engine, gateway),
      );
      expect(report.dryRun).toBe(true);
      const byAgent = new Map(report.results.map((row) => [row.targetId, row]));
      expect(byAgent.get("p")).toMatchObject({
        status: "planned",
        error: null,
        ref: pending,
        state: "pending",
      });
      expect(byAgent.get("q")).toMatchObject({
        status: "skipped",
        ref: purgingRef,
        state: "purging",
      });
      expect(byAgent.get("u")).toMatchObject({
        status: "skipped",
        state: "needs_attention",
        reason: "unknown schema",
        residues: [{ category: "codex.state_db", location: "state_5.sqlite" }],
        ref: attention,
      });
      expect(report.results.filter((row) => row.status === "planned")).toHaveLength(1);
      expect(report.residualGenerations).toHaveLength(3);
      expect(adapter.purge).not.toHaveBeenCalled();
      // Preview is read-only: ledger untouched.
      expect(ledger.committed().records).toHaveLength(3);
    });
  });

  it("rejects old-client confirmations (agentId only / legacy fingerprint only) and missing confirmTargetIds", async () => {
    await withLedger("old-confirm", async (ledger) => {
      const ref = await enqueue(ledger, "p");
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const deps = auditDeps(ledger, engine, gatewayOf([]));
      const base = { categories: ["uncleanedNativeResiduals"] as const, dryRun: false };
      await expect(
        runConsistencyRepair({ ...base, categories: ["uncleanedNativeResiduals"] }, deps),
      ).rejects.toThrow(HARD_DELETE_CONFIRM_ERROR);
      await expect(
        runConsistencyRepair(
          { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["p"] },
          deps,
        ),
      ).rejects.toThrow(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
      await expect(
        runConsistencyRepair(
          {
            categories: ["uncleanedNativeResiduals"],
            dryRun: false,
            confirmTargetIds: ["p"],
            confirmResidualGenerations: [
              { agentId: "p", provider: "dsh", nativeSessionId: "native-p", detectedAt: NOW().toISOString() },
            ],
          },
          deps,
        ),
      ).rejects.toThrow(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
      await expect(
        runConsistencyRepair(
          { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["p"], confirmResidualRefs: [] },
          deps,
        ),
      ).rejects.toThrow(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
      expect(adapter.inspect).not.toHaveBeenCalled();
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(ledger.committed().records.map((r) => r.recordId)).toEqual([ref.recordId]);
    });
  });

  it("confirmResidualRefs is the authoritative target set; results/audit carry ref+receipt; other records stay untouched", async () => {
    await withLedger("authoritative", async (ledger) => {
      const p1 = await enqueue(ledger, "p1");
      const p2 = await enqueue(ledger, "p2");
      const p3 = await enqueue(ledger, "p3");
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const report = await runConsistencyRepair(
        {
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          // Legacy ids deliberately name different targets; they must not pick records.
          confirmTargetIds: ["p1", "p3"],
          confirmResidualRefs: [p2],
        },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(adapter.purge.mock.calls[0]![0]).toMatchObject({ nativeSessionId: "native-p2" });
      expect(report.results).toHaveLength(1);
      const row = report.results[0]!;
      expect(row).toMatchObject({
        category: "uncleanedNativeResiduals",
        targetId: "p2",
        status: "repaired",
        error: null,
        ref: p2,
        receipt: {
          targetId: "p2",
          ref: p2,
          status: "deleted",
          providerDeleted: true,
          paseoDeleted: false,
          nativeClean: true,
        },
      });
      expect(row.receipt!.attemptId).toBeTruthy();
      expect(ledger.committed().records.map((r) => r.agentId).sort()).toEqual(["p1", "p3"]);
      expect(ledger.committed().records.find((r) => r.agentId === "p1")).toMatchObject(p1);
      expect(ledger.committed().records.find((r) => r.agentId === "p3")).toMatchObject(p3);
      expect(appendAudit).toHaveBeenCalledTimes(1);
      expect(appendAudit.mock.calls[0]![0]).toMatchObject({
        source: "consistency_repair",
        category: "uncleanedNativeResiduals",
        targetId: "p2",
        provider: "dsh",
        nativeSessionId: "native-p2",
        status: "deleted",
        error: null,
        recordId: p2.recordId,
        generation: p2.generation,
        verdict: "deleted",
      });
      expect((appendAudit.mock.calls[0]![0] as { attemptId?: string }).attemptId).toBe(row.receipt!.attemptId);

      // Repeated confirmation of the same already-settled ref: neutral not_found,
      // zero additional purge, other records still untouched.
      const repeat = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["p2"], confirmResidualRefs: [p2] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(repeat.results).toHaveLength(1);
      expect(repeat.results[0]).toMatchObject({
        status: "skipped",
        ref: p2,
        receipt: { status: "skipped", reason: "not_found", providerDeleted: false, nativeClean: false },
      });
      expect(repeat.results[0]!.receipt!.error).toMatch(/不存在|已被处理/);
      expect(ledger.committed().records.map((r) => r.agentId).sort()).toEqual(["p1", "p3"]);
    });
  });

  it("a previewed ref superseded by a newer generation never deletes or removes the new generation", async () => {
    await withLedger("superseded", async (ledger) => {
      const oldRef = await enqueue(ledger, "same-id");
      const newRef = await enqueue(ledger, "same-id");
      expect(newRef.recordId).not.toBe(oldRef.recordId);
      expect(ledger.committed().records.map((r) => r.recordId)).toEqual([newRef.recordId]);
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const staleAttempt = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["same-id"], confirmResidualRefs: [oldRef] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(staleAttempt.results[0]).toMatchObject({
        status: "skipped",
        receipt: { status: "skipped", reason: "not_found", providerDeleted: false },
      });
      expect(ledger.committed().records.map((r) => r.recordId)).toEqual([newRef.recordId]);
      // The new generation is only cleaned by its own ref.
      const fresh = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["same-id"], confirmResidualRefs: [newRef] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(fresh.results[0]?.receipt).toMatchObject({ status: "deleted", ref: newRef });
      expect(ledger.committed().records).toEqual([]);
    });
  });

  it("duplicate refs in one request execute once; ledger-less targets are never invented", async () => {
    await withLedger("dups", async (ledger) => {
      const ref = await enqueue(ledger, "once");
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const report = await runConsistencyRepair(
        {
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          confirmTargetIds: ["once", "once"],
          confirmResidualRefs: [ref, ref],
        },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit: async () => {} }),
      );
      expect(report.results).toHaveLength(1);
      expect(report.results[0]).toMatchObject({ targetId: "once", status: "repaired", ref });
      expect(adapter.purge).toHaveBeenCalledTimes(1);
    });
  });

  it("prewrite ledger write failure: zero purge, record stays pending on disk, receipt says persistence", async () => {
    await withLedger("prewrite-fail", async (ledger, filePath) => {
      const ref = await enqueue(ledger, "w");
      const { adapter } = presentFor();
      const engine = makeEngine(ledger, adapter);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const original = ledger.hooks.beforePersist;
      let armed = true;
      ledger.hooks.beforePersist = async (next, command) => {
        await original?.(next, command);
        if (armed && command !== "migration" && command.type === "beginAttempts") {
          throw Object.assign(new Error("EPERM: ledger write refused"), { code: "EPERM" });
        }
      };
      const failed = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["w"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(adapter.inspect).toHaveBeenCalledTimes(1);
      expect(failed.results[0]).toMatchObject({
        status: "failed",
        receipt: { status: "failed", reason: "persistence", providerDeleted: false, nativeClean: false },
      });
      expect(failed.results[0]!.receipt!.error).toContain("未执行不可逆操作");
      expect(ledger.committed().records).toMatchObject([{ recordId: ref.recordId, state: "pending", activeAttemptId: null }]);
      expect(JSON.parse(await readFile(filePath, "utf8")).records[0]).toMatchObject({ state: "pending", activeAttemptId: null });
      expect(appendAudit.mock.calls[0]![0]).toMatchObject({ status: "failed", verdict: "failed", recordId: ref.recordId });

      // Transient write failure clears: the same ref is retryable and succeeds.
      armed = false;
      const retried = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["w"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(retried.results[0]).toMatchObject({ status: "repaired", receipt: { status: "deleted" } });
      expect(ledger.committed().records).toEqual([]);
    });
  });

  it("purge success but residue still present is a retryable failure, never completion; retry after manual clean completes without another purge", async () => {
    await withLedger("residue", async (ledger) => {
      const ref = await enqueue(ledger, "sticky");
      let clean = false;
      const adapter = fakeAdapter({
        inspect: async () =>
          clean
            ? { verdict: "clean" }
            : { verdict: "present", residues: [{ category: "opencode.storage.part", location: "part/<msgId>/" }] },
        purge: async () => ({}),
      });
      const engine = makeEngine(ledger, adapter);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const first = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["sticky"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(first.results[0]).toMatchObject({
        status: "failed",
        residues: [{ category: "opencode.storage.part", location: "part/<msgId>/" }],
        receipt: { status: "failed", nativeClean: false, providerDeleted: false, paseoDeleted: false },
      });
      expect(first.results[0]!.receipt!.error).toContain("仍有阻断残留");
      expect(ledger.committed().records).toMatchObject([
        { recordId: ref.recordId, state: "pending", activeAttemptId: null },
      ]);
      expect(ledger.committed().records[0]!.lastError).toContain("仍有阻断残留");
      expect(appendAudit.mock.calls[0]![0]).toMatchObject({ status: "failed", verdict: "failed", recordId: ref.recordId });

      // External/manual cleanup makes the fresh inspect clean: same ref now
      // completes with verified_absent and no second purge.
      clean = true;
      const second = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["sticky"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(second.results[0]).toMatchObject({
        status: "repaired",
        ref,
        receipt: { status: "verified_absent", nativeClean: true, providerDeleted: false, paseoDeleted: false, error: null },
      });
      expect(ledger.committed().records).toEqual([]);
      expect(appendAudit.mock.calls[1]![0]).toMatchObject({
        status: "repaired",
        verdict: "verified_absent",
        recordId: ref.recordId,
      });
    });
  });

  it("cancel before the gate: zero purge, record stays pending; cancel after commit settles clean", async () => {
    await withLedger("cancel-engine", async (ledger) => {
      const ref = await enqueue(ledger, "cancel-me");
      const controller = new AbortController();
      let releaseInspect!: (value: NativeInspection) => void;
      let inspectCalls = 0;
      const adapter = fakeAdapter({
        inspect: async () => {
          inspectCalls += 1;
          return new Promise<NativeInspection>((resolve) => {
            releaseInspect = resolve;
          });
        },
      });
      const engine = makeEngine(ledger, adapter);
      const pending = runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["cancel-me"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { signal: controller.signal, appendAudit: async () => {} }),
      );
      while (inspectCalls === 0) await new Promise((r) => setTimeout(r, 1));
      controller.abort();
      releaseInspect({ verdict: "present", residues: [{ category: "x", location: "y" }] });
      const report = await pending;
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(report.results[0]).toMatchObject({
        status: "skipped",
        receipt: { status: "cancelled", reason: "cancelled", providerDeleted: false, nativeClean: false },
      });
      expect(ledger.committed().records).toMatchObject([{ recordId: ref.recordId, state: "pending", activeAttemptId: null }]);
    });
  });

  it("purge refusal with residue → needs_attention (U) with reason/locations; read-only recheck reopens without purging", async () => {
    await withLedger("needs-attention", async (ledger) => {
      const ref = await enqueue(ledger, "u1");
      let mode: "present" | "clean" | "schema" | "busy" = "present";
      const adapter = fakeAdapter({
        inspect: async (): Promise<NativeInspection> => {
          if (mode === "clean") return { verdict: "clean", ancillary: [{ category: "claude.sibling", location: "sessions/<UUID>/" }] };
          if (mode === "schema") {
            return { verdict: "unknown", terminal: true, reason: "structure not recognised", locations: [{ category: "adapter.schema", location: "db" }] };
          }
          if (mode === "busy") return { verdict: "unknown", terminal: false, reason: "SQLITE_BUSY", locations: [{ category: "adapter.busy", location: "db" }] };
          return { verdict: "present", residues: [{ category: "claude.sibling", location: "sessions/<UUID>/" }] };
        },
        purge: async () => ({ refused: { reason: "no transcript anchor; refusing destructive delete" } }),
      });
      const engine = makeEngine(ledger, adapter);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const first = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["u1"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(first.results[0]).toMatchObject({
        status: "skipped",
        receipt: {
          status: "needs_attention",
          reason: "no transcript anchor; refusing destructive delete",
          providerDeleted: false,
          paseoDeleted: false,
          residues: [{ category: "claude.sibling", location: "sessions/<UUID>/" }],
        },
      });
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(ledger.committed().records).toMatchObject([
        {
          recordId: ref.recordId,
          state: "needs_attention",
          reason: "no transcript anchor; refusing destructive delete",
          residueLocations: [{ category: "claude.sibling", location: "sessions/<UUID>/" }],
          activeAttemptId: null,
        },
      ]);
      // U is refused for a new confirmation; it needs read-only recheck first.
      const blocked = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["u1"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(blocked.results[0]).toMatchObject({
        status: "skipped",
        receipt: { status: "needs_attention", providerDeleted: false },
      });

      // Recheck while residue still present: reopened → pending, zero purge.
      const reopened = await engine.recheck(ref.recordId, ref.generation);
      expect(reopened).toMatchObject({ status: "reopened", reason: "residue_present", nativeClean: false, providerDeleted: false });
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(ledger.committed().records).toMatchObject([{ recordId: ref.recordId, state: "pending", activeAttemptId: null }]);
      const noLongerU = await engine.recheck(ref.recordId, ref.generation);
      expect(noLongerU).toMatchObject({ status: "skipped", reason: "not_needs_attention" });

      // Make it U again (refused) then a terminal schema unknown recheck keeps
      // U and only updates reason/locations.
      await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["u1"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      mode = "schema";
      const stillU = await engine.recheck(ref.recordId, ref.generation);
      expect(stillU).toMatchObject({
        status: "needs_attention",
        error: "structure not recognised",
        residues: [{ category: "adapter.schema", location: "db" }],
      });
      expect(ledger.committed().records[0]).toMatchObject({ state: "needs_attention", reason: "structure not recognised" });

      // Retryable unknown recheck reopens to pending with lastError, zero purge.
      mode = "busy";
      const retryable = await engine.recheck(ref.recordId, ref.generation);
      expect(retryable).toMatchObject({ status: "reopened", reason: "inspect_retryable", error: "SQLITE_BUSY" });
      expect(ledger.committed().records[0]).toMatchObject({ state: "pending", lastError: "SQLITE_BUSY" });
      expect(adapter.purge).toHaveBeenCalledTimes(2);

      // User manually clears the residue → recheck after U removes the record
      // with notice; recheck itself never purges.
      mode = "present";
      await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["u1"], confirmResidualRefs: [ref] },
        auditDeps(ledger, engine, gatewayOf([]), { appendAudit }),
      );
      expect(ledger.committed().records[0]).toMatchObject({ state: "needs_attention" });
      const before = adapter.purge.mock.calls.length;
      mode = "clean";
      const verified = await engine.recheck(ref.recordId, ref.generation);
      expect(adapter.purge.mock.calls.length).toBe(before);
      expect(verified).toMatchObject({
        status: "verified_absent",
        nativeClean: true,
        providerDeleted: false,
        notice: { code: "deleted_with_ancillary_residue", categories: ["claude.sibling"] },
      });
      expect(ledger.committed().records).toEqual([]);
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Derived ephemeral orphans + startup recovery
// ───────────────────────────────────────────────────────────────────────────

describe("232-B ephemeral orphans and read-only startup recovery", () => {
  it("ephemeral purge goes through commitGate + fresh inspect; guard refusal and leftover residue are never 'deleted'", async () => {
    await withLedger("ephemeral-engine", async (ledger) => {
      const antigravity = fakeAdapter({ id: "antigravity", inspect: async () => ({ verdict: "clean" }) });
      let state: "present" | "clean" = "present";
      const executor: EphemeralExecutor = {
        inspect: vi.fn(async (): Promise<NativeInspection> =>
          state === "present"
            ? { verdict: "present", residues: [{ category: "antigravity.brain_orphan", location: "brain/<UUID>/" }] }
            : { verdict: "clean" },
        ),
        purge: vi.fn(async () => {
          state = "clean";
          return {};
        }),
      };
      const onAudit = vi.fn();
      const engine = createRecordEngine({
        ledger,
        now: NOW,
        getAdapter: (provider) => (provider === "antigravity" ? antigravity : null),
        ephemeral: executor,
        guardEphemeral: async () => ({ ok: true }),
        onAudit,
      });
      const target = { provider: "antigravity", nativeSessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", reason: "brain_orphan", detail: null };
      const deleted = await engine.cleanupEphemeral(target);
      expect(deleted).toMatchObject({
        targetId: target.nativeSessionId,
        status: "deleted",
        providerDeleted: true,
        nativeClean: true,
        paseoDeleted: false,
      });
      expect(executor.inspect).toHaveBeenCalledTimes(2);
      expect(executor.purge).toHaveBeenCalledTimes(1);
      expect(onAudit).not.toHaveBeenCalled();

      // Guard refusal: zero purge, skipped.
      state = "present";
      (executor.purge as ReturnType<typeof vi.fn>).mockClear();
      const guarded = createRecordEngine({
        ledger,
        now: NOW,
        getAdapter: (provider) => (provider === "antigravity" ? antigravity : null),
        ephemeral: executor,
        guardEphemeral: async () => ({ ok: false, status: "skipped", reason: "provider_shared" }),
      });
      const refused = await guarded.cleanupEphemeral(target);
      expect(refused).toMatchObject({ status: "skipped", reason: "provider_shared", providerDeleted: false, nativeClean: false });
      expect(executor.purge).not.toHaveBeenCalled();

      // Purge reports success but shell still there: failed with residues.
      const stuck = createRecordEngine({
        ledger,
        now: NOW,
        getAdapter: (provider) => (provider === "antigravity" ? antigravity : null),
        ephemeral: { inspect: executor.inspect, purge: vi.fn(async () => ({})) },
        guardEphemeral: async () => ({ ok: true }),
      });
      const failed = await stuck.cleanupEphemeral(target);
      expect(failed).toMatchObject({ status: "failed", providerDeleted: false, nativeClean: false });
      expect(failed.error).toContain("仍有阻断残留");
      expect(failed.residues).toEqual([{ category: "antigravity.brain_orphan", location: "brain/<UUID>/" }]);

      // Cancellation before the gate: inspect/guard may run, purge never.
      const controller = new AbortController();
      controller.abort();
      const purgeSpy = vi.fn(async () => ({}));
      const cancelledEngine = createRecordEngine({
        ledger,
        now: NOW,
        getAdapter: (provider) => (provider === "antigravity" ? antigravity : null),
        ephemeral: { inspect: executor.inspect, purge: purgeSpy },
        guardEphemeral: async () => ({ ok: true }),
      });
      const cancelled = await cancelledEngine.cleanupEphemeral(target, { signal: controller.signal });
      expect(cancelled).toMatchObject({ status: "cancelled", providerDeleted: false, nativeClean: false });
      expect(purgeSpy).not.toHaveBeenCalled();

      // Unsupported provider never reaches purge.
      const unsupported = await engine.cleanupEphemeral({ ...target, provider: "unknown-provider" });
      expect(unsupported).toMatchObject({ status: "skipped", reason: "provider_unsupported", providerDeleted: false });
    });
  });

  it("repair executes ephemeral orphans via the engine receipt, audits category rows, and preview never purges", async () => {
    await withLedger("ephemeral-repair", async (ledger) => {
      const antigravity = fakeAdapter({ id: "antigravity", inspect: async () => ({ verdict: "clean" }) });
      let state: "present" | "clean" = "present";
      const executor: EphemeralExecutor = {
        inspect: vi.fn(async (): Promise<NativeInspection> =>
          state === "present"
            ? { verdict: "present", residues: [{ category: "antigravity.brain_orphan", location: "brain/<UUID>/" }] }
            : { verdict: "clean" },
        ),
        purge: vi.fn(async () => {
          state = "clean";
          return {};
        }),
      };
      const engine = createRecordEngine({
        ledger,
        now: NOW,
        getAdapter: (provider) => (provider === "antigravity" ? antigravity : null),
        ephemeral: executor,
        guardEphemeral: async () => ({ ok: true }),
      });
      const scanAdapter = {
        id: "antigravity",
        capabilities: { hardDelete: true, detectEphemeral: true },
        scanEphemeralOrphans: async () => ({
          items: [
            { provider: "antigravity", nativeSessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", reason: "brain_orphan", detail: null },
            { provider: "antigravity", nativeSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", reason: "jetbox_tmp_orphan", detail: null },
          ],
          warnings: [],
        }),
      } as unknown as LifecycleAdapter;
      const gateway = gatewayOf([]);
      const appendAudit = vi.fn(async (_entry: unknown) => {});
      const deps = auditDeps(ledger, engine, gateway, {
        adapters: [scanAdapter],
        appendAudit,
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      });
      const preview = await runConsistencyRepair({ categories: ["ephemeralOrphans"], dryRun: true }, deps);
      expect(preview.results.filter((row) => row.status === "planned")).toHaveLength(2);
      expect(executor.purge).not.toHaveBeenCalled();

      const executed = await runConsistencyRepair(
        {
          categories: ["ephemeralOrphans"],
          dryRun: false,
          confirmTargetIds: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"],
        },
        deps,
      );
      expect(executor.purge).toHaveBeenCalledTimes(1);
      const repaired = executed.results.find((row) => row.targetId === "cccccccc-cccc-4ccc-8ccc-cccccccccccc")!;
      expect(repaired).toMatchObject({
        status: "repaired",
        error: null,
        receipt: { status: "deleted", providerDeleted: true, nativeClean: true, paseoDeleted: false },
      });
      const unconfirmed = executed.results.find((row) => row.targetId === "dddddddd-dddd-4ddd-8ddd-dddddddddddd")!;
      expect(unconfirmed).toMatchObject({ status: "skipped", error: "Not in confirmTargetIds; skipped" });
      expect(appendAudit).toHaveBeenCalledTimes(1);
      expect(appendAudit.mock.calls[0]![0]).toMatchObject({
        source: "consistency_repair",
        category: "ephemeralOrphans",
        targetId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        status: "deleted",
        error: null,
        verdict: "deleted",
      });
    });
  });

  it("startup recovery only inspects purging records: clean → removed; present → pending; unknown → pending/U; zero purge", async () => {
    await withLedger("recovery", async (ledger, filePath) => {
      const cleanRef = await enqueue(ledger, "q-clean");
      const presentRef = await enqueue(ledger, "q-present");
      const schemaRef = await enqueue(ledger, "q-schema");
      const busyRef = await enqueue(ledger, "q-busy");
      const pendingRef = await enqueue(ledger, "plain-pending");
      const attentionRef = await enqueue(ledger, "plain-u");
      await ledger.transact({
        type: "beginAttempts",
        attemptId: "attempt-clean",
        refs: [cleanRef],
      });
      await ledger.transact({ type: "beginAttempts", attemptId: "attempt-present", refs: [presentRef] });
      await ledger.transact({ type: "beginAttempts", attemptId: "attempt-schema", refs: [schemaRef] });
      await ledger.transact({ type: "beginAttempts", attemptId: "attempt-busy", refs: [busyRef] });
      await ledger.transact({
        type: "markNeedsAttention",
        ref: attentionRef,
        reason: "user must look",
        residues: [{ category: "x", location: "y" }],
      });
      const inspect = vi.fn(async (target: { nativeSessionId: string }): Promise<NativeInspection> => {
        switch (target.nativeSessionId) {
          case "native-q-clean":
            return { verdict: "clean", ancillary: [{ category: "antigravity.brain", location: "brain/<UUID>/" }] };
          case "native-q-present":
            return { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<slug>/<id>" }] };
          case "native-q-schema":
            return { verdict: "unknown", terminal: true, reason: "schema unknown", locations: [{ category: "adapter.schema", location: "db" }] };
          case "native-q-busy":
            return { verdict: "unknown", terminal: false, reason: "SQLITE_BUSY", locations: [{ category: "adapter.busy", location: "db" }] };
          default:
            throw new Error(`unexpected inspect ${target.nativeSessionId}`);
        }
      });
      const adapter = fakeAdapter({ inspect });
      const deletePaseoAgent = vi.fn(async () => {});
      const engine = makeEngine(ledger, adapter, { deletePaseoAgent });
      const receipts = await engine.recoverInterrupted();
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(deletePaseoAgent).not.toHaveBeenCalled();
      expect(inspect.mock.calls.map((call) => call[0].nativeSessionId).sort()).toEqual([
        "native-q-busy",
        "native-q-clean",
        "native-q-present",
        "native-q-schema",
      ]);
      const byId = new Map(receipts.map((receipt) => [receipt.targetId, receipt]));
      expect(byId.get("q-clean")).toMatchObject({
        status: "verified_absent",
        providerDeleted: false,
        nativeClean: true,
        recovered: true,
        notice: { code: "deleted_with_ancillary_residue", categories: ["antigravity.brain"] },
      });
      expect(byId.get("q-present")).toMatchObject({ status: "failed", providerDeleted: false, recovered: true });
      expect(byId.get("q-present")!.error).toContain("中断");
      expect(byId.get("q-schema")).toMatchObject({
        status: "needs_attention",
        providerDeleted: false,
        recovered: true,
        residues: [{ category: "adapter.schema", location: "db" }],
      });
      expect(byId.get("q-busy")).toMatchObject({ status: "failed", providerDeleted: false, recovered: true, error: "SQLITE_BUSY" });

      const onDisk = JSON.parse(await readFile(filePath, "utf8")).records as Array<{
        agentId: string;
        state: string;
        activeAttemptId: string | null;
        lastError: string | null;
        reason: string | null;
      }>;
      expect(onDisk.some((r) => r.agentId === "q-clean")).toBe(false);
      expect(onDisk.find((r) => r.agentId === "q-present")).toMatchObject({ state: "pending", activeAttemptId: null });
      expect(onDisk.find((r) => r.agentId === "q-schema")).toMatchObject({
        state: "needs_attention",
        reason: "schema unknown",
        activeAttemptId: null,
      });
      expect(onDisk.find((r) => r.agentId === "q-busy")).toMatchObject({
        state: "pending",
        lastError: "SQLITE_BUSY",
        activeAttemptId: null,
      });
      // P and U are never touched by startup recovery.
      expect(onDisk.find((r) => r.agentId === "plain-pending")).toMatchObject({
        recordId: pendingRef.recordId,
        state: "pending",
        lastError: null,
      });
      expect(onDisk.find((r) => r.agentId === "plain-u")).toMatchObject({
        recordId: attentionRef.recordId,
        state: "needs_attention",
        reason: "user must look",
      });
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(deletePaseoAgent).not.toHaveBeenCalled();

      // A second startup pass does not re-inspect or purge the already-settled
      // records; only a new persisted purging intent would be inspected again.
      inspect.mockClear();
      const again = await engine.recoverInterrupted();
      expect(again).toEqual([]);
      expect(inspect).not.toHaveBeenCalled();
      expect(adapter.purge).not.toHaveBeenCalled();
    });
  });

  it("bounded repair budget/limits constants remain unchanged for the scheduler", () => {
    expect(DEFAULT_REPAIR_BUDGET_MS).toBe(20_000);
    expect(REPAIR_BATCH_LIMIT).toBe(MAX_BATCH_SIZE);
    expect(ARCHIVE_REPAIR_BATCH_LIMIT).toBe(50);
    const holder = liveRecord("holder", { persistence: { provider: "dsh", sessionId: "session-x" } });
    expect(isNativeSessionSharedWithLiveAgents("dsh", "session-x", undefined, [holder])).toBe(true);
    expect(isNativeSessionSharedWithLiveAgents("codex", "session-x", undefined, [holder])).toBe(false);
  });
});
