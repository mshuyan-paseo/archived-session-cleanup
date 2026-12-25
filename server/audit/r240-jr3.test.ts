/**
 * 240-J-r3 regressions:
 * - runConsistencyRepair is the third defense layer: direct JS callers get the
 *   same dry-run normalization, array caps and residual-ref validation as
 *   OperationManager.start / op.start;
 * - runConsistencyAudit propagates AbortSignal into workspace + cross-host
 *   collection and stops between/after adapters when cancelled.
 * All dependencies are synthetic doubles; no real session data is touched.
 */
import { describe, expect, it, vi } from "vitest";

import { MAX_OPERATION_TARGETS } from "../../shared/contracts";
import type { LifecycleAdapter } from "../adapters/types";
import type { ResidualLedger } from "../cleanup/ledger";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import {
  runConsistencyAudit,
  runConsistencyRepair,
  type AuditDependencies,
} from "./reconciler";

const NOW = () => new Date("2026-12-25T00:00:00.000Z");

function agent(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: null,
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function auditDeps(overrides: Partial<AuditDependencies> = {}): AuditDependencies {
  const gateway = {
    listLocalAgents: vi.fn(async () => [] as PaseoAgentRecord[]),
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] as string[] })),
  } as unknown as PaseoGateway;
  return {
    paseo: {} as never,
    gateway,
    ledger: {
      load: async () => {},
      committed: () => ({ version: 2, nextGeneration: 1, records: [] }),
    } as unknown as ResidualLedger,
    engine: { cleanupResidual: vi.fn(), cleanupEphemeral: vi.fn() } as never,
    adapters: [],
    env: {},
    now: NOW,
    appendAudit: async () => {},
    collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
    ...overrides,
  };
}

function ephemeralAdapter(
  id: string,
  scanEphemeralOrphans: (context: unknown) => Promise<{ items: unknown[]; warnings: string[] }>,
): LifecycleAdapter {
  return {
    id,
    capabilities: { detectEphemeral: true },
    scanEphemeralOrphans,
  } as unknown as LifecycleAdapter;
}

const ephemeralItem = (nativeSessionId: string) => ({
  provider: "antigravity",
  nativeSessionId,
  reason: "brain_orphan",
  detail: null,
});

describe("240-J-r3 runConsistencyRepair third defense layer", () => {
  it("direct JS call with dryRun undefined is strictly a dry-run preview and never calls cleanupEphemeral", async () => {
    const cleanupEphemeral = vi.fn(async () => ({
      targetId: "shell-1",
      status: "deleted" as const,
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      error: null,
    }));
    const scan = vi.fn(async () => ({ items: [ephemeralItem("shell-1")], warnings: [] }));
    const deps = auditDeps({
      adapters: [ephemeralAdapter("antigravity", scan)],
      engine: { cleanupResidual: vi.fn(), cleanupEphemeral } as never,
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: undefined as never, confirmTargetIds: ["shell-1"] },
      deps,
    );
    expect(report.dryRun).toBe(true);
    expect(report.results).toMatchObject([{ targetId: "shell-1", status: "planned" }]);
    expect(report.results[0]).not.toHaveProperty("receipt");
    expect(cleanupEphemeral).not.toHaveBeenCalled();
  });

  it("rejects malformed confirmResidualRefs synchronously even for direct preview or execution calls", async () => {
    const cleanupResidual = vi.fn();
    const cleanupEphemeral = vi.fn();
    const deps = auditDeps({ engine: { cleanupResidual, cleanupEphemeral } as never });
    const malformed: unknown[][] = [
      [{ recordId: "", generation: 1 }],
      [{ recordId: "r-1", generation: 0 }],
      [{ recordId: "r-1", generation: -1 }],
      [{ recordId: "r-1", generation: 1.5 }],
      [{ recordId: "r-1", generation: "1" }],
      [{ recordId: "r-1" }],
      [{ agentId: "agent-a" }],
    ];
    for (const confirmResidualRefs of malformed) {
      await expect(
        runConsistencyRepair(
          { categories: ["orphanWorkspaceAgents"], dryRun: true, confirmResidualRefs } as never,
          deps,
        ),
      ).rejects.toThrow(/valid confirmResidualRefs/);
    }
    await expect(
      runConsistencyRepair(
        {
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          confirmTargetIds: ["agent-a"],
          confirmResidualRefs: [{ recordId: "r-1", generation: 0 }],
        },
        deps,
      ),
    ).rejects.toThrow(/valid confirmResidualRefs/);
    expect(cleanupResidual).not.toHaveBeenCalled();
    expect(cleanupEphemeral).not.toHaveBeenCalled();
  });

  it.each([
    ["confirmTargetIds", () => Array.from({ length: MAX_OPERATION_TARGETS + 1 }, (_, i) => `a-${i}`)],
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
    [
      "confirmResidualRefs",
      () =>
        Array.from({ length: MAX_OPERATION_TARGETS + 1 }, (_, i) => ({
          recordId: `r-${i}`,
          generation: 1,
        })),
    ],
  ])("rejects over-limit %s synchronously at the runConsistencyRepair entry", async (field, makeArray) => {
    const deps = auditDeps();
    const input = {
      categories: ["orphanWorkspaceAgents"],
      dryRun: true,
      [field]: makeArray(),
    };
    await expect(runConsistencyRepair(input as never, deps)).rejects.toThrow(/不能超过/);
  });
});

describe("240-J-r3 read-only audit AbortSignal propagation", () => {
  it("passes the signal to workspace resolution and stops before classification/adapters when aborted during it", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const resolveWorkspaceStatuses = vi.fn(
      async (_paseo: unknown, _ids: readonly string[], signal?: AbortSignal) => {
        receivedSignal = signal;
        controller.abort();
        return { statuses: new Map([["ws-archived", "archived" as const]]), warnings: [] as string[] };
      },
    );
    const scan = vi.fn(async () => ({ items: [ephemeralItem("shell-late")], warnings: [] }));
    const deps = auditDeps({
      gateway: {
        listLocalAgents: vi.fn(async () => [agent("orphan-1", { workspaceId: "ws-archived" })]),
        resolveWorkspaceStatuses,
      } as unknown as PaseoGateway,
      adapters: [ephemeralAdapter("antigravity", scan)],
      signal: controller.signal,
    });
    const report = await runConsistencyAudit(deps);
    expect(resolveWorkspaceStatuses).toHaveBeenCalledWith(expect.anything(), ["ws-archived"], controller.signal);
    expect(receivedSignal).toBe(controller.signal);
    expect(report.orphanWorkspaceAgents).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it("passes the signal into collectCrossHostOrphanChildren and stops before later adapters once aborted", async () => {
    const controller = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    const collectCrossHostChildren = vi.fn(async (dependencies: { signal?: AbortSignal }) => {
      seenSignals.push(dependencies.signal);
      return { items: [], warnings: [] };
    });
    const firstScan = vi.fn(async () => {
      controller.abort();
      return { items: [ephemeralItem("shell-cancelled")], warnings: [] };
    });
    const secondScan = vi.fn(async () => ({ items: [ephemeralItem("shell-later")], warnings: [] }));
    const deps = auditDeps({
      adapters: [
        ephemeralAdapter("antigravity", firstScan),
        ephemeralAdapter("dsh", secondScan),
      ],
      collectCrossHostChildren: collectCrossHostChildren as never,
      signal: controller.signal,
    });
    const report = await runConsistencyAudit(deps);
    expect(seenSignals).toEqual([controller.signal]);
    expect(firstScan).toHaveBeenCalledTimes(1);
    expect(secondScan).not.toHaveBeenCalled();
    // A scan cancelled in flight must not contribute partial items/warnings.
    expect(report.ephemeralOrphans).toEqual([]);
  });
});
