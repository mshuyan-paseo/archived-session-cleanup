/**
 * Dispatch 224-B / ASC-01: cancellation landing while a read-only guard awaits must not
 * start a NEW irreversible delete or archive, and must not write repaired/deleted results
 * or audit rows for work that never started. Work whose physical effect already started
 * still settles and audits normally.
 */
import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { EphemeralOrphanItem, ResidualGeneration } from "../../shared/contracts";
import type { NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import type { SafeArchiveOutcome } from "../safety/archive-guard";
import type {
  PaseoAgentRecord,
  PaseoGateway,
  WorkspaceMembershipStatus,
} from "../paseo/gateway";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import type { DeletionAuditEntry } from "./audit-log";
import { runConsistencyRepair, type AuditDependencies } from "./reconciler";

function agentRecord(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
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

function residual(agentId: string, overrides: Partial<PendingNativeCleanupItem> = {}): PendingNativeCleanupItem {
  return {
    agentId,
    provider: "dsh",
    nativeSessionId: `native-${agentId}`,
    cwd: "C:\\project",
    detectedAt: "2026-12-24T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

function ephemeral(provider: string, nativeSessionId: string, reason = "header_only_session"): EphemeralOrphanItem {
  return { provider, nativeSessionId, reason, detail: null };
}

interface HarnessOptions {
  agents?: PaseoAgentRecord[];
  ephemeralItems?: EphemeralOrphanItem[];
  residuals?: PendingNativeCleanupItem[];
  abortOnListCall: number;
  adapters?: ProviderLifecycleAdapter[];
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  archiveAgent?: (agentId: string, prefetchedAgents?: PaseoAgentRecord[]) => Promise<SafeArchiveOutcome>;
  collectCrossHostChildren?: AuditDependencies["collectCrossHostChildren"];
  workspaceStatuses?: Map<string, WorkspaceMembershipStatus>;
}

function makeHarness(options: HarnessOptions) {
  const controller = new AbortController();
  const agents = options.agents ?? [];
  let listCalls = 0;
  const list = vi.fn(async () => {
    listCalls += 1;
    if (listCalls === options.abortOnListCall) controller.abort();
    return [...agents];
  });
  const gateway = {
    listAgents: list,
    listLocalAgents: list,
    resolveWorkspaceStatuses: vi.fn(async (_paseo: PaseoApi, ids: readonly string[]) => {
      const statuses = new Map<string, WorkspaceMembershipStatus>();
      for (const id of ids) statuses.set(id, options.workspaceStatuses?.get(id) ?? "active");
      return { statuses, warnings: [] as string[] };
    }),
    refreshAgent: vi.fn(async () => null),
    deleteAgent: vi.fn(async () => {}),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  const pendingItems = new Map<string, PendingNativeCleanupItem>();
  for (const item of options.residuals ?? []) pendingItems.set(item.agentId, item);
  const pendingStore: PendingNativeCleanupStore = {
    filePath: "synthetic-queue.json",
    load: vi.fn(async () => {}),
    list: () => [...pendingItems.values()],
    get: vi.fn((agentId: string) => pendingItems.get(agentId)),
    add: vi.fn(async (item: PendingNativeCleanupItem) => {
      pendingItems.set(item.agentId, item);
    }),
    remove: vi.fn(async (agentId: string) => pendingItems.delete(agentId)),
    setError: vi.fn(async () => {}),
  };
  const appendAudit = vi.fn(async (_entry: DeletionAuditEntry) => {});
  const deps: AuditDependencies = {
    paseo: {} as PaseoApi,
    gateway,
    pendingStore,
    adapters: options.adapters ?? [],
    getAdapter: options.getAdapter ?? (() => null),
    paseoHome: "C:\\synthetic-paseo-home",
    home: "C:\\synthetic-home",
    env: {},
    appendAudit,
    archiveAgent: options.archiveAgent,
    collectCrossHostChildren: options.collectCrossHostChildren,
    signal: controller.signal,
  };
  return {
    controller,
    deps,
    gateway,
    pendingItems,
    pendingStore,
    appendAudit,
    listCalls: () => listCalls,
  };
}

function ephemeralAdapter(
  id: string,
  items: () => EphemeralOrphanItem[],
  deleteNative: (target: NativeTarget) => Promise<"deleted" | "missing" | "unsupported">,
): ProviderLifecycleAdapter {
  return {
    id,
    matches: (provider) => provider === id,
    capabilities: { hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
    deleteNative: vi.fn(deleteNative),
    scanEphemeralOrphans: async () => ({
      items: items().filter((item) => item.provider === id),
      warnings: [],
    }),
  };
}

function assertNoSettledSideEffect(report: { results: unknown[] }, appendAudit: ReturnType<typeof vi.fn>) {
  expect(report.results).toEqual([]);
  expect(appendAudit).not.toHaveBeenCalled();
}

describe("ASC-01 224-B: cancellation during the reconciler's read-only pre-side-effect guards", () => {
  test("residual branch: abort during verifyLiveBeforeHardDelete's live-list read starts no deleteNative and writes no audit", async () => {
    const deleteNative = vi.fn(async () => "deleted" as const);
    const adapter: ProviderLifecycleAdapter = {
      id: "dsh",
      matches: (provider) => provider === "dsh",
      capabilities: { hardDelete: true, detectEphemeral: false },
      extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
      deleteNative,
    };
    const h = makeHarness({
      residuals: [residual("ghost-agent")],
      abortOnListCall: 2,
      getAdapter: (provider) => (provider === "dsh" ? adapter : null),
    });
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["ghost-agent"] },
      h.deps,
    );
    expect(h.listCalls()).toBe(2);
    expect(h.controller.signal.aborted).toBe(true);
    expect(deleteNative).not.toHaveBeenCalled();
    expect(h.pendingStore.remove).not.toHaveBeenCalled();
    expect(h.pendingStore.setError).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
    expect(h.pendingItems.has("ghost-agent")).toBe(true);
  });

  test("ephemeral non-batch branch: abort inside deleteAndAudit's guard starts no deleteNative and writes no audit", async () => {
    const items = [ephemeral("dsh", "shell-inner")];
    const adapter = ephemeralAdapter("dsh", () => items, async () => "deleted");
    const h = makeHarness({
      ephemeralItems: items,
      abortOnListCall: 3,
      adapters: [adapter],
      getAdapter: (provider) => (provider === "dsh" ? adapter : null),
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-inner"] },
      h.deps,
    );
    expect(h.listCalls()).toBe(3);
    expect(h.controller.signal.aborted).toBe(true);
    expect(adapter.deleteNative).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
  });

  test("ephemeral non-batch branch: abort inside the outer pre-check await starts no deleteNative", async () => {
    const items = [ephemeral("dsh", "shell-outer")];
    const adapter = ephemeralAdapter("dsh", () => items, async () => "deleted");
    const h = makeHarness({
      ephemeralItems: items,
      abortOnListCall: 2,
      adapters: [adapter],
      getAdapter: (provider) => (provider === "dsh" ? adapter : null),
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-outer"] },
      h.deps,
    );
    expect(h.listCalls()).toBe(2);
    expect(h.controller.signal.aborted).toBe(true);
    expect(adapter.deleteNative).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
  });

  test("batch-mode perItem branch: abort during deleteAndAudit's guard starts no deleteNative", async () => {
    const items = [ephemeral("dsh", "shell-per-item")];
    const dsh = ephemeralAdapter("dsh", () => items, async () => "deleted");
    const antigravity = ephemeralAdapter("antigravity", () => [], async () => "deleted");
    (antigravity as unknown as { deleteNativeBatch: () => Promise<Map<string, "deleted" | "missing" | "unsupported">> }).deleteNativeBatch = vi.fn(async () => new Map());
    const h = makeHarness({
      ephemeralItems: items,
      abortOnListCall: 3,
      adapters: [antigravity, dsh],
      getAdapter: (provider) => (provider === "antigravity" ? antigravity : provider === "dsh" ? dsh : null),
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-per-item"] },
      h.deps,
    );
    expect(h.listCalls()).toBe(3);
    expect(h.controller.signal.aborted).toBe(true);
    expect(dsh.deleteNative).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
  });

  test.each([
    ["throwing", async () => { throw new Error("batch CLI failed"); }],
    ["unsettled", async () => new Map<string, "deleted" | "missing" | "unsupported">()],
  ] as const)("CLI batch %s fallback: abort during the per-item fallback guard starts no per-item deleteNative", async (_label, batchImpl) => {
    const items = [ephemeral("antigravity", "zero-step-1", "zero_step_conversation")];
    const antigravity = ephemeralAdapter("antigravity", () => items, async () => "deleted");
    const deleteNativeBatch = vi.fn(batchImpl);
    (antigravity as unknown as { deleteNativeBatch: typeof deleteNativeBatch }).deleteNativeBatch = deleteNativeBatch;
    const h = makeHarness({
      ephemeralItems: items,
      abortOnListCall: 4,
      adapters: [antigravity],
      getAdapter: (provider) => (provider === "antigravity" ? antigravity : null),
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["zero-step-1"] },
      h.deps,
    );
    // #1 snapshot, #2 collection re-check, #3 slice pre-check, #4 fallback deleteAndAudit guard.
    expect(h.listCalls()).toBe(4);
    expect(h.controller.signal.aborted).toBe(true);
    expect(deleteNativeBatch).toHaveBeenCalledTimes(1);
    expect(antigravity.deleteNative).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
  });

  test("orphanWorkspaceAgents: abort during readArchiveList starts no archiveAgent and writes no audit", async () => {
    const agents = [agentRecord("ws-orphan", { workspaceId: "ws-archived" })];
    const archiveAgent = vi.fn(async () => ({ status: "archived" as const }));
    const h = makeHarness({
      agents,
      abortOnListCall: 2,
      archiveAgent,
      workspaceStatuses: new Map([["ws-archived", "archived" as const]]),
    });
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      h.deps,
    );
    expect(h.listCalls()).toBe(2);
    expect(h.controller.signal.aborted).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
  });

  test("crossHostOrphanChildren: abort during readArchiveList starts no archiveAgent and writes no audit", async () => {
    const archiveAgent = vi.fn(async () => ({ status: "archived" as const }));
    const h = makeHarness({
      agents: [],
      abortOnListCall: 2,
      archiveAgent,
      collectCrossHostChildren: async () => ({
        items: [
          {
            agentId: "child-1",
            provider: "dsh",
            title: null,
            parentAgentId: "parent-1",
            parentServerId: "srv_remote",
            parentHostLabel: "remote-pc",
            classification: "orphan",
            reason: "parent_archived",
          },
        ],
        warnings: [],
      }),
    });
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      h.deps,
    );
    expect(h.listCalls()).toBe(2);
    expect(h.controller.signal.aborted).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
    assertNoSettledSideEffect(report, h.appendAudit);
  });

  test("already-started archiveAgent still settles and audits after cancellation lands mid-call", async () => {
    let controllerRef: AbortController | null = null;
    const agents = [agentRecord("ws-started", { workspaceId: "ws-archived" })];
    const archiveAgent = vi.fn(async () => {
      controllerRef!.abort();
      return { status: "archived" as const };
    });
    const h = makeHarness({
      agents,
      abortOnListCall: -1,
      archiveAgent,
      workspaceStatuses: new Map([["ws-archived", "archived" as const]]),
    });
    controllerRef = h.controller;
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      h.deps,
    );
    expect(archiveAgent).toHaveBeenCalledTimes(1);
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "ws-started", status: "repaired" }),
    ]);
    expect(h.appendAudit).toHaveBeenCalledTimes(1);
    expect(h.appendAudit.mock.calls[0]![0]).toMatchObject({ targetId: "ws-started", status: "repaired" });
  });

  test("already-started residual deleteNative still dequeues and audits after cancellation lands mid-call", async () => {
    let controllerRef: AbortController | null = null;
    const deleteNative = vi.fn(async () => {
      controllerRef!.abort();
      return "deleted" as const;
    });
    const adapter: ProviderLifecycleAdapter = {
      id: "dsh",
      matches: (provider) => provider === "dsh",
      capabilities: { hardDelete: true, detectEphemeral: false },
      extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
      deleteNative,
    };
    const h = makeHarness({
      residuals: [residual("ghost-started")],
      abortOnListCall: -1,
      getAdapter: (provider) => (provider === "dsh" ? adapter : null),
    });
    controllerRef = h.controller;
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["ghost-started"] },
      h.deps,
    );
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "ghost-started", status: "repaired" }),
    ]);
    expect(h.appendAudit).toHaveBeenCalledTimes(1);
    expect(h.appendAudit.mock.calls[0]![0]).toMatchObject({ targetId: "ghost-started", status: "deleted" });
    expect(h.pendingItems.has("ghost-started")).toBe(false);
  });

  test("confirmation fingerprints remain compatible with the new gate", async () => {
    // Type-level guard that the fixture's fingerprint shape still matches the public contract.
    const fingerprint: ResidualGeneration = {
      agentId: "ghost-ok",
      provider: "dsh",
      nativeSessionId: "native-ghost-ok",
      detectedAt: "2026-12-24T00:00:00.000Z",
    };
    const deleteNative = vi.fn(async () => "deleted" as const);
    const adapter: ProviderLifecycleAdapter = {
      id: "dsh",
      matches: (provider) => provider === "dsh",
      capabilities: { hardDelete: true, detectEphemeral: false },
      extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
      deleteNative,
    };
    const h = makeHarness({
      residuals: [residual("ghost-ok")],
      abortOnListCall: -1,
      getAdapter: (provider) => (provider === "dsh" ? adapter : null),
    });
    const report = await runConsistencyRepair(
      {
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: ["ghost-ok"],
        confirmResidualGenerations: [fingerprint],
      },
      h.deps,
    );
    expect(report.results).toEqual([expect.objectContaining({ targetId: "ghost-ok", status: "repaired" })]);
    expect(deleteNative).toHaveBeenCalledTimes(1);
  });
});
