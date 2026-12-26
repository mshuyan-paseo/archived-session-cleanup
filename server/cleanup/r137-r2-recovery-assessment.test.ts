/**
 * R137 r2 / R137-2 (red-first regression):
 * Read-only startup reconciliation must not accuse the previous run of a
 * partial deletion merely because the native store is currently clean while
 * the Paseo record still exists. `partial_deletion` is reserved for targets
 * that actually had native persistence AND had entered the native deletion
 * phase. Pending/not-started targets, records with persistence:null, and
 * settled targets that explicitly recorded providerDeleted:false must be
 * labelled honestly as NOT having suffered a partial deletion.
 */
import { describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord } from "../paseo/gateway";
import type { NativeInspection, ProviderLifecycleAdapter } from "./types";
import type { ArchivedCleanupIntent, ArchivedCleanupIntentTarget } from "./archived-intent";
import { reconcileArchivedCleanupIntent } from "./runtime";

const T0 = "2026-12-27T09:00:00.000Z";

function archivedAgent(id: string, persistence: { provider: string; sessionId: string } | null): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence,
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

function target(overrides: Partial<ArchivedCleanupIntentTarget> = {}): ArchivedCleanupIntentTarget {
  return {
    agentId: "archived-a1",
    provider: "dsh",
    nativeSessionId: "native-a1",
    state: "purging",
    outcome: null,
    providerDeleted: false,
    paseoDeleted: false,
    partialDeletion: false,
    error: null,
    updatedAt: T0,
    ...overrides,
  };
}

function intent(targets: ArchivedCleanupIntentTarget[]): ArchivedCleanupIntent {
  return {
    version: 1,
    operationId: "op-r137-r2-assess",
    state: "purging",
    startedAt: T0,
    updatedAt: T0,
    finishedAt: null,
    total: targets.length,
    progress: { processed: 0, succeeded: 0, skipped: 0, failed: 0 },
    targets,
  };
}

function adapter(inspection: NativeInspection): ProviderLifecycleAdapter & { purge: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> } {
  return {
    id: "dsh",
    matches: (provider: string) => provider === "dsh",
    hardDelete: true,
    inspect: vi.fn(async () => inspection),
    purge: vi.fn(async () => {
      throw new Error("reconciliation must never purge");
    }),
  } as unknown as ProviderLifecycleAdapter & { purge: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> };
}

async function reconcileOne(options: {
  target: ArchivedCleanupIntentTarget;
  agents: PaseoAgentRecord[];
  inspection?: NativeInspection;
  getAdapter?: boolean;
}) {
  const fakeAdapter = adapter(options.inspection ?? { verdict: "clean" });
  const listAgents = vi.fn(async () => options.agents);
  const report = await reconcileArchivedCleanupIntent({
    intent: intent([options.target]),
    listAgents,
    getAdapter: options.getAdapter === false ? () => null : () => fakeAdapter,
    now: () => new Date("2026-12-27T09:05:00.000Z"),
    logger: { warn: () => {} },
  });
  expect(fakeAdapter.purge).not.toHaveBeenCalled();
  return { report, view: report.targets[0]!, fakeAdapter, listAgents };
}

describe("R137 r2 / R137-2 recovery assessment: partial_deletion only for persisted, started native deletion", () => {
  it("pending + persisted + currently clean native + Paseo present is NOT partial deletion (honest not_started)", async () => {
    const { view } = await reconcileOne({
      target: target({ state: "pending", outcome: null, providerDeleted: false, paseoDeleted: false }),
      agents: [archivedAgent("archived-a1", { provider: "dsh", sessionId: "native-a1" })],
      inspection: { verdict: "clean" },
    });
    expect(view.assessment).not.toBe("partial_deletion");
    expect(view.assessment).toBe("not_started");
    expect(view.detail).toContain("未开始");
    expect(view.detail).toContain("未发生部分删除");
    expect(view.detail).not.toContain("已永久删除");
    expect(view.paseoRecordPresent).toBe(true);
    expect(view.nativeInspection).toBe("clean");
  });

  it("settled target that explicitly recorded providerDeleted:false is NOT partial deletion even if native is currently clean", async () => {
    const { view } = await reconcileOne({
      target: target({
        state: "settled",
        outcome: "provider_failed",
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        error: "refused before native delete",
      }),
      agents: [archivedAgent("archived-a1", { provider: "dsh", sessionId: "native-a1" })],
      inspection: { verdict: "clean" },
    });
    expect(view.assessment).not.toBe("partial_deletion");
    expect(view.assessment).toBe("native_deletion_unconfirmed");
    expect(view.detail).toContain("providerDeleted=false");
    expect(view.detail).toContain("不属于部分删除");
    expect(view.detail).not.toContain("已永久删除");
    expect(view.providerDeleted).toBe(false);
  });

  it("target with persistence:null (no native data ever persisted) is NOT partial deletion even when Paseo record remains", async () => {
    const { view, fakeAdapter } = await reconcileOne({
      target: target({
        agentId: "archived-no-persist",
        provider: "dsh",
        nativeSessionId: null,
        state: "purging",
        outcome: null,
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
      }),
      agents: [archivedAgent("archived-no-persist", null)],
      inspection: { verdict: "clean" },
    });
    expect(view.assessment).not.toBe("partial_deletion");
    expect(view.assessment).toBe("no_native_persistence");
    expect(view.detail).toContain("无原生持久化");
    expect(view.detail).toContain("未发生原生删除");
    expect(view.detail).toContain("不属于部分删除");
    expect(view.detail).not.toContain("已永久删除");
    expect(view.nativeInspection).toBeNull();
    // There is nothing native to inspect for a record without persistence.
    expect(fakeAdapter.inspect).not.toHaveBeenCalled();
  });

  it("pending target with persistence:null also reports no_native_persistence, never partial_deletion", async () => {
    const { view } = await reconcileOne({
      target: target({
        agentId: "archived-no-persist",
        nativeSessionId: null,
        state: "pending",
        outcome: null,
        providerDeleted: false,
      }),
      agents: [archivedAgent("archived-no-persist", null)],
      inspection: { verdict: "clean" },
    });
    expect(view.assessment).toBe("no_native_persistence");
    expect(view.detail).toContain("不属于部分删除");
  });

  it("positive control: persisted target still purging (in-flight, providerDeleted not yet recorded) + native clean + Paseo present IS partial deletion", async () => {
    const { view } = await reconcileOne({
      target: target({ state: "purging", outcome: null, providerDeleted: false, paseoDeleted: false }),
      agents: [archivedAgent("archived-a1", { provider: "dsh", sessionId: "native-a1" })],
      inspection: { verdict: "clean" },
    });
    expect(view.assessment).toBe("partial_deletion");
    expect(view.detail).toContain("上次清理可能已永久删除");
    expect(view.detail).toContain("Paseo 记录仍在");
    expect(view.detail).toContain("重试仅完成剩余收尾");
  });

  it("positive control: settled target with providerDeleted:true + native clean + Paseo present IS partial deletion", async () => {
    const { view } = await reconcileOne({
      target: target({
        state: "settled",
        outcome: "paseo_failed",
        providerDeleted: true,
        paseoDeleted: false,
        partialDeletion: true,
        error: "删除 Paseo 记录失败",
      }),
      agents: [archivedAgent("archived-a1", { provider: "dsh", sessionId: "native-a1" })],
      inspection: { verdict: "clean" },
    });
    expect(view.assessment).toBe("partial_deletion");
    expect(view.detail).toContain("原生数据已核实不在");
    expect(view.detail).toContain("重试仅完成剩余收尾");
  });

  it("persisted target still purging with native present stays native_present (honest retry), not partial deletion", async () => {
    const { view } = await reconcileOne({
      target: target({ state: "purging", outcome: null, providerDeleted: false }),
      agents: [archivedAgent("archived-a1", { provider: "dsh", sessionId: "native-a1" })],
      inspection: { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<UUID>/" }] },
    });
    expect(view.assessment).toBe("native_present");
    expect(view.detail).toContain("原生数据与 Paseo 记录仍在");
    expect(view.detail).not.toContain("已永久删除");
  });

  it("settled providerDeleted:false + native present reports native_present, not partial deletion", async () => {
    const { view } = await reconcileOne({
      target: target({
        state: "settled",
        outcome: "provider_failed",
        providerDeleted: false,
        paseoDeleted: false,
      }),
      agents: [archivedAgent("archived-a1", { provider: "dsh", sessionId: "native-a1" })],
      inspection: { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<UUID>/" }] },
    });
    expect(view.assessment).toBe("native_present");
    expect(view.assessment).not.toBe("partial_deletion");
  });
});
