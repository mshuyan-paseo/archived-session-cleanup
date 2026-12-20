/**
 * Fix-ASC-Timeout: OperationManager contract tests.
 *
 * Covers: <50ms fast start for audit/repair/cleanup, single-flight conflict
 * refusal, the synchronous irreversible-confirmation gate, live progress
 * increments (total = actionable targets), cooperative mid-run cancellation
 * with partial results preserved, per-item IMMEDIATE cleanup audit writes,
 * a 150-item brain_orphan task completing in ONE run without truncation
 * (plus >200 targets proving the infinite background batch limit), dispose()
 * awaiting the in-flight task, and snapshot copy safety.
 */
import { beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { CleanupResult, EphemeralOrphanItem, OperationSnapshot } from "../shared/contracts";
import type { NativeTarget, ProviderLifecycleAdapter } from "../server/adapters/types";
import {
  createOperationManager,
  OPERATION_BUSY_ERROR,
  type OperationManager,
} from "../server/operation-manager";
import type { PaseoAgentRecord, PaseoGateway } from "../server/paseo/gateway";
import type { SafeArchiveOutcome } from "../server/safety/archive-guard";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "../server/state/pending-native-cleanup-store";
import type { DeletionAuditEntry } from "../server/audit/audit-log";

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "C:\\project",
    workspaceId: "ws-live",
    title: null,
    archivedAt: "2026-11-06T00:00:00.000Z",
    persistence: { provider: "codex", sessionId: `thread-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "closed",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitTerminal(
  manager: OperationManager,
  id: string,
  timeoutMs = 3000,
): Promise<OperationSnapshot> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snapshot = manager.status(id);
    if (snapshot && snapshot.status !== "running") return snapshot;
    if (Date.now() > deadline) throw new Error(`task ${id} did not settle in ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let records: PaseoAgentRecord[];
let agents: PaseoAgentRecord[];
let ephemeralItems: EphemeralOrphanItem[];
let gateway: PaseoGateway;
let pendingStore: PendingNativeCleanupStore;
let paseo: PaseoApi;
let deleteProviderSession: Mock<(record: unknown) => Promise<"deleted" | "missing" | "unsupported">>;
let deleteNative: Mock<(target: NativeTarget) => Promise<"deleted" | "missing" | "unsupported">>;
let archiveAgent: Mock<(agentId: string) => Promise<SafeArchiveOutcome>>;
let appendAudit: Mock<(entry: DeletionAuditEntry) => Promise<void>>;
let appendCleanupAudit: Mock<(result: CleanupResult) => Promise<void>>;
let progressUpdates: Array<Record<string, unknown>>;
let manager: OperationManager;

beforeEach(() => {
  records = [];
  agents = [];
  ephemeralItems = [];
  progressUpdates = [];
  deleteProviderSession = vi.fn(async () => "deleted" as const);
  deleteNative = vi.fn(async () => "deleted" as const);
  archiveAgent = vi.fn(async (agentId: string) => {
    const target = agents.find((agent) => agent.id === agentId);
    if (target) target.archivedAt = "2026-11-07T00:00:00.000Z";
    return { status: "archived" as const };
  });
  appendAudit = vi.fn(async () => {});
  appendCleanupAudit = vi.fn(async () => {});
  // G1-05: both read routes share ONE list mock (routing proven at gateway level).
  const list = vi.fn(async () => [...records, ...agents]);
  gateway = {
    listAgents: list,
    listLocalAgents: list,
    refreshAgent: vi.fn(async (_paseo: PaseoApi, agentId: string) =>
      [...records, ...agents].find((candidate) => candidate.id === agentId) ?? null,
    ),
    resolveWorkspaceStatuses: vi.fn(async () => ({
      statuses: new Map([["ws-live", "active" as const]]),
      warnings: [] as string[],
    })),
    deleteAgent: vi.fn(async (agentId: string) => {
      records = records.filter((candidate) => candidate.id !== agentId);
    }),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  pendingStore = {
    filePath: "synthetic-queue.json",
    load: vi.fn(async () => {}),
    list: () => [] as PendingNativeCleanupItem[],
    get: vi.fn(() => undefined),
    add: vi.fn(async () => {}),
    remove: vi.fn(async () => true),
    setError: vi.fn(async () => {}),
  };
  paseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const found = [...records, ...agents].find((candidate) => candidate.id === id);
          return found ? { agent: found, project: null } : null;
        },
      }),
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv_local", label: "local" }, hosts: [] }),
    },
  } as unknown as PaseoApi;

  const adapter: ProviderLifecycleAdapter = {
    id: "antigravity",
    matches: (provider) => provider === "antigravity",
    capabilities: { hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (r) => r.persistence?.sessionId ?? null,
    deleteNative,
    scanEphemeralOrphans: async (context) => ({
      items: ephemeralItems.filter(
        (item) => !context.activeNativeSessionIds.has(item.provider, item.nativeSessionId),
      ),
      warnings: [],
    }),
  };

  manager = createOperationManager({
    createAuditDependencies: ({ paseo: api, signal, onProgress }) => ({
      paseo: api,
      gateway,
      pendingStore,
      adapters: [adapter],
      getAdapter: (provider) => (adapter.matches(provider) ? adapter : null),
      paseoHome: "C:\\synthetic-home",
      archiveAgent,
      appendAudit,
      collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      signal,
      onProgress: (update) => {
        progressUpdates.push({ ...update });
        onProgress(update);
      },
    }),
    createCleanupDependencies: ({ paseo: api, signal, onProgress }) => ({
      paseo: api,
      gateway,
      deleteProviderSession,
      onResult: appendCleanupAudit,
      signal,
      onProgress: (update) => {
        progressUpdates.push({ ...update });
        onProgress(update);
      },
    }),
    createId: (() => {
      let seq = 0;
      return () => `op-test-${(seq += 1)}`;
    })(),
  });
});

describe("fast start (<50ms) and single-flight", () => {
  test.each(["audit", "repair", "cleanup"] as const)(
    "%s start returns a running snapshot immediately while the engine is gated",
    async (kind) => {
      const gate = deferred<"deleted">();
      if (kind === "cleanup") {
        records = [record("agent-1")];
        deleteProviderSession.mockImplementation(() => gate.promise);
      } else if (kind === "repair") {
        ephemeralItems.push({
          provider: "antigravity",
          nativeSessionId: "shell-1",
          reason: "zero_step_conversation",
          detail: null,
        });
        deleteNative.mockImplementation(() => gate.promise);
      } else {
        (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(() => gate.promise.then(() => []));
      }

      const input =
        kind === "audit"
          ? { kind: "audit" as const }
          : kind === "repair"
            ? { kind: "repair" as const, categories: ["ephemeralOrphans" as const], dryRun: false, confirmTargetIds: ["shell-1"] }
            : { kind: "cleanup" as const, agentIds: ["agent-1"] };

      const t0 = Date.now();
      const snapshot = manager.start(input, paseo);
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(50);
      expect(snapshot.status).toBe("running");
      expect(snapshot.kind).toBe(kind);
      expect(snapshot.progress.phase).toBe("scanning");
      expect(snapshot.finishedAt).toBeNull();
      expect(manager.status(snapshot.id)?.status).toBe("running");

      gate.resolve("deleted");
      const terminal = await waitTerminal(manager, snapshot.id);
      expect(terminal.status).toBe("completed");
      expect(terminal.finishedAt).not.toBeNull();
    },
  );

  test("a second start while a task is running throws the explicit Chinese conflict error", async () => {
    records = [record("agent-1"), record("agent-2")];
    const gate = deferred<"deleted">();
    deleteProviderSession.mockImplementation(() => gate.promise);
    const first = manager.start({ kind: "cleanup", agentIds: ["agent-1"] }, paseo);

    expect(() => manager.start({ kind: "cleanup", agentIds: ["agent-2"] }, paseo)).toThrow(
      OPERATION_BUSY_ERROR,
    );
    expect(() => manager.start({ kind: "audit" }, paseo)).toThrow(
      "已有任务正在运行，请等待当前任务完成或取消后再试",
    );

    gate.resolve("deleted");
    await waitTerminal(manager, first.id);
    // After the terminal state a new task is accepted again.
    const second = manager.start({ kind: "cleanup", agentIds: ["agent-2"] }, paseo);
    expect(second.status).toBe("running");
    await waitTerminal(manager, second.id);
  });

  test("returned snapshots are safe copies (external mutation never leaks)", () => {
    records = [record("agent-1")];
    const snapshot = manager.start({ kind: "cleanup", agentIds: ["agent-1"] }, paseo);
    snapshot.progress.processed = 999;
    snapshot.status = "failed";
    const live = manager.status(snapshot.id)!;
    expect(live.progress.processed).not.toBe(999);
    expect(live.status).toBe("running");
  });

  test("cleanup snapshots carry the submitted agentIds for adoption; audit/repair carry null", async () => {
    records = [record("agent-1"), record("agent-2")];
    const cleanup = manager.start({ kind: "cleanup", agentIds: ["agent-1", "agent-2"] }, paseo);
    expect(cleanup.agentIds).toEqual(["agent-1", "agent-2"]);
    // A re-entering screen adopts through status(): the same ids must come back.
    expect(manager.status(cleanup.id)?.agentIds).toEqual(["agent-1", "agent-2"]);
    await waitTerminal(manager, cleanup.id);
    const audit = manager.start({ kind: "audit" }, paseo);
    expect(audit.agentIds).toBeNull();
    await waitTerminal(manager, audit.id);
    const repair = manager.start(
      { kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: true },
      paseo,
    );
    expect(repair.agentIds).toBeNull();
    await waitTerminal(manager, repair.id);
  });
});

describe("irreversible confirmation gate (parity with consistencyRepairRpc)", () => {
  test.each(["ephemeralOrphans", "uncleanedNativeResiduals"] as const)(
    "refuses %s dryRun:false without confirmTargetIds synchronously",
    (category) => {
      expect(() =>
        manager.start({ kind: "repair", categories: [category], dryRun: false }, paseo),
      ).toThrow(/confirmTargetIds/);
      expect(manager.status()).toBeNull();
    },
  );

  test("refuses an empty confirmTargetIds list and a mixed irreversible selection", () => {
    expect(() =>
      manager.start(
        { kind: "repair", categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [] },
        paseo,
      ),
    ).toThrow(/confirmTargetIds/);
    expect(() =>
      manager.start(
        { kind: "repair", categories: ["orphanWorkspaceAgents", "uncleanedNativeResiduals"], dryRun: false },
        paseo,
      ),
    ).toThrow(/confirmTargetIds/);
    expect(manager.status()).toBeNull();
  });

  test("accepts dry-run previews and reversible repairs without confirmation", async () => {
    const preview = manager.start(
      { kind: "repair", categories: ["ephemeralOrphans"], dryRun: true },
      paseo,
    );
    expect(preview.status).toBe("running");
    await waitTerminal(manager, preview.id);
    const reversible = manager.start(
      { kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: false },
      paseo,
    );
    await waitTerminal(manager, reversible.id);
  });
});

describe("progress reporting", () => {
  test("repair total counts only confirmed targets; unconfirmed skips never inflate it", async () => {
    ephemeralItems.push(
      { provider: "antigravity", nativeSessionId: "shell-a", reason: "zero_step_conversation", detail: null },
      { provider: "antigravity", nativeSessionId: "shell-b", reason: "zero_step_conversation", detail: null },
      { provider: "antigravity", nativeSessionId: "shell-c", reason: "zero_step_conversation", detail: null },
    );
    const snapshot = manager.start(
      { kind: "repair", categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b"] },
      paseo,
    );
    const terminal = await waitTerminal(manager, snapshot.id);
    expect(terminal.status).toBe("completed");
    expect(terminal.progress.total).toBe(2);
    expect(terminal.progress.processed).toBe(2);
    expect(terminal.progress.succeeded).toBe(2);
    // The full-snapshot answer still carries the unconfirmed skip row…
    expect(terminal.repairReport?.results).toHaveLength(3);
    expect(terminal.repairReport?.results[2]).toMatchObject({
      targetId: "shell-c",
      status: "skipped",
      error: "Not in confirmTargetIds; skipped",
    });
    // …but the scanning → running → per-item → finalizing phases were reported.
    expect(progressUpdates[0]).toMatchObject({ phase: "scanning" });
    expect(progressUpdates.some((update) => update.phase === "running" && update.total === 2)).toBe(true);
    expect(progressUpdates.some((update) => update.processed === 1)).toBe(true);
    expect(progressUpdates.at(-1)).toMatchObject({ phase: "finalizing" });
  });

  test("cleanup progress increments per settled item with succeeded/skipped/failed counters", async () => {
    records = [record("agent-1"), record("agent-2")];
    const snapshot = manager.start(
      { kind: "cleanup", agentIds: ["agent-1", "ghost", "agent-2"] },
      paseo,
    );
    const terminal = await waitTerminal(manager, snapshot.id);
    expect(terminal.progress).toMatchObject({
      total: 3,
      processed: 3,
      succeeded: 2,
      skipped: 1, // ghost → not_found (idempotent skip)
      failed: 0,
    });
    expect(terminal.cleanupResults?.map((result) => result.status)).toEqual([
      "deleted",
      "not_found",
      "deleted",
    ]);
  });
});

describe("cooperative cancellation", () => {
  test("cancel mid-run lets the in-flight item finish, keeps partial results and stops the rest", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3"), record("agent-4")];
    const gate = deferred<"deleted">();
    let calls = 0;
    deleteProviderSession.mockImplementation(async () => {
      calls += 1;
      if (calls === 2) return gate.promise;
      return "deleted" as const;
    });
    const snapshot = manager.start(
      { kind: "cleanup", agentIds: ["agent-1", "agent-2", "agent-3", "agent-4"] },
      paseo,
    );
    // Wait until the first item settled and the second is in flight.
    const deadline = Date.now() + 2000;
    while (manager.status(snapshot.id)!.progress.processed < 1) {
      if (Date.now() > deadline) throw new Error("first item never settled");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const cancelled = manager.cancel(snapshot.id)!;
    expect(cancelled.cancelRequested).toBe(true);
    expect(cancelled.status).toBe("running");

    gate.resolve("deleted");
    const terminal = await waitTerminal(manager, snapshot.id);
    expect(terminal.status).toBe("cancelled");
    // The in-flight second item finished cleanly (including its audit write).
    expect(terminal.cleanupResults?.map((result) => result.agentId)).toEqual(["agent-1", "agent-2"]);
    expect(deleteProviderSession).toHaveBeenCalledTimes(2);
    expect(appendCleanupAudit).toHaveBeenCalledTimes(2);
    expect(terminal.progress.processed).toBe(2);
  });

  test("cancel of an unknown id returns the current snapshot without aborting; terminal cancel is a no-op", async () => {
    records = [record("agent-1")];
    const snapshot = manager.start({ kind: "cleanup", agentIds: ["agent-1"] }, paseo);
    const terminal = await waitTerminal(manager, snapshot.id);
    const unknown = manager.cancel("op-does-not-exist")!;
    expect(unknown.id).toBe(snapshot.id);
    expect(unknown.cancelRequested).toBe(false);
    const again = manager.cancel(snapshot.id)!;
    expect(again.status).toBe(terminal.status);
    expect(again.cancelRequested).toBe(false);
  });

  test("a cancelled repair keeps the already-produced partial results", async () => {
    ephemeralItems.push(
      { provider: "antigravity", nativeSessionId: "shell-a", reason: "zero_step_conversation", detail: null },
      { provider: "antigravity", nativeSessionId: "shell-b", reason: "zero_step_conversation", detail: null },
    );
    const gate = deferred<"deleted">();
    let calls = 0;
    deleteNative.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return gate.promise;
      return "deleted" as const;
    });
    const snapshot = manager.start(
      { kind: "repair", categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b"] },
      paseo,
    );
    // The first delete is in flight (the scan already ran); cancel now.
    const deadline = Date.now() + 2000;
    while (deleteNative.mock.calls.length < 1) {
      if (Date.now() > deadline) throw new Error("first delete never started");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    manager.cancel(snapshot.id);
    gate.resolve("deleted");
    const terminal = await waitTerminal(manager, snapshot.id);
    expect(terminal.status).toBe("cancelled");
    expect(terminal.repairReport?.results).toHaveLength(1);
    expect(terminal.repairReport?.results[0]).toMatchObject({ targetId: "shell-a", status: "repaired" });
    expect(deleteNative).toHaveBeenCalledTimes(1);
    // The executed delete was audited immediately.
    expect(appendAudit).toHaveBeenCalledTimes(1);
  });
});

describe("per-item immediate audit writes (cleanup)", () => {
  test("audit entries land while the task is still running, never end-batched", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    const gate = deferred<"deleted">();
    let calls = 0;
    deleteProviderSession.mockImplementation(async () => {
      calls += 1;
      if (calls === 3) return gate.promise;
      return "deleted" as const;
    });
    const snapshot = manager.start(
      { kind: "cleanup", agentIds: ["agent-1", "agent-2", "agent-3"] },
      paseo,
    );
    const deadline = Date.now() + 2000;
    while (appendCleanupAudit.mock.calls.length < 2) {
      if (Date.now() > deadline) throw new Error("first two audit writes never landed");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Two items already audited while the third is still in flight.
    expect(manager.status(snapshot.id)!.status).toBe("running");
    expect(appendCleanupAudit.mock.calls.map(([result]) => result.agentId)).toEqual([
      "agent-1",
      "agent-2",
    ]);
    gate.resolve("deleted");
    const terminal = await waitTerminal(manager, snapshot.id);
    expect(terminal.status).toBe("completed");
    expect(appendCleanupAudit).toHaveBeenCalledTimes(3);
  });
});

describe("large background tasks complete without truncation", () => {
  function pushBrainOrphans(count: number): string[] {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const id = `brain-${index}`;
      ids.push(id);
      ephemeralItems.push({
        provider: "antigravity",
        nativeSessionId: id,
        reason: "brain_orphan",
        detail: "stale",
      });
    }
    return ids;
  }

  test("150 brain_orphan targets complete in ONE task (no 25-id batching, no budget cut)", async () => {
    const ids = pushBrainOrphans(150);
    const snapshot = manager.start(
      { kind: "repair", categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      paseo,
    );
    const terminal = await waitTerminal(manager, snapshot.id, 10_000);
    expect(terminal.status).toBe("completed");
    expect(terminal.repairReport?.results).toHaveLength(150);
    expect(terminal.repairReport?.results.every((result) => result.status === "repaired")).toBe(true);
    expect(deleteNative).toHaveBeenCalledTimes(150);
    expect(appendAudit).toHaveBeenCalledTimes(150);
    expect(terminal.progress).toMatchObject({ total: 150, processed: 150, succeeded: 150 });
  });

  test("background repair exceeds the synchronous 200-target batch cap (infinite limit wiring)", async () => {
    const ids = pushBrainOrphans(250);
    const snapshot = manager.start(
      { kind: "repair", categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      paseo,
    );
    const terminal = await waitTerminal(manager, snapshot.id, 10_000);
    expect(terminal.status).toBe("completed");
    expect(terminal.repairReport?.results.every((result) => result.status === "repaired")).toBe(true);
    expect(deleteNative).toHaveBeenCalledTimes(250);
  });
});

describe("status semantics and failure surfacing", () => {
  test("status() is null before any task; unknown id returns null; omitted id returns the latest", async () => {
    expect(manager.status()).toBeNull();
    expect(manager.status("op-none")).toBeNull();
    records = [record("agent-1")];
    const snapshot = manager.start({ kind: "cleanup", agentIds: ["agent-1"] }, paseo);
    await waitTerminal(manager, snapshot.id);
    expect(manager.status()!.id).toBe(snapshot.id);
    expect(manager.status("op-none")).toBeNull();
    expect(manager.status(snapshot.id)!.status).toBe("completed");
  });

  test("an engine failure closes the task as failed with the real error", async () => {
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));
    const snapshot = manager.start({ kind: "cleanup", agentIds: ["agent-1"] }, paseo);
    const terminal = await waitTerminal(manager, snapshot.id);
    expect(terminal.status).toBe("failed");
    expect(terminal.error).toContain("daemon offline");
    expect(terminal.finishedAt).not.toBeNull();
  });
});

describe("dispose lifecycle", () => {
  test("dispose aborts the in-flight task and AWAITS its settlement", async () => {
    records = [record("agent-1"), record("agent-2")];
    const gate = deferred<"deleted">();
    deleteProviderSession.mockImplementation(() => gate.promise);
    const snapshot = manager.start({ kind: "cleanup", agentIds: ["agent-1", "agent-2"] }, paseo);

    // Wait until the FIRST item is really in flight (a cancel before any item
    // starts would stop the loop immediately — nothing to await).
    const deadline = Date.now() + 2000;
    while (deleteProviderSession.mock.calls.length < 1) {
      if (Date.now() > deadline) throw new Error("first delete never started");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    let settled = false;
    const disposing = manager.dispose().then(() => {
      settled = true;
    });
    // The executor is still gated: dispose must not resolve yet.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(manager.status(snapshot.id)!.cancelRequested).toBe(true);

    gate.resolve("deleted");
    await disposing;
    expect(settled).toBe(true);
    const terminal = manager.status(snapshot.id)!;
    expect(terminal.status).toBe("cancelled");
    // The in-flight item finished and was audited before disposal completed.
    expect(appendCleanupAudit).toHaveBeenCalledTimes(1);
    // A disposed manager refuses new tasks.
    expect(() => manager.start({ kind: "audit" }, paseo)).toThrow(/插件已停止/);
  });

  test("dispose with no task resolves immediately", async () => {
    await expect(manager.dispose()).resolves.toBeUndefined();
  });
});
