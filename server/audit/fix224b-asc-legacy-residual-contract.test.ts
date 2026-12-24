/**
 * Dispatch 224-B / ASC-02: residual confirmation fingerprints must stay readable for
 * legacy persisted data (empty provider from the v0.2.0 ledger migration, empty
 * detectedAt accepted by the queue reader). The legacy residual stays visible and is
 * never silently dropped or deleted just because its provider is empty.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import {
  consistencyRepairRpc,
  operationSnapshotSchema,
  residualGenerationSchema,
  type ResidualGeneration,
} from "../../shared/contracts";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import type { PaseoAgentRecord, PaseoGateway, WorkspaceMembershipStatus } from "../paseo/gateway";
import {
  createPendingNativeCleanupStore,
  legacyLedgerPaths,
  type PendingNativeCleanupItem,
  type PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import { runConsistencyRepair, type AuditDependencies } from "./reconciler";

const LEGACY_AGENT = "legacy-agent";
const LEGACY_NATIVE = "legacy-native";
const LEGACY_TIME = "2026-01-02T03:04:05.000Z";
const NORMAL_AGENT = "normal-agent";
const NORMAL_NATIVE = "normal-native";
const NORMAL_TIME = "2026-12-24T01:00:00.000Z";
const NOW = "2026-12-24T02:00:00.000Z";

let home: string;

function makeDeps(store: PendingNativeCleanupStore, getAdapter: AuditDependencies["getAdapter"]): AuditDependencies {
  const list = vi.fn(async (): Promise<PaseoAgentRecord[]> => []);
  const gateway = {
    listAgents: list,
    listLocalAgents: list,
    resolveWorkspaceStatuses: vi.fn(async (_paseo: PaseoApi, ids: readonly string[]) => {
      const statuses = new Map<string, WorkspaceMembershipStatus>();
      for (const id of ids) statuses.set(id, "active");
      return { statuses, warnings: [] as string[] };
    }),
    deleteAgent: vi.fn(async () => {}),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  return {
    paseo: {} as PaseoApi,
    gateway,
    pendingStore: store,
    adapters: [],
    getAdapter,
    paseoHome: home,
    home,
    env: {},
    appendAudit: vi.fn(async () => {}),
  };
}

function snapshotFor(repairReport: unknown) {
  return {
    id: "op-repair-legacy",
    kind: "repair" as const,
    status: "completed" as const,
    startedAt: NOW,
    finishedAt: NOW,
    cancelRequested: false,
    progress: { phase: "finalizing" as const, processed: 1, total: 1, succeeded: 1, skipped: 0, failed: 0, detail: null },
    error: null,
    categories: ["uncleanedNativeResiduals" as const],
    dryRun: true,
    auditReport: null,
    repairReport: repairReport as never,
    cleanupResults: null,
    agentIds: null,
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-asc-224b-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("ASC-02 224-B: residual fingerprints accept legacy empty provider/detectedAt", () => {
  test("residualGenerationSchema and the RPC output/input/snapshot contracts accept empty provider and detectedAt while keeping non-empty identity", () => {
    const legacy: ResidualGeneration = {
      agentId: LEGACY_AGENT,
      provider: "",
      nativeSessionId: LEGACY_NATIVE,
      detectedAt: "",
    };
    expect(residualGenerationSchema.safeParse(legacy).success).toBe(true);
    expect(
      consistencyRepairRpc.output.safeParse({ dryRun: true, results: [], residualGenerations: [legacy] }).success,
    ).toBe(true);
    expect(
      consistencyRepairRpc.input.safeParse({
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: [LEGACY_AGENT],
        confirmResidualGenerations: [legacy],
      }).success,
    ).toBe(true);
    expect(operationSnapshotSchema.safeParse(snapshotFor({ dryRun: true, results: [], residualGenerations: [legacy] })).success).toBe(true);
    // The identity fields that the real legacy migration always requires stay non-empty.
    expect(residualGenerationSchema.safeParse({ ...legacy, agentId: "" }).success).toBe(false);
    expect(residualGenerationSchema.safeParse({ ...legacy, nativeSessionId: "" }).success).toBe(false);
  });

  test("a residual migrated from the real v0.2.0 ledger (provider:'') flows through runConsistencyRepair output, both SDK contracts, and confirmation without being deleted", async () => {
    const legacyPath = legacyLedgerPaths(home)[0]!;
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(
      legacyPath,
      JSON.stringify({
        entries: [
          {
            agentId: LEGACY_AGENT,
            nativeSyncState: "pending_retry",
            nativeSessionId: LEGACY_NATIVE,
            deletedAt: LEGACY_TIME,
            lastError: null,
          },
        ],
      }),
      "utf8",
    );
    const store = createPendingNativeCleanupStore({ paseoHome: home, logger: { warn: vi.fn() } });
    await store.load();
    const migrated = store.get(LEGACY_AGENT);
    expect(migrated).toMatchObject({ agentId: LEGACY_AGENT, provider: "", nativeSessionId: LEGACY_NATIVE, cwd: "", detectedAt: LEGACY_TIME });
    await store.add({
      agentId: NORMAL_AGENT,
      provider: "dsh",
      nativeSessionId: NORMAL_NATIVE,
      cwd: "C:\\project",
      detectedAt: NORMAL_TIME,
      lastError: null,
    });

    const deleteNative = vi.fn(async (_target: { nativeSessionId: string | null }) => "deleted" as const);
    const dshAdapter: ProviderLifecycleAdapter = {
      id: "dsh",
      matches: (provider) => provider === "dsh",
      capabilities: { hardDelete: true, detectEphemeral: false },
      extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
      deleteNative,
    };
    const deps = makeDeps(store, (provider) => (provider === "dsh" ? dshAdapter : null));

    const preview = await runConsistencyRepair({ categories: ["uncleanedNativeResiduals"], dryRun: true }, deps);
    expect(preview.results.map((result) => [result.targetId, result.status])).toEqual([
      [LEGACY_AGENT, "planned"],
      [NORMAL_AGENT, "planned"],
    ]);
    expect(preview.residualGenerations).toEqual([
      { agentId: LEGACY_AGENT, provider: "", nativeSessionId: LEGACY_NATIVE, detectedAt: LEGACY_TIME },
      { agentId: NORMAL_AGENT, provider: "dsh", nativeSessionId: NORMAL_NATIVE, detectedAt: NORMAL_TIME },
    ]);

    // Contract-level: the real SDK parses RPC outputs and operation snapshots with these schemas.
    const parsedOutput = consistencyRepairRpc.output.parse(preview);
    expect(parsedOutput.residualGenerations).toEqual(preview.residualGenerations);
    const parsedSnapshot = operationSnapshotSchema.parse(snapshotFor(preview));
    expect(parsedSnapshot.repairReport?.residualGenerations).toEqual(preview.residualGenerations);
    const parsedInput = consistencyRepairRpc.input.parse({
      categories: ["uncleanedNativeResiduals"],
      dryRun: false,
      confirmTargetIds: [LEGACY_AGENT, NORMAL_AGENT],
      confirmResidualGenerations: preview.residualGenerations,
    });
    expect(parsedInput.confirmResidualGenerations).toHaveLength(2);

    const executed = await runConsistencyRepair(
      parsedInput,
      deps,
    );
    expect(executed.results).toEqual([
      expect.objectContaining({ targetId: LEGACY_AGENT, status: "skipped", error: "Provider deletion unsupported" }),
      expect.objectContaining({ targetId: NORMAL_AGENT, status: "repaired" }),
    ]);
    // Only the normal provider's native data is deleted; the empty-provider legacy entry stays queued intact.
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(deleteNative.mock.calls[0]![0]).toMatchObject({ nativeSessionId: NORMAL_NATIVE });
    expect(store.get(LEGACY_AGENT)).toMatchObject({ agentId: LEGACY_AGENT, provider: "", nativeSessionId: LEGACY_NATIVE, detectedAt: LEGACY_TIME });
    expect(store.get(NORMAL_AGENT)).toBeUndefined();
    expect(executed.results.some((result) => result.targetId === LEGACY_AGENT && result.status === "repaired")).toBe(false);
  });

  test("a persisted queue entry with empty detectedAt still previews and parses through the output contracts", async () => {
    const queuePath = path.join(home, "plugin-data", "archived-session-cleanup", "pending-native-cleanups.json");
    await mkdir(path.dirname(queuePath), { recursive: true });
    const legacyItem: PendingNativeCleanupItem = {
      agentId: "old-empty-time",
      provider: "dsh",
      nativeSessionId: "old-native",
      cwd: "C:\\project",
      detectedAt: "",
      lastError: null,
    };
    await writeFile(queuePath, JSON.stringify({ version: 1, items: [legacyItem] }), "utf8");
    const store = createPendingNativeCleanupStore({ filePath: queuePath, paseoHome: home, logger: { warn: vi.fn() } });
    await store.load();
    expect(store.get("old-empty-time")).toMatchObject({ detectedAt: "", provider: "dsh" });
    const deps = makeDeps(store, () => null);
    const preview = await runConsistencyRepair({ categories: ["uncleanedNativeResiduals"], dryRun: true }, deps);
    expect(preview.results).toEqual([expect.objectContaining({ targetId: "old-empty-time", status: "planned" })]);
    expect(preview.residualGenerations).toEqual([
      { agentId: "old-empty-time", provider: "dsh", nativeSessionId: "old-native", detectedAt: "" },
    ]);
    expect(() => consistencyRepairRpc.output.parse(preview)).not.toThrow();
    expect(() => operationSnapshotSchema.parse(snapshotFor(preview))).not.toThrow();
    expect(store.get("old-empty-time")).toBeDefined();
  });
});
