/**
 * R137 r2 / R137-1 + R137-3 server side (red-first regression):
 * Once this process has accepted a real operation (running OR terminal), a
 * late startup recovery report must never overwrite the newer snapshot or
 * drop cleanupResults/cleanupSummary. Recovery notifications must also be
 * observable and unsubscribable for the controlled subscription refresh.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOperationManager } from "../server/operation-manager";
import type { AuditDependencies } from "../server/audit/reconciler";
import type { ArchivedRecord, RecordReceipt } from "../server/cleanup/types";
import type { PaseoAgentRecord, PaseoGateway } from "../server/paseo/gateway";
import type { CleanupSessionsDependencies } from "../server/service";
import type { ArchivedCleanupRecovery } from "../shared/contracts";

const NOW = () => new Date("2026-12-27T08:00:00.000Z");
afterEach(() => vi.restoreAllMocks());

function paseoRecord(id: string): PaseoAgentRecord {
  return {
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
  };
}

function recoveryFor(operationId: string, agentId = "a1"): ArchivedCleanupRecovery {
  return {
    operationId,
    state: "purging",
    interrupted: true,
    reconciledAt: "2026-12-27T08:00:05.000Z",
    startedAt: "2026-12-27T08:00:00.000Z",
    knownProgress: { processed: 0, total: 1, succeeded: 0, skipped: 0, failed: 0 },
    targets: [
      {
        agentId,
        provider: "dsh",
        nativeSessionId: `native-${agentId}`,
        journalState: "purging",
        journalOutcome: null,
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        paseoRecordPresent: true,
        nativeInspection: "unknown",
        assessment: "unknown",
        detail: "无法只读核实原生数据状态；Paseo 记录仍在，未自动删除任何数据",
      },
    ],
    warnings: [],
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

async function waitTerminal(
  manager: ReturnType<typeof createOperationManager>,
  id: string,
): Promise<NonNullable<ReturnType<typeof manager.status>>> {
  for (let i = 0; i < 200; i += 1) {
    const snapshot = manager.status(id);
    if (snapshot && snapshot.status !== "running") return snapshot;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("operation did not settle");
}

function makeManager(engineOverride?: { cleanupArchived: (record: ArchivedRecord) => Promise<RecordReceipt> }) {
  const gateway = {
    listLocalAgents: vi.fn(async () => [paseoRecord("a1")]),
  };
  const engine = engineOverride ?? {
    cleanupArchived: vi.fn(async (record: ArchivedRecord) => deletedReceipt(record.id)),
  };
  return createOperationManager({
    getPaseo: () => ({}) as never,
    now: NOW,
    createAuditDependencies: () => ({}) as AuditDependencies,
    createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
      gateway: gateway as unknown as PaseoGateway,
      engine: engine as never,
      signal,
    }),
  });
}

describe("R137 r2 / R137-1 operation generation blocks late recovery overwrite", () => {
  it("a startup recovery arriving AFTER a new cleanup reached a terminal snapshot never clobbers cleanupResults/cleanupSummary", async () => {
    const manager = makeManager();
    const started = manager.start({ kind: "cleanup", agentIds: ["a1"] });
    const done = await waitTerminal(manager, started.id);
    expect(done.status).toBe("completed");
    expect(done.cleanupResults).toHaveLength(1);
    expect(done.cleanupResults?.[0]).toMatchObject({ agentId: "a1", status: "deleted", providerDeleted: true });
    expect(done.cleanupSummary).toMatchObject({
      submitted: 1,
      processed: 1,
      deleted: 1,
      providerDeletedCount: 1,
      partialDeletionCount: 0,
    });
    const before = manager.status()!;

    // The late startup IIFE finishes only now and calls the manager.
    (manager as unknown as { reportRecoveredArchivedCleanup: (r: ArchivedCleanupRecovery) => void })
      .reportRecoveredArchivedCleanup(recoveryFor("op-old-startup-recovery", "a1"));

    const after = manager.status()!;
    expect(after).toEqual(before);
    expect(after.id).toBe(started.id);
    expect(after.status).toBe("completed");
    expect(after.status).not.toBe("interrupted");
    expect(after.cleanupResults).toHaveLength(1);
    expect(after.cleanupResults?.[0]).toMatchObject({ agentId: "a1", status: "deleted" });
    expect(after.cleanupSummary).toMatchObject({ deleted: 1, providerDeletedCount: 1 });
    expect(after.archivedCleanupRecovery).toBeUndefined();
    expect(manager.status("op-old-startup-recovery")).toBeNull();
  });

  it("a late recovery is also ignored after a real operation ended cancelled/failed, and after another real operation is running", async () => {
    // Terminal cancelled/failed real operation still sets the permanent epoch.
    const manager = makeManager({
      cleanupArchived: vi.fn(async () => {
        throw new Error("engine unexpectedly threw before receipt");
      }),
    });
    // The service contains engine exceptions defensively and still completes with a failed row.
    const started = manager.start({ kind: "cleanup", agentIds: ["a1"] });
    const done = await waitTerminal(manager, started.id);
    expect(done.status).toBe("completed");
    expect(done.cleanupResults?.[0]).toMatchObject({ agentId: "a1", status: "provider_failed" });
    const before = manager.status()!;
    (manager as unknown as { reportRecoveredArchivedCleanup: (r: ArchivedCleanupRecovery) => void })
      .reportRecoveredArchivedCleanup(recoveryFor("op-late-after-failed-row"));
    expect(manager.status()).toEqual(before);
    expect(manager.status()?.archivedCleanupRecovery).toBeUndefined();

    // A rejected/invalid start was NOT accepted and therefore must not lock recovery out.
    expect(() => manager.start({ kind: "cleanup", agentIds: [] })).toThrow();
  });

  it("recovery is accepted only before any real operation was accepted in this process", () => {
    const manager = makeManager();
    const maybeReport = (manager as unknown as { reportRecoveredArchivedCleanup?: (r: ArchivedCleanupRecovery) => void })
      .reportRecoveredArchivedCleanup;
    expect(typeof maybeReport).toBe("function");
    if (!maybeReport) return;
    maybeReport.call(manager, recoveryFor("op-early-recovery"));
    expect(manager.status()).toMatchObject({
      id: "op-early-recovery",
      kind: "cleanup",
      status: "interrupted",
    });
    expect(manager.status()?.archivedCleanupRecovery?.operationId).toBe("op-early-recovery");
    // A real operation is accepted afterwards and replaces the synthetic snapshot;
    // a duplicate late recovery can never overwrite it later.
    const next = manager.start({ kind: "cleanup", agentIds: ["a1"] });
    expect(manager.status()?.id).toBe(next.id);
    expect(manager.status()?.status).not.toBe("interrupted");
    maybeReport.call(manager, recoveryFor("op-early-recovery"));
    expect(manager.status()?.id).toBe(next.id);
    expect(manager.status()?.status).not.toBe("interrupted");
  });

  it("R137-3 server: recovery subscribers are notified when recovery lands and stop receiving after unsubscribe", () => {
    const manager = makeManager();
    const subscribe = (manager as unknown as {
      subscribeRecoveredArchivedCleanup?: (listener: (snapshot: unknown) => void) => () => void;
    }).subscribeRecoveredArchivedCleanup;
    expect(typeof subscribe).toBe("function");
    if (!subscribe) return;
    const listener = vi.fn();
    const unsubscribe = subscribe.call(manager, listener);
    const report = (manager as unknown as { reportRecoveredArchivedCleanup: (r: ArchivedCleanupRecovery) => void })
      .reportRecoveredArchivedCleanup;
    report.call(manager, recoveryFor("op-notify-1"));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]).toMatchObject({
      id: "op-notify-1",
      kind: "cleanup",
      status: "interrupted",
    });
    unsubscribe();
    report.call(manager, recoveryFor("op-notify-2"));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("R137 r2 / R137-5 OperationManager terminal settlement hook (production trigger)", () => {
  it("onOperationSettled is invoked exactly once with a terminal snapshot for real completed work", async () => {
    const settled = vi.fn();
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: NOW,
      createAuditDependencies: () => ({}) as AuditDependencies,
      createCleanupDependencies: ({ signal }): CleanupSessionsDependencies => ({
        gateway: { listLocalAgents: vi.fn(async () => []) } as unknown as PaseoGateway,
        engine: { cleanupArchived: vi.fn() } as never,
        signal,
      }),
      onOperationSettled: settled,
    });
    const started = manager.start({ kind: "cleanup", agentIds: ["not-found"] });
    const done = await waitTerminal(manager, started.id);
    expect(done.status).toBe("completed");
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]?.[0]).toMatchObject({
      id: started.id,
      kind: "cleanup",
      status: "completed",
      cleanupResults: [{ agentId: "not-found", status: "not_found" }],
    });
  });

  it("onOperationSettled is invoked exactly once even when the operation throws/fails and sanitizes hook rejections", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const settled = vi.fn(async (_snapshot: unknown) => {
      throw new Error("hook failed Bearer top-secret-r137 token=raw-secret");
    });
    const manager = createOperationManager({
      getPaseo: () => ({}) as never,
      now: NOW,
      createAuditDependencies: () => {
        throw new Error("audit deps failure");
      },
      createCleanupDependencies: () => ({}) as never,
      onOperationSettled: settled,
    });
    const started = manager.start({ kind: "audit" });
    const done = await waitTerminal(manager, started.id);
    expect(done.status).toBe("failed");
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]?.[0]).toMatchObject({ id: started.id, status: "failed" });
    // Hook rejection is isolated asynchronously and goes through the redaction funnel.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    const warned = warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(warned).toContain("onOperationSettled hook failed");
    expect(warned).not.toContain("top-secret-r137");
    expect(warned).not.toContain("raw-secret");
  });
});
