/**
 * Dispatch 232-B (229-5) — observer ↔ v2 ledger wiring and the commitGate
 * timing proof. Every fixture is synthetic and lives in os.tmpdir().
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord } from "../paseo/gateway";
import { createSessionObserver } from "../state/session-observer";
import { createResidualLedger } from "./ledger";
import type { ResidualLedger } from "./ledger";
import { createRecordEngine } from "./record-engine";
import type { NativeInspection, ProviderLifecycleAdapter } from "./types";

const NOW = () => new Date("2026-12-24T12:00:00.000Z");

function liveRecord(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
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

const dshAdapter = { hardDelete: true };
const dshOnly = (provider: string) => (provider === "dsh" ? dshAdapter : null);

async function withLedger<T>(
  prefix: string,
  run: (ledger: ResidualLedger, dir: string, filePath: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc232-observer-${prefix}-`));
  try {
    const filePath = path.join(dir, "residual-ledger.v2.json");
    const ledger = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
    return await run(ledger, dir, filePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function fakeAdapter(overrides: Partial<ProviderLifecycleAdapter> & {
  inspection?: NativeInspection;
} = {}): ProviderLifecycleAdapter & { purge: ReturnType<typeof vi.fn> } {
  const inspection = overrides.inspection ?? { verdict: "present", residues: [{ category: "fake", location: "native" }] };
  const purge = vi.fn(async () => ({}));
  return {
    id: "dsh",
    matches: (provider) => provider === "dsh",
    hardDelete: true,
    inspect: vi.fn(async () => inspection),
    purge,
    ...overrides,
  } as ProviderLifecycleAdapter & { purge: ReturnType<typeof vi.fn> };
}

describe("232-B observer uses only v2 ledger commands", () => {
  it("external deletion enqueues a generation through the ledger and persists pending", async () => {
    await withLedger("enqueue", async (ledger, _dir, filePath) => {
      await ledger.load();
      const observer = createSessionObserver({ ledger, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      observer.applySnapshot([liveRecord("agent-a")]);
      await observer.handleDeletion("agent-a");
      const records = ledger.committed().records;
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        agentId: "agent-a",
        provider: "dsh",
        nativeSessionId: "native-agent-a",
        cwd: "C:\\fixture",
        state: "pending",
        activeAttemptId: null,
        generation: 1,
      });
      expect(records[0]!.recordId).toMatch(/^r-000001-[0-9a-f-]{36}$/);
      const onDisk = JSON.parse(await readFile(filePath, "utf8"));
      expect(onDisk.records).toHaveLength(1);
      expect(onDisk.records[0].recordId).toBe(records[0]!.recordId);
      expect(observer.get("agent-a")).toBeUndefined();
    });
  });

  it("a live upsert revokes pending / needs_attention for the same agent id, never purging records", async () => {
    await withLedger("revoke", async (ledger) => {
      await ledger.load();
      const observer = createSessionObserver({ ledger, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      observer.applySnapshot([liveRecord("resurrected"), liveRecord("needs"), liveRecord("in-flight")]);
      await observer.handleDeletion("resurrected");
      await observer.handleDeletion("needs");
      const needsRef = ledger.committed().records.find((r) => r.agentId === "needs")!;
      await ledger.transact({
        type: "markNeedsAttention",
        ref: { recordId: needsRef.recordId, generation: needsRef.generation },
        reason: "schema",
        residues: [{ category: "x", location: "y" }],
      });
      // A purging row must survive every resurrection event (E2: Q is not revocable).
      await observer.handleDeletion("in-flight");
      const inFlight = ledger.committed().records.find((r) => r.agentId === "in-flight")!;
      await ledger.transact({
        type: "beginAttempts",
        attemptId: "attempt-in-flight",
        refs: [{ recordId: inFlight.recordId, generation: inFlight.generation }],
      });
      expect(ledger.committed().records.map((r) => [r.agentId, r.state])).toEqual([
        ["resurrected", "pending"],
        ["needs", "needs_attention"],
        ["in-flight", "purging"],
      ]);

      observer.applyUpdate(liveRecord("resurrected"));
      observer.applyUpdate(liveRecord("needs"));
      observer.noteCreated({ id: "in-flight", provider: "dsh", cwd: "C:\\fixture" } as never);
      await observer.flushResurrectionDequeues();

      expect(ledger.committed().records.map((r) => [r.agentId, r.state, r.activeAttemptId])).toEqual([
        ["in-flight", "purging", "attempt-in-flight"],
      ]);
    });
  });

  it("startup reconciliation revokes records loaded after the first live snapshot (no I/O before load)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "asc232-observer-startup-"));
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const first = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
      await first.load();
      await first.transact({
        type: "enqueue",
        item: { agentId: "early-bird", provider: "dsh", nativeSessionId: "native-early-bird", cwd: "C:\\fixture", detectedAt: NOW().toISOString(), lastError: null },
      });
      await first.whenIdle();

      const restarted = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
      const transact = vi.spyOn(restarted, "transact");
      const observer = createSessionObserver({ ledger: restarted, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      // Snapshot arrives before load: pure memory, no ledger command is issued.
      observer.applySnapshot([liveRecord("early-bird"), liveRecord("still-queued-other")]);
      await restarted.whenIdle();
      expect(transact).not.toHaveBeenCalled();
      expect(restarted.loaded).toBe(false);

      await restarted.load();
      expect(restarted.committed().records.map((r) => r.agentId)).toEqual(["early-bird"]);
      await observer.reconcileResurrected();
      expect(restarted.committed().records).toEqual([]);
      expect(transact).toHaveBeenCalledWith({ type: "revokeForAgent", agentId: "early-bird", reason: "resurrected" });
      expect(transact).not.toHaveBeenCalledWith({ type: "revokeForAgent", agentId: "still-queued-other", reason: "resurrected" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("one-shot own-deletion receipt absorbs only this plugin's echo and is cleared on failure", async () => {
    await withLedger("own", async (ledger) => {
      await ledger.load();
      const observer = createSessionObserver({ ledger, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      observer.applySnapshot([liveRecord("own-1"), liveRecord("own-2"), liveRecord("external")]);
      observer.markOwnDeletion("own-1");
      expect(observer.isStillAllowed({ origin: "residual", record: { agentId: "own-1" } })).toBe(false);
      await observer.handleDeletion("own-1");
      // Echo consumed and index entry removed; nothing enqueued.
      expect(ledger.committed().records).toEqual([]);
      expect(observer.get("own-1")).toBeUndefined();
      // A later genuine external deletion of the same id is not swallowed.
      observer.applySnapshot([liveRecord("own-1"), liveRecord("own-2"), liveRecord("external")]);
      await observer.handleDeletion("own-1");
      expect(ledger.committed().records.map((r) => r.agentId)).toEqual(["own-1"]);

      // Failed own delete rolls the receipt back.
      observer.markOwnDeletion("own-2");
      observer.clearOwnDeletion("own-2");
      await observer.handleDeletion("own-2");
      expect(ledger.committed().records.map((r) => r.agentId).sort()).toEqual(["own-1", "own-2"]);

      // External deletion is never absorbed.
      await observer.handleDeletion("external");
      expect(ledger.committed().records.map((r) => r.agentId).sort()).toEqual(["external", "own-1", "own-2"]);
    });
  });
});

describe("232-B isStillAllowed comes from observer memory (r3-6)", () => {
  it("observer memory judges residual and archived targets", async () => {
    await withLedger("mem", async (ledger) => {
      await ledger.load();
      const observer = createSessionObserver({ ledger, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      observer.applySnapshot([liveRecord("archived-1", { archivedAt: "2026-12-20T00:00:00.000Z" })]);
      expect(observer.isStillAllowed({ origin: "archived", record: { id: "archived-1" } })).toBe(true);
      expect(observer.isStillAllowed({ origin: "archived", record: { id: "unknown" } })).toBe(false);
      expect(observer.isStillAllowed({ origin: "residual", record: { agentId: "archived-1" } })).toBe(false);
      expect(observer.isStillAllowed({ origin: "residual", record: { agentId: "gone" } })).toBe(true);
      observer.applyUpdate(liveRecord("archived-1", { archivedAt: null }));
      expect(observer.isStillAllowed({ origin: "archived", record: { id: "archived-1" } })).toBe(false);
      observer.applySnapshot([liveRecord("archived-1", { archivedAt: "2026-12-20T00:00:00.000Z" })]);
      expect(observer.isStillAllowed({ origin: "archived", record: { id: "archived-1" } })).toBe(true);
      // Snapshot absence prunes memory: no longer known archived.
      observer.applySnapshot([]);
      expect(observer.isStillAllowed({ origin: "archived", record: { id: "archived-1" } })).toBe(false);
    });
  });

  it("residual restored/unarchived while the purging intent is being persisted never reaches purge", async () => {
    await withLedger("race-real", async (ledger, _dir, filePath) => {
      await ledger.load();
      const observer = createSessionObserver({ ledger, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      observer.applySnapshot([]);
      const enqueued = await ledger.transact({
        type: "enqueue",
        item: { agentId: "restore-me", provider: "dsh", nativeSessionId: "native-restore-me", cwd: "C:\\fixture", detectedAt: NOW().toISOString(), lastError: null },
      });
      const adapter = fakeAdapter({ inspection: { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/x" }] } });
      const engine = createRecordEngine({
        ledger,
        getAdapter: () => adapter,
        now: NOW,
        guardResidual: async () => ({ ok: true }),
        isStillAllowed: (target) => (target.origin === "ephemeral" ? true : observer.isStillAllowed(target)),
      });
      const originalBeforePersist = ledger.hooks.beforePersist;
      ledger.hooks.beforePersist = async (next, command) => {
        await originalBeforePersist?.(next, command);
        if (command !== "migration" && command.type === "beginAttempts") {
          // The user's restore/resume observation lands while the intent write
          // is in flight. This is the exact prewrite race window.
          observer.applyUpdate(liveRecord("restore-me", { archivedAt: null, status: "running" }));
        }
      };
      const receipt = await engine.cleanupResidual(enqueued.recordId!, enqueued.generation!);
      expect(receipt.reason).toBe("not_allowed");
      expect(receipt.nativeClean).toBe(false);
      expect(receipt.providerDeleted).toBe(false);
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(adapter.inspect).toHaveBeenCalledTimes(1);
      // The gate withdrew Q back to P. The revocation command issued during the
      // prewrite await could not touch Q (purging is never revocable, E2), so
      // the record is now an ordinary pending row: never purging, never deleted.
      expect(ledger.committed().records.filter((r) => r.recordId === enqueued.recordId)).toMatchObject([
        { state: "pending", activeAttemptId: null },
      ]);
      // The next live observation / reconciliation pass revokes that pending row.
      await observer.flushResurrectionDequeues();
      expect(JSON.parse(await readFile(filePath, "utf8")).records).toEqual([]);
      expect(receipt.status).toBe("skipped");
    });
  });

  it("gate withdrawal returns the intent to pending when only the synchronous memory verdict turned negative", async () => {
    await withLedger("race-withdraw", async (ledger, _dir, filePath) => {
      await ledger.load();
      const enqueued = await ledger.transact({
        type: "enqueue",
        item: { agentId: "restore-manual", provider: "dsh", nativeSessionId: "native-restore-manual", cwd: "C:\\fixture", detectedAt: NOW().toISOString(), lastError: null },
      });
      let allowed = true;
      const adapter = fakeAdapter();
      const engine = createRecordEngine({
        ledger,
        getAdapter: () => adapter,
        now: NOW,
        guardResidual: async () => ({ ok: true }),
        isStillAllowed: () => allowed,
      });
      ledger.hooks.beforePersist = async (_next, command) => {
        if (command !== "migration" && command.type === "beginAttempts") allowed = false;
      };
      const receipt = await engine.cleanupResidual(enqueued.recordId!, enqueued.generation!);
      expect(receipt).toMatchObject({ status: "skipped", reason: "not_allowed", providerDeleted: false, paseoDeleted: false, nativeClean: false });
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(ledger.committed().records[0]).toMatchObject({ state: "pending", activeAttemptId: null, lastError: "已取消" });
      expect(JSON.parse(await readFile(filePath, "utf8")).records[0]).toMatchObject({ state: "pending", activeAttemptId: null });
    });
  });

  it("archived target restored during/after purge is never deleted from Paseo (DELETE_PASEO gate)", async () => {
    await withLedger("archived-restore", async (ledger) => {
      await ledger.load();
      const observer = createSessionObserver({ ledger, getAdapter: dshOnly, now: NOW, logger: { warn: () => {} } });
      observer.applySnapshot([liveRecord("arch-1", { archivedAt: "2026-12-20T00:00:00.000Z" })]);
      const deletePaseoAgent = vi.fn(async () => {});
      let restoredDuringPurge = false;
      const adapter = fakeAdapter({
        inspect: vi.fn(async (): Promise<NativeInspection> =>
          restoredDuringPurge
            ? { verdict: "clean" }
            : { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/x" }] },
        ),
        purge: vi.fn(async () => {
          restoredDuringPurge = true;
          // Restore lands right after the native purge; observer memory flips.
          observer.applyUpdate(liveRecord("arch-1", { archivedAt: null }));
          return {};
        }),
      });
      const engine = createRecordEngine({
        ledger,
        getAdapter: () => adapter,
        now: NOW,
        guardArchived: async () => ({ ok: true }),
        isStillAllowed: (target) => (target.origin === "ephemeral" ? true : observer.isStillAllowed(target)),
        deletePaseoAgent,
      });
      const receipt = await engine.cleanupArchived({
        id: "arch-1",
        provider: "dsh",
        cwd: "C:\\fixture",
        archivedAt: "2026-12-20T00:00:00.000Z",
        persistence: { provider: "dsh", sessionId: "native-arch-1" },
      });
      expect(adapter.purge).toHaveBeenCalledTimes(1);
      expect(receipt).toMatchObject({ status: "cancelled", reason: "not_allowed", providerDeleted: true, paseoDeleted: false, nativeClean: true });
      expect(deletePaseoAgent).not.toHaveBeenCalled();
    });
  });

  it("cancellation during the prewrite await never calls purge and leaves the record pending", async () => {
    await withLedger("cancel-prewrite", async (ledger) => {
      await ledger.load();
      const enqueued = await ledger.transact({
        type: "enqueue",
        item: { agentId: "cancel-me", provider: "dsh", nativeSessionId: "native-cancel-me", cwd: "C:\\fixture", detectedAt: NOW().toISOString(), lastError: null },
      });
      const controller = new AbortController();
      const adapter = fakeAdapter();
      const engine = createRecordEngine({ ledger, getAdapter: () => adapter, now: NOW, guardResidual: async () => ({ ok: true }) });
      ledger.hooks.beforePersist = async (_next, command) => {
        if (command !== "migration" && command.type === "beginAttempts") controller.abort();
      };
      const receipt = await engine.cleanupResidual(enqueued.recordId!, enqueued.generation!, { signal: controller.signal });
      expect(receipt.status).toBe("cancelled");
      expect(receipt.providerDeleted).toBe(false);
      expect(adapter.purge).not.toHaveBeenCalled();
      expect(ledger.committed().records[0]).toMatchObject({ state: "pending", activeAttemptId: null });
    });
  });
});
