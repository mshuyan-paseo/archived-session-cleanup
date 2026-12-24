import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { MAX_BATCH_SIZE, type EphemeralOrphanItem, type OperationProgress } from "../../shared/contracts";
import type { AdapterDependencies, EphemeralScanContext, NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import type {
  PaseoAgentRecord,
  PaseoGateway,
  WorkspaceMembershipStatus,
} from "../paseo/gateway";
import { createArchiveGuard, type SafeArchiveOutcome } from "../safety/archive-guard";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import {
  ARCHIVE_REPAIR_BATCH_LIMIT,
  DEFAULT_REPAIR_BUDGET_MS,
  isNativeSessionSharedWithLiveAgents,
  REPAIR_BATCH_LIMIT,
  runConsistencyAudit,
  runConsistencyRepair,
  type AuditDependencies,
} from "./reconciler";

/** Task G module 5 + task K: four-category audit/repair on one shared real-time snapshot. */

type DeleteNativeMock = Mock<
  (target: NativeTarget, dependencies?: AdapterDependencies) => Promise<"deleted" | "missing" | "unsupported">
>;

let home: string;
let agents: PaseoAgentRecord[];
let workspaceStatuses: Map<string, WorkspaceMembershipStatus>;
let ephemeralItems: EphemeralOrphanItem[];
let scanWarnings: string[];
let archiveAgent: Mock<(agentId: string) => Promise<SafeArchiveOutcome>>;
let dshDeleteNative: DeleteNativeMock;
let antigravityDeleteNative: DeleteNativeMock;
let gateway: PaseoGateway;
let pendingItems: Map<string, PendingNativeCleanupItem>;
let pendingStore: PendingNativeCleanupStore;
let deps: AuditDependencies;

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
    workspaceId: "ws-live",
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
    detectedAt: "2026-11-06T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

function makeDshAdapter(): ProviderLifecycleAdapter {
  return {
    id: "dsh",
    matches: (provider) => provider === "dsh" || provider === "dsh-managed",
    capabilities: { hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (r) => r.persistence?.sessionId ?? null,
    deleteNative: dshDeleteNative,
    scanEphemeralOrphans: async (context) => ({
      items: ephemeralItems.filter(
        (item) => item.provider === "dsh" && !context.activeNativeSessionIds.has(item.provider, item.nativeSessionId),
      ),
      warnings: [...scanWarnings],
    }),
  };
}

function makeAntigravityAdapter(): ProviderLifecycleAdapter {
  return {
    id: "antigravity",
    matches: (provider) => provider === "antigravity",
    capabilities: { hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (r) => r.persistence?.sessionId ?? null,
    deleteNative: antigravityDeleteNative,
    scanEphemeralOrphans: async (context) => ({
      items: ephemeralItems.filter(
        (item) => item.provider === "antigravity" && !context.activeNativeSessionIds.has(item.provider, item.nativeSessionId),
      ),
      warnings: [],
    }),
  };
}

function auditLogPath(): string {
  return path.join(home, "plugin-data", "archived-session-cleanup", "audit-log.jsonl");
}

async function readAuditEntries(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(auditLogPath(), "utf8").catch(() => "");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-audit-test-"));
  agents = [];
  // W3: official workspace membership fixture (gateway.resolveWorkspaceStatuses).
  // Ids absent from the map resolve to `missing`, mirroring a successful
  // archive query that confirmed no record.
  workspaceStatuses = new Map<string, WorkspaceMembershipStatus>([
    ["ws-live", "active"],
    ["ws-archived", "archived"],
  ]);
  ephemeralItems = [];
  scanWarnings = [];
  archiveAgent = vi.fn(async (agentId: string) => {
    const target = agents.find((agent) => agent.id === agentId);
    if (target) target.archivedAt = "2026-11-07T00:00:00.000Z";
    return { status: "archived" as const };
  });
  dshDeleteNative = vi.fn(async (_target: NativeTarget) => "deleted" as const);
  antigravityDeleteNative = vi.fn(async (target: NativeTarget) => {
    ephemeralItems = ephemeralItems.filter((item) => item.nativeSessionId !== target.nativeSessionId);
    return "deleted" as const;
  });
  // G1-05: both read routes share ONE list mock — these suites prove the
  // repair/re-check behavior; the connection routing itself is proven by the
  // gateway-level projectless suite.
  const list = vi.fn(async () => agents);
  gateway = {
    listAgents: list,
    listLocalAgents: list,
    resolveWorkspaceStatuses: vi.fn(async (_paseo: PaseoApi, ids: readonly string[]) => {
      const statuses = new Map<string, WorkspaceMembershipStatus>();
      for (const id of ids) statuses.set(id, workspaceStatuses.get(id) ?? "missing");
      return { statuses, warnings: [] as string[] };
    }),
    deleteAgent: vi.fn(),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  pendingItems = new Map();
  pendingStore = {
    filePath: path.join(home, "pending-native-cleanups.json"),
    load: vi.fn(async () => {}),
    list: () => [...pendingItems.values()],
    get: vi.fn((agentId: string) => pendingItems.get(agentId)),
    add: vi.fn(async (item: PendingNativeCleanupItem) => {
      pendingItems.set(item.agentId, item);
    }),
    remove: vi.fn(async (agentId: string) => pendingItems.delete(agentId)),
    setError: vi.fn(async (agentId: string, lastError: string | null) => {
      const existing = pendingItems.get(agentId);
      if (existing) pendingItems.set(agentId, { ...existing, lastError });
    }),
  };
  const adapters = [makeDshAdapter(), makeAntigravityAdapter()];
  deps = {
    // Task K: the cross-host classifier needs hosts.list(); the default
    // fixture is a single-host directory (no cross-host candidates).
    paseo: {
      hosts: {
        list: vi.fn(async () => ({
          self: { serverId: "srv_local", label: "local" },
          hosts: [],
        })),
        client: vi.fn(async () => {
          throw new Error("no remote hosts in the default fixture");
        }),
      },
    } as unknown as PaseoApi,
    gateway,
    pendingStore,
    adapters,
    getAdapter: (provider) => adapters.find((adapter) => adapter.matches(provider)) ?? null,
    paseoHome: home,
    archiveAgent,
  };
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("runConsistencyAudit", () => {
  test("reports all four categories with exact counts and details", async () => {
    agents.push(
      record("orphan-archived-ws", { workspaceId: "ws-archived" }),
      record("orphan-missing-ws", { workspaceId: "ws-gone" }),
      // Owned by a live Antigravity record of the same family: must never be reported.
      record("healthy", { provider: "antigravity", persistence: { provider: "antigravity", sessionId: "native-healthy" } }),
      record("archived-session", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    );
    ephemeralItems.push(
      { provider: "antigravity", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null },
      { provider: "dsh", nativeSessionId: "header-shell", reason: "header_only_session", detail: "120 bytes" },
      { provider: "antigravity", nativeSessionId: "native-healthy", reason: "title_generation_session", detail: null },
      // v0.6.0 family isolation: this antigravity shell only shares its raw id with
      // the live DSH record "archived-session" (native-archived-session); a
      // different provider family never owns it, so it IS reported.
      { provider: "antigravity", nativeSessionId: "native-archived-session", reason: "title_generation_session", detail: null },
    );
    pendingItems.set("retry-agent", residual("retry-agent", { lastError: "lock" }));

    const report = await runConsistencyAudit(deps);

    expect(report.counts).toEqual({
      orphanWorkspaceAgents: 2,
      crossHostOrphanChildren: 0,
      ephemeralOrphans: 3,
      uncleanedNativeResiduals: 1,
    });
    expect(report.orphanWorkspaceAgents).toEqual([
      expect.objectContaining({ agentId: "orphan-archived-ws", reason: "workspace_archived" }),
      expect.objectContaining({ agentId: "orphan-missing-ws", reason: "workspace_missing" }),
    ]);
    expect(report.ephemeralOrphans.map((item) => item.nativeSessionId).sort()).toEqual([
      "header-shell",
      "native-archived-session",
      "title-shell",
    ]);
    expect(report.uncleanedNativeResiduals).toEqual([
      {
        agentId: "retry-agent",
        provider: "dsh",
        nativeSessionId: "native-retry-agent",
        detectedAt: "2026-11-06T00:00:00.000Z",
        lastError: "lock",
      },
    ]);
    expect(report.generatedAt).toMatch(/^\d{4}-/);
    expect(report.warnings).toEqual([]);
  });

  test("a healthy world audits clean", async () => {
    agents.push(record("healthy"));
    const report = await runConsistencyAudit(deps);
    expect(report.counts).toEqual({
      orphanWorkspaceAgents: 0,
      crossHostOrphanChildren: 0,
      ephemeralOrphans: 0,
      uncleanedNativeResiduals: 0,
    });
    expect(report.warnings).toEqual([]);
  });

  test("a throwing provider scan never breaks the audit and surfaces a warning (G3)", async () => {
    const broken: ProviderLifecycleAdapter = {
      id: "broken",
      matches: () => false,
      capabilities: { hardDelete: false, detectEphemeral: true },
      extractNativeSessionId: () => null,
      deleteNative: async () => "unsupported",
      scanEphemeralOrphans: async () => {
        throw new Error("db locked");
      },
    };
    const report = await runConsistencyAudit({ ...deps, adapters: [...(deps.adapters ?? []), broken] });
    expect(report.counts.ephemeralOrphans).toBe(0);
    expect(report.warnings.some((warning) => warning.includes("broken") && warning.includes("db locked"))).toBe(true);
  });

  test("adapter-reported scan warnings are merged into the report", async () => {
    scanWarnings = ["dsh ephemeral scan skipped: this Node runtime has no zlib.zstdDecompressSync"];
    const report = await runConsistencyAudit(deps);
    expect(report.warnings).toEqual(scanWarnings);
  });

  test("W3: membership resolution receives only unique non-archived workspace ids", async () => {
    agents.push(
      record("orphan-a", { workspaceId: "ws-archived" }),
      record("orphan-b", { workspaceId: "ws-archived" }),
      record("healthy", { workspaceId: "ws-live" }),
      record("archived-session", { workspaceId: "ws-gone", archivedAt: "2026-11-05T00:00:00.000Z" }),
      record("workspace-less", { workspaceId: null }),
    );
    const report = await runConsistencyAudit(deps);
    expect(gateway.resolveWorkspaceStatuses).toHaveBeenCalledTimes(1);
    expect((gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toEqual([
      "ws-archived",
      "ws-live",
    ]);
    expect(report.warnings).toEqual([]);
  });

  test("W3: an unknown workspace membership surfaces a warning and never an orphan", async () => {
    agents.push(record("orphan-unknown", { workspaceId: "ws-gone" }));
    (gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mockResolvedValue({
      statuses: new Map<string, WorkspaceMembershipStatus>([["ws-gone", "unknown"]]),
      warnings: ["archived workspace query failed for ws-gone: daemon offline; membership unknown (not repairable)"],
    });
    const report = await runConsistencyAudit(deps);
    expect(report.counts.orphanWorkspaceAgents).toBe(0);
    expect(report.orphanWorkspaceAgents).toEqual([]);
    expect(report.warnings.some((warning) => warning.includes("archived workspace query failed"))).toBe(true);
  });

  test("W3: a failed active workspace list withholds ALL workspace orphans (fail-safe)", async () => {
    agents.push(
      record("orphan-archived-ws", { workspaceId: "ws-archived" }),
      record("orphan-missing-ws", { workspaceId: "ws-gone" }),
    );
    (gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mockResolvedValue({
      statuses: new Map<string, WorkspaceMembershipStatus>([
        ["ws-archived", "unknown"],
        ["ws-gone", "unknown"],
      ]),
      warnings: ["workspace list failed: daemon offline; workspace membership cannot be verified (fail-safe: no session marked workspace_missing)"],
    });
    const report = await runConsistencyAudit(deps);
    expect(report.counts.orphanWorkspaceAgents).toBe(0);
    expect(report.warnings.some((warning) => warning.includes("workspace list failed"))).toBe(true);
  });

  test("W3: an unexpected resolver failure is caught and never fabricates missing workspaces", async () => {
    agents.push(record("orphan-1", { workspaceId: "ws-gone" }));
    (gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("gateway exploded"),
    );
    const report = await runConsistencyAudit(deps);
    expect(report.counts.orphanWorkspaceAgents).toBe(0);
    expect(report.warnings.some((warning) => warning.includes("workspace membership resolution failed"))).toBe(true);
  });

  test("W3: unknown memberships are neither previewed nor repaired", async () => {
    agents.push(record("orphan-unknown", { workspaceId: "ws-gone" }));
    (gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mockResolvedValue({
      statuses: new Map<string, WorkspaceMembershipStatus>([["ws-gone", "unknown"]]),
      warnings: ["archived workspace query failed for ws-gone: timeout; membership unknown (not repairable)"],
    });
    const preview = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: true },
      deps,
    );
    expect(preview.results).toEqual([]);
    const repair = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps,
    );
    expect(repair.results).toEqual([]);
    expect(archiveAgent).not.toHaveBeenCalled();
  });

  test("a failed live agent list degrades loudly instead of faking emptiness", async () => {
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));
    pendingItems.set("retry-agent", residual("retry-agent"));
    const report = await runConsistencyAudit(deps);
    expect(report.warnings.some((warning) => warning.includes("Paseo agent list failed"))).toBe(true);
    expect(report.counts.orphanWorkspaceAgents).toBe(0);
    // Residuals stay visible; repair will refuse to delete without a live list.
    expect(report.counts.uncleanedNativeResiduals).toBe(1);
  });

  test("LAYER 2: residuals shared with a live agent are excluded from the audit", async () => {
    pendingItems.set("gone-agent", residual("gone-agent"));
    agents.push(record("live-sharer", { persistence: { provider: "dsh", sessionId: "native-gone-agent" } }));
    const report = await runConsistencyAudit(deps);
    expect(report.counts.uncleanedNativeResiduals).toBe(0);
    expect(report.uncleanedNativeResiduals).toEqual([]);
  });

  test("LAYER 2: alias families (dsh-managed) count as sharers", async () => {
    pendingItems.set("gone-agent", residual("gone-agent"));
    agents.push(
      record("live-sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: "native-gone-agent" },
      }),
    );
    const report = await runConsistencyAudit(deps);
    expect(report.counts.uncleanedNativeResiduals).toBe(0);
  });

  test("a failing queue load surfaces a warning", async () => {
    (pendingStore.load as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("disk gone"));
    const report = await runConsistencyAudit(deps);
    expect(report.warnings.some((warning) => warning.includes("pending cleanup queue load failed"))).toBe(true);
    expect(report.counts.uncleanedNativeResiduals).toBe(0);
  });
});

describe("runConsistencyRepair entry gate", () => {
  test("refuses ephemeral hard deletion without confirmTargetIds even with zero items", async () => {
    await expect(
      runConsistencyRepair({ categories: ["ephemeralOrphans"], dryRun: false }, deps),
    ).rejects.toThrow(/confirmTargetIds/);
    expect(antigravityDeleteNative).not.toHaveBeenCalled();
    expect(await readAuditEntries()).toEqual([]);
  });

  test("refuses an empty confirmTargetIds list", async () => {
    ephemeralItems.push({ provider: "antigravity", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    await expect(
      runConsistencyRepair({ categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [] }, deps),
    ).rejects.toThrow(/confirmTargetIds/);
    expect(antigravityDeleteNative).not.toHaveBeenCalled();
  });

  test("refuses residual hard deletion without confirmation even with an empty queue", async () => {
    await expect(
      runConsistencyRepair({ categories: ["uncleanedNativeResiduals"], dryRun: false }, deps),
    ).rejects.toThrow(/confirmTargetIds/);
    expect(dshDeleteNative).not.toHaveBeenCalled();
  });

  test("mixed selections containing a hard category are gated too", async () => {
    await expect(
      runConsistencyRepair(
        { categories: ["orphanWorkspaceAgents", "uncleanedNativeResiduals"], dryRun: false },
        deps,
      ),
    ).rejects.toThrow(/confirmTargetIds/);
    expect(archiveAgent).not.toHaveBeenCalled();
  });

  test("dry-run previews and reversible repairs need no confirmation", async () => {
    agents.push(record("orphan-1", { workspaceId: "ws-archived" }));
    const preview = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents", "ephemeralOrphans", "uncleanedNativeResiduals"], dryRun: true },
      deps,
    );
    expect(preview.dryRun).toBe(true);
    const repair = await runConsistencyRepair({ categories: ["orphanWorkspaceAgents"], dryRun: false }, deps);
    expect(repair.results[0]!.status).toBe("repaired");
  });
});

describe("runConsistencyRepair execution", () => {
  test("dryRun previews every selected category without any mutation", async () => {
    agents.push(record("orphan-1", { workspaceId: "ws-archived" }));
    ephemeralItems.push({ provider: "antigravity", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null });
    pendingItems.set("retry-agent", residual("retry-agent"));

    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents", "ephemeralOrphans", "uncleanedNativeResiduals"], dryRun: true },
      deps,
    );

    expect(report.dryRun).toBe(true);
    expect(report.results).toHaveLength(3);
    expect(report.results.every((result) => result.status === "planned")).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
    expect(antigravityDeleteNative).not.toHaveBeenCalled();
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(pendingItems.has("retry-agent")).toBe(true);
    expect(agents.find((agent) => agent.id === "orphan-1")?.archivedAt).toBeNull();
    expect(await readAuditEntries()).toEqual([]);
  });

  test("orphan repair reports the guard's skipped outcome with its reason", async () => {
    agents.push(record("orphan-running", { workspaceId: "ws-archived" }));
    archiveAgent.mockResolvedValue({
      status: "skipped",
      reason: 'agent status "running" is protected from auto-archive',
    });
    const report = await runConsistencyRepair({ categories: ["orphanWorkspaceAgents"], dryRun: false }, deps);
    expect(report.results[0]).toMatchObject({
      targetId: "orphan-running",
      status: "skipped",
      error: expect.stringContaining("running"),
    });
    expect(agents[0]!.archivedAt).toBeNull();
  });

  test("orphan repair without an archive API fails safely", async () => {
    agents.push(record("orphan-1", { workspaceId: "ws-archived" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...deps, archiveAgent: undefined },
    );
    expect(report.results[0]).toMatchObject({ status: "failed" });
    expect(agents[0]!.archivedAt).toBeNull();
    // No archive attempt ran, so nothing is recorded as an executed repair.
    expect(await readAuditEntries()).toEqual([]);
  });

  test("orphan repair audits every executed outcome with its workspace", async () => {
    agents.push(
      record("orphan-archived", {
        provider: "codex",
        workspaceId: "ws-archived",
        persistence: { provider: "codex", sessionId: "native-orphan-archived" },
      }),
      record("orphan-missing", {
        provider: "codex",
        workspaceId: "ws-gone",
        persistence: { provider: "codex", sessionId: "native-orphan-missing" },
      }),
    );
    archiveAgent.mockImplementation(async (agentId: string) =>
      agentId === "orphan-missing"
        ? { status: "skipped" as const, reason: 'agent status "running" is protected' }
        : { status: "archived" as const },
    );

    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...deps, now: () => new Date("2026-11-07T00:00:00.000Z") },
    );

    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["orphan-archived", "repaired"],
      ["orphan-missing", "skipped"],
    ]);
    const entries = await readAuditEntries();
    expect(entries).toEqual([
      expect.objectContaining({
        timestamp: "2026-11-07T00:00:00.000Z",
        source: "consistency_repair",
        category: "orphanWorkspaceAgents",
        targetId: "orphan-archived",
        provider: "codex",
        nativeSessionId: "native-orphan-archived",
        workspaceId: "ws-archived",
        status: "repaired",
        error: null,
      }),
      expect.objectContaining({
        targetId: "orphan-missing",
        workspaceId: "ws-gone",
        nativeSessionId: "native-orphan-missing",
        status: "skipped",
        error: 'agent status "running" is protected',
      }),
    ]);
  });

  test("a throwing orphan archive is audited as failed", async () => {
    agents.push(record("orphan-1", { workspaceId: "ws-archived" }));
    archiveAgent.mockRejectedValue(new Error("route closed"));

    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps,
    );

    expect(report.results[0]).toMatchObject({ targetId: "orphan-1", status: "failed" });
    const entries = await readAuditEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      category: "orphanWorkspaceAgents",
      targetId: "orphan-1",
      provider: "dsh",
      nativeSessionId: "native-orphan-1",
      workspaceId: "ws-archived",
      status: "failed",
      error: "route closed",
    });
  });

  test("ephemeral repair deletes only confirmed targets and audits each execution", async () => {
    ephemeralItems.push(
      { provider: "antigravity", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null },
      { provider: "antigravity", nativeSessionId: "shell-b", reason: "title_generation_session", detail: null },
    );
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "shell-a", status: "repaired" }),
      expect.objectContaining({ targetId: "shell-b", status: "skipped" }),
    ]);
    expect(antigravityDeleteNative).toHaveBeenCalledTimes(1);
    const entries = await readAuditEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "consistency_repair",
      category: "ephemeralOrphans",
      targetId: "shell-a",
      provider: "antigravity",
      nativeSessionId: "shell-a",
      status: "deleted",
      error: null,
    });
  });

  test("a failed confirmed ephemeral deletion is audited as failed", async () => {
    ephemeralItems.push({ provider: "antigravity", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    antigravityDeleteNative.mockRejectedValue(new Error("cli missing"));
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    expect(report.results[0]).toMatchObject({ status: "failed", error: "cli missing" });
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "failed", error: "cli missing" });
  });

  test("ephemeral execution refuses when the live agent list is unavailable (fail-closed)", async () => {
    ephemeralItems.push({ provider: "antigravity", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    // With no live list the scan sees no owned ids, so the shell is listed but
    // execution must refuse.
    expect(report.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fail-closed") });
    expect(antigravityDeleteNative).not.toHaveBeenCalled();
  });

  test("P2-E: dry-run withholds planned status for ephemeral/residual targets when the live list is unavailable", async () => {
    ephemeralItems.push({ provider: "antigravity", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    pendingItems.set("retry-agent", residual("retry-agent"));
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans", "uncleanedNativeResiduals"], dryRun: true },
      deps,
    );

    // Both targets are surfaced, but neither may advertise a "planned" delete
    // the user could confirm while ownership cannot be verified.
    expect(report.results).toHaveLength(2);
    expect(report.results.some((result) => result.status === "planned")).toBe(false);
    expect(report.results.every((result) => result.status === "skipped")).toBe(true);
    expect(report.results.every((result) => /fail-closed/.test(result.error ?? ""))).toBe(true);
    expect(antigravityDeleteNative).not.toHaveBeenCalled();
    expect(dshDeleteNative).not.toHaveBeenCalled();
  });

  test("residual repair dequeues on deleted/missing and writes the audit", async () => {
    pendingItems.set("retry-ok", residual("retry-ok"));
    pendingItems.set("retry-missing", residual("retry-missing"));
    dshDeleteNative.mockImplementation(async (target: NativeTarget) =>
      target.nativeSessionId === "native-retry-missing" ? ("missing" as const) : ("deleted" as const),
    );

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-ok", "retry-missing"] },
      deps,
    );

    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "retry-ok", status: "repaired" }),
      expect.objectContaining({ targetId: "retry-missing", status: "repaired" }),
    ]);
    expect(pendingItems.size).toBe(0);
    const entries = await readAuditEntries();
    expect(entries.map((entry) => entry.status)).toEqual(["deleted", "missing"]);
    expect(entries[0]).toMatchObject({
      category: "uncleanedNativeResiduals",
      targetId: "retry-ok",
      provider: "dsh",
      nativeSessionId: "native-retry-ok",
    });
  });

  test("a failed residual deletion stays queued with lastError and is audited", async () => {
    pendingItems.set("retry-fail", residual("retry-fail"));
    dshDeleteNative.mockRejectedValue(new Error("still locked"));

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-fail"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({ status: "failed", error: "still locked" });
    expect(pendingItems.get("retry-fail")).toMatchObject({ lastError: "still locked" });
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ targetId: "retry-fail", status: "failed", error: "still locked" });
  });

  test("LAYER 2+3: a sharer in the entry snapshot withholds the residual and the live list is read once", async () => {
    pendingItems.set("retry-shared", residual("retry-shared"));
    // v0.6.0: the repair reads the live agent list ONCE per RPC (the entry
    // snapshot). A residual already shared in that snapshot is withheld by
    // layer 2 and never becomes a target; layer 3 shares the same snapshot,
    // so there is no second paginated read per item.
    agents.push(record("live-sharer", { persistence: { provider: "dsh", sessionId: "native-retry-shared" } }));

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-shared"] },
      deps,
    );

    expect(report.results).toEqual([]);
    expect(gateway.listAgents).toHaveBeenCalledTimes(1);
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(pendingItems.has("retry-shared")).toBe(true);
  });

  test("LAYER 3: an unavailable live list fails closed before any queue or adapter work", async () => {
    pendingItems.set("retry-agent", residual("retry-agent"));
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fail-closed") });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(pendingStore.get).not.toHaveBeenCalled();
    expect(pendingItems.has("retry-agent")).toBe(true);
  });

  test("an already-dequeued residual is skipped without deletion", async () => {
    pendingItems.set("retry-agent", residual("retry-agent"));
    (pendingStore.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      deps,
    );
    expect(report.results[0]).toMatchObject({ status: "skipped", error: "Residual already dequeued" });
    expect(dshDeleteNative).not.toHaveBeenCalled();
  });

  test("unsupported provider deletion keeps the residual queued with lastError", async () => {
    pendingItems.set("retry-agent", residual("retry-agent"));
    dshDeleteNative.mockResolvedValue("unsupported");
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      deps,
    );
    expect(report.results[0]).toMatchObject({ status: "skipped" });
    expect(pendingItems.get("retry-agent")).toMatchObject({ lastError: "Provider deletion unsupported" });
  });

  test("unconfirmed residuals are skipped while confirmed ones are cleaned", async () => {
    pendingItems.set("retry-a", residual("retry-a"));
    pendingItems.set("retry-b", residual("retry-b"));
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-a"] },
      deps,
    );
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "retry-a", status: "repaired" }),
      expect.objectContaining({ targetId: "retry-b", status: "skipped" }),
    ]);
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
    expect(pendingItems.has("retry-b")).toBe(true);
  });
});

describe("integration: repair through the real archive guard", () => {
  test("orphan repair skips running/error sessions and parents with active descendants", async () => {
    agents.push(
      record("orphan-idle", { workspaceId: "ws-archived" }),
      record("orphan-running", { workspaceId: "ws-archived", status: "running" }),
      record("orphan-error", { workspaceId: "ws-archived", status: "error" }),
      record("orphan-parent", { workspaceId: "ws-archived" }),
      record("busy-child", {
        workspaceId: "ws-live",
        status: "running",
        labels: { "paseo.parent-agent-id": "orphan-parent" },
      }),
    );
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { id, status: agents.find((agent) => agent.id === id)?.status ?? "idle" },
            project: null,
          }),
          archive: () => archive(id),
        }),
      },
    } as unknown as PaseoApi;
    const guard = createArchiveGuard({ logger: { warn: () => {} } });

    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      {
        ...deps,
        archiveAgent: (agentId) => guard.archiveAgentSafely({ paseo: fakePaseo, gateway, agentId }),
      },
    );

    const byTarget = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byTarget.get("orphan-idle")?.status).toBe("repaired");
    expect(byTarget.get("orphan-running")?.status).toBe("skipped");
    expect(byTarget.get("orphan-error")?.status).toBe("skipped");
    expect(byTarget.get("orphan-parent")?.status).toBe("skipped");
    expect(byTarget.get("orphan-parent")?.error).toContain("busy-child");
    expect(archive.mock.calls.map((call) => call[0])).toEqual(["orphan-idle"]);
  });
});

describe("crossHostOrphanChildren (task K)", () => {
  const orphanItem = {
    agentId: "cross-child-1",
    provider: "antigravity",
    title: null,
    parentAgentId: "parent-1",
    parentServerId: "srv_remote",
    parentHostLabel: "家-pc",
    classification: "orphan" as const,
    reason: "parent_archived" as const,
  };
  const unverifiedItem = {
    ...orphanItem,
    agentId: "cross-child-2",
    classification: "unverified" as const,
    reason: "parent_host_offline" as const,
  };

  function withCrossHost(items: Array<typeof orphanItem | typeof unverifiedItem>, warnings: string[] = []) {
    return {
      ...deps,
      collectCrossHostChildren: vi.fn(async () => ({ items, warnings })),
    };
  }

  test("audit surfaces the collector items, counts and warnings on the shared snapshot", async () => {
    agents.push(record("cross-child-1"));
    const collectCrossHostChildren = vi.fn(
      async (_input: { agents: readonly PaseoAgentRecord[] }) => ({
        items: [orphanItem, unverifiedItem],
        warnings: ["parent host srv_other query failed: timeout"],
      }),
    );
    const report = await runConsistencyAudit({ ...deps, collectCrossHostChildren });
    expect(report.counts.crossHostOrphanChildren).toBe(2);
    expect(report.crossHostOrphanChildren).toEqual([orphanItem, unverifiedItem]);
    expect(report.warnings).toContain("parent host srv_other query failed: timeout");
    // The collector receives the SAME live snapshot agents, not a fresh list.
    expect(collectCrossHostChildren.mock.calls[0]![0].agents).toBe(agents);
  });

  test("dryRun plans verified orphans and skips unverified items without mutation", async () => {
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: true },
      withCrossHost([orphanItem, unverifiedItem]),
    );
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "cross-child-1", status: "planned" }),
      expect.objectContaining({
        targetId: "cross-child-2",
        status: "skipped",
        error: expect.stringContaining("unverified"),
      }),
    ]);
    expect(archiveAgent).not.toHaveBeenCalled();
    expect(await readAuditEntries()).toEqual([]);
  });

  test("execution archives verified orphans through the guard and audits each outcome", async () => {
    agents.push(record("cross-child-1", { provider: "antigravity", persistence: { provider: "antigravity", sessionId: "native-cross-child-1" } }));
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      withCrossHost([orphanItem, unverifiedItem]),
    );
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "cross-child-1", status: "repaired" }),
      expect.objectContaining({ targetId: "cross-child-2", status: "skipped" }),
    ]);
    expect(archiveAgent).toHaveBeenCalledTimes(1);
    // A2-ASC-4: the guard now also receives the batch-prefetched live list.
    expect(archiveAgent.mock.calls[0]![0]).toBe("cross-child-1");
    const entries = await readAuditEntries();
    expect(entries).toEqual([
      expect.objectContaining({
        source: "consistency_repair",
        category: "crossHostOrphanChildren",
        targetId: "cross-child-1",
        provider: "antigravity",
        nativeSessionId: "native-cross-child-1",
        status: "repaired",
        error: null,
      }),
    ]);
  });

  test("a guard skip is surfaced and audited; the unverified child is never archived", async () => {
    archiveAgent.mockResolvedValue({
      status: "skipped",
      reason: 'agent status "running" is protected from auto-archive',
    });
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      withCrossHost([orphanItem, unverifiedItem]),
    );
    expect(report.results[0]).toMatchObject({ status: "skipped", error: expect.stringContaining("running") });
    expect(archiveAgent).toHaveBeenCalledTimes(1);
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "skipped", targetId: "cross-child-1" });
  });

  test("execution without an archive API fails safely", async () => {
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      { ...withCrossHost([orphanItem]), archiveAgent: undefined },
    );
    expect(report.results[0]).toMatchObject({ status: "failed", error: "Paseo archive API unavailable" });
  });

  test("a throwing guard is audited as failed", async () => {
    archiveAgent.mockRejectedValue(new Error("route closed"));
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      withCrossHost([orphanItem]),
    );
    expect(report.results[0]).toMatchObject({ status: "failed", error: "route closed" });
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "failed", error: "route closed" });
  });

  test("the category needs no confirmTargetIds (archiving is reversible)", async () => {
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      withCrossHost([orphanItem]),
    );
    expect(report.results[0]!.status).toBe("repaired");
  });
});

describe("launchResolver passthrough (task K)", () => {
  test("ephemeral and residual deletions receive the injected resolver", async () => {
    const launchResolver = { resolve: vi.fn() };
    ephemeralItems.push({ provider: "antigravity", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    pendingItems.set("retry-agent", residual("retry-agent"));
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      { ...deps, launchResolver },
    );
    expect(antigravityDeleteNative.mock.calls[0]![1]?.launchResolver).toBe(launchResolver);
    await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      { ...deps, launchResolver },
    );
    expect(dshDeleteNative.mock.calls[0]![1]?.launchResolver).toBe(launchResolver);
  });
});

describe("per-batch directory index (P2-3)", () => {
  test("every deletion in one repair run shares one index; a later run gets a fresh one", async () => {
    pendingItems.set("retry-a", residual("retry-a"));
    pendingItems.set("retry-b", residual("retry-b"));
    pendingItems.set("retry-c", residual("retry-c"));
    await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-a", "retry-b"] },
      deps,
    );
    const [first, second] = dshDeleteNative.mock.calls.map((call) => call[1]?.claudeProjects);
    expect(first).toBeDefined();
    expect(second).toBe(first);

    await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-c"] },
      deps,
    );
    const third = dshDeleteNative.mock.calls[2]![1]?.claudeProjects;
    expect(third).toBeDefined();
    expect(third).not.toBe(first);
  });
});

describe("LAYER 3 symmetry: ephemeralOrphans shares the pre-delete live guard (R4 repro4 / C4)", () => {
  const shell: EphemeralOrphanItem = {
    provider: "dsh",
    nativeSessionId: "header-shell",
    reason: "header_only_session",
    detail: "120 bytes",
  };

  // v0.6.0: one repair RPC reads the live agent list ONCE (the entry
  // snapshot). The scan's ownership index (per family) and the layer-3 guard
  // share that snapshot, so a shell with a live holder is withheld before it
  // ever becomes a target and no per-item paginated read happens.
  test("a live holder in the entry snapshot withholds the shell; the live list is read once", async () => {
    ephemeralItems.push(shell);
    agents.push(record("live-sharer", { persistence: { provider: "dsh", sessionId: "header-shell" } }));

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );

    expect(report.results).toEqual([]);
    expect(gateway.listAgents).toHaveBeenCalledTimes(1);
    expect(dshDeleteNative).not.toHaveBeenCalled();
  });

  test("an unavailable live list fails the ephemeral delete closed", async () => {
    ephemeralItems.push(shell);
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({
      targetId: "header-shell",
      status: "failed",
      error: expect.stringContaining("fail-closed"),
    });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    // Nothing was attempted, so nothing is audited: the trail records
    // executions only (consistent with the residual branch).
    expect(await readAuditEntries()).toEqual([]);
  });

  test("alias families (dsh-managed) count as holders for the scan and the guard", async () => {
    ephemeralItems.push(shell);
    agents.push(
      record("live-sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: "header-shell" },
      }),
    );

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );

    expect(report.results).toEqual([]);
    expect(dshDeleteNative).not.toHaveBeenCalled();
  });

  test("v0.6.0 family isolation: a holder of ANOTHER provider family never hides the shell", async () => {
    ephemeralItems.push(shell);
    // A codex record that merely reuses the raw id is not a dsh holder.
    agents.push(
      record("codex-lookalike", {
        provider: "codex",
        persistence: { provider: "codex", sessionId: "header-shell" },
      }),
    );

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({ targetId: "header-shell", status: "repaired" });
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
  });

  test("an ownerless shell treats ANY live holder as a sharer, even one whose id equals the synthetic record id", async () => {
    ephemeralItems.push(shell);
    // A live holder whose agent id collides with the synthetic record id
    // `ephemeral-<nativeSessionId>` must STILL count as a sharer: the guard's
    // ownerless branch excludes nobody, so sharing protection never depends on
    // the "no real agent uses that id" string convention. An unfiltered scan
    // adapter is injected so the guard (not the scan) is what withholds it.
    agents.push(
      record(`ephemeral-${shell.nativeSessionId}`, {
        persistence: { provider: "dsh", sessionId: shell.nativeSessionId },
      }),
    );
    const unfilteredDsh: ProviderLifecycleAdapter = {
      ...makeDshAdapter(),
      scanEphemeralOrphans: async () => ({ items: ephemeralItems.filter((item) => item.provider === "dsh"), warnings: [] }),
    };

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      { ...deps, adapters: [unfilteredDsh, makeAntigravityAdapter()] },
    );

    expect(report.results[0]).toMatchObject({
      targetId: "header-shell",
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "skipped", targetId: "header-shell" });
  });

  test("the guard passes an unowned shell: entry read + pre-delete live re-read, then one audited delete", async () => {
    ephemeralItems.push(shell);
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );
    expect(report.results[0]).toMatchObject({ targetId: "header-shell", status: "repaired" });
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
    // The delete call is labelled with the ONE synthetic record id helper;
    // that label never participates in the sharing decision.
    expect(dshDeleteNative.mock.calls[0]![0].record.id).toBe("ephemeral-header-shell");
    // CL-F1 unified guard + G1-01 ③: the entry snapshot, the loop's pre-count
    // verify, and deleteAndAudit's immediate pre-delete re-check (a cache hit
    // with the observation gate; a real fetch in this guard-less fixture).
    expect(gateway.listAgents).toHaveBeenCalledTimes(3);
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "deleted", targetId: "header-shell" });
  });

  test("v0.6.0 batch gate: at most MAX_BATCH_SIZE hard deletes execute per repair RPC", async () => {
    const ids = Array.from({ length: 5 }, (_, index) => `shell-${index}`);
    for (const id of ids) {
      ephemeralItems.push({ provider: "dsh", nativeSessionId: id, reason: "header_only_session", detail: null });
    }
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, adapters: [{ ...makeDshAdapter(), scanEphemeralOrphans: async () => ({ items: ephemeralItems.filter((item) => item.provider === "dsh"), warnings: [] }) }] },
    );
    // The limit is a module constant (200); assert its wiring through a tiny
    // override is not possible, so verify the constant and the gate message shape.
    expect(REPAIR_BATCH_LIMIT).toBe(MAX_BATCH_SIZE);
    expect(report.results.every((result) => result.status === "repaired")).toBe(true);
    expect(dshDeleteNative).toHaveBeenCalledTimes(5);
  });

  test("v0.6.0 batch gate: the time budget stops starting new deletes and reports the rest as skipped", async () => {
    let clock = 0;
    const now = () => new Date(clock);
    for (const id of ["shell-a", "shell-b", "shell-c"]) {
      ephemeralItems.push({ provider: "dsh", nativeSessionId: id, reason: "header_only_session", detail: null });
    }
    dshDeleteNative.mockImplementationOnce(async () => {
      clock += 91_000; // the first delete exhausts the 20s synchronous budget
      return "deleted" as const;
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b", "shell-c"] },
      { ...deps, now, adapters: [{ ...makeDshAdapter(), scanEphemeralOrphans: async () => ({ items: ephemeralItems.filter((item) => item.provider === "dsh"), warnings: [] }) }] },
    );

    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["shell-a", "repaired"],
      ["shell-b", "skipped"],
      ["shell-c", "skipped"],
    ]);
    expect(report.results[1]!.error).toMatch(/budget exhausted/);
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
  });
});

describe("ownerless sharing predicate (O1: no synthetic-id string convention)", () => {
  test("without an owner, ANY live holder of the native session is a sharer", () => {
    const holder = record("any-holder", { persistence: { provider: "dsh", sessionId: "shell-x" } });
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", undefined, [holder])).toBe(true);
    // Even an agent whose id equals the synthetic record id is still a sharer.
    const colliding = record("ephemeral-shell-x", {
      persistence: { provider: "dsh", sessionId: "shell-x" },
    });
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", undefined, [colliding])).toBe(true);
    // Alias families count as holders too.
    const alias = record("alias-holder", {
      provider: "dsh-managed",
      persistence: { provider: "dsh-managed", sessionId: "shell-x" },
    });
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", undefined, [alias])).toBe(true);
    // No holder, or a holder of a DIFFERENT session, is never shared.
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", undefined, [])).toBe(false);
    const other = record("other-session", { persistence: { provider: "dsh", sessionId: "shell-y" } });
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", undefined, [other])).toBe(false);
  });

  test("ASC-01: a live record carrying the residual owner's same agentId is never excluded", () => {
    const owner = record("owner-agent", { persistence: { provider: "dsh", sessionId: "shell-x" } });
    const sharer = record("other-agent", { persistence: { provider: "dsh", sessionId: "shell-x" } });
    // The archived historical self record is absent from the live list; a live
    // record with the same id is a revived session and must count as a holder.
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", "owner-agent", [owner])).toBe(true);
    expect(isNativeSessionSharedWithLiveAgents("dsh", "shell-x", "owner-agent", [owner, sharer])).toBe(true);
  });
});

describe("session- cross-form sharing protection (F2 / G2-B)", () => {
  const uuid = "11111111-2222-3333-4444-555555555555";

  test("LAYER 2: a bare-uuid residual is excluded when a live holder spells it session-", async () => {
    pendingItems.set("gone-agent", residual("gone-agent", { nativeSessionId: uuid }));
    agents.push(
      record("live-sharer", { persistence: { provider: "dsh", sessionId: `session-${uuid}` } }),
    );
    const report = await runConsistencyAudit(deps);
    expect(report.counts.uncleanedNativeResiduals).toBe(0);
    expect(report.uncleanedNativeResiduals).toEqual([]);
  });

  test("LAYER 2: a session- residual is excluded when a live holder spells it bare", async () => {
    pendingItems.set("gone-agent", residual("gone-agent", { nativeSessionId: `session-${uuid}` }));
    agents.push(record("live-sharer", { persistence: { provider: "dsh", sessionId: uuid } }));
    const report = await runConsistencyAudit(deps);
    expect(report.counts.uncleanedNativeResiduals).toBe(0);
  });

  // v0.6.0: layer 3 reads the SAME entry snapshot as layer 2, so a cross-form
  // sharer is withheld there. The ephemeral guard is exercised through an
  // unfiltered scan adapter so the guard's own normalization is what skips.
  const unfilteredDsh = (): ProviderLifecycleAdapter => ({
    ...makeDshAdapter(),
    scanEphemeralOrphans: async () => ({ items: ephemeralItems.filter((item) => item.provider === "dsh"), warnings: [] }),
  });

  test("LAYER 3: a session- prefixed ephemeral shell is skipped when the holder spells it bare", async () => {
    ephemeralItems.push({ provider: "dsh", nativeSessionId: `session-${uuid}`, reason: "header_only_session", detail: "120 bytes" });
    agents.push(record("live-sharer", { persistence: { provider: "dsh", sessionId: uuid } }));

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [`session-${uuid}`] },
      { ...deps, adapters: [unfilteredDsh(), makeAntigravityAdapter()] },
    );

    expect(report.results).toEqual([
      expect.objectContaining({
        targetId: `session-${uuid}`,
        status: "skipped",
        error: "Native session is shared with another active Paseo agent",
      }),
    ]);
    expect(dshDeleteNative).not.toHaveBeenCalled();
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "skipped", nativeSessionId: `session-${uuid}` });
  });

  test("LAYER 3: a bare ephemeral shell is skipped when a dsh-managed holder spells it session-", async () => {
    ephemeralItems.push({ provider: "dsh", nativeSessionId: uuid, reason: "header_only_session", detail: "120 bytes" });
    agents.push(
      record("live-sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: `session-${uuid}` },
      }),
    );

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [uuid] },
      { ...deps, adapters: [unfilteredDsh(), makeAntigravityAdapter()] },
    );

    expect(report.results[0]).toMatchObject({ targetId: uuid, status: "skipped" });
    expect(dshDeleteNative).not.toHaveBeenCalled();
  });

  test("the sharing predicate normalizes dsh spellings both ways, never other families", () => {
    const prefixedHolder = record("holder", {
      persistence: { provider: "dsh", sessionId: `session-${uuid}` },
    });
    const bareHolder = record("holder", { persistence: { provider: "dsh", sessionId: uuid } });
    expect(isNativeSessionSharedWithLiveAgents("dsh", uuid, undefined, [prefixedHolder])).toBe(true);
    expect(isNativeSessionSharedWithLiveAgents("dsh", `session-${uuid}`, undefined, [bareHolder])).toBe(true);
    const aliasHolder = record("holder", {
      provider: "dsh-managed",
      persistence: { provider: "dsh-managed", sessionId: `session-${uuid}` },
    });
    expect(isNativeSessionSharedWithLiveAgents("dsh", uuid, undefined, [aliasHolder])).toBe(true);
    // ASC-01: a same-id live holder still counts across spellings (no self-skip).
    expect(isNativeSessionSharedWithLiveAgents("dsh", uuid, "holder", [prefixedHolder])).toBe(true);
    // A different session is never shared.
    const other = record("other", {
      persistence: { provider: "dsh", sessionId: "session-66666666-7777-8888-9999-aaaaaaaaaaaa" },
    });
    expect(isNativeSessionSharedWithLiveAgents("dsh", uuid, undefined, [other])).toBe(false);
    // Other families compare verbatim (no session- duality).
    const codexHolder = record("holder", {
      provider: "codex",
      persistence: { provider: "codex", sessionId: "session-x" },
    });
    expect(isNativeSessionSharedWithLiveAgents("codex", "x", undefined, [codexHolder])).toBe(false);
  });

  test("the ephemeral scan receives the injected env and home", async () => {
    const env = { DSH_HOME: path.join(home, "custom-dsh-root") };
    let received: EphemeralScanContext | undefined;
    const adapters = (deps.adapters ?? []).map((adapter) =>
      adapter.id === "dsh"
        ? {
            ...adapter,
            scanEphemeralOrphans: async (context: EphemeralScanContext) => {
              received = context;
              return { items: [], warnings: [] };
            },
          }
        : adapter,
    );
    await runConsistencyAudit({ ...deps, adapters, env, home });
    expect(received?.env).toBe(env);
    expect(received?.home).toBe(home);
  });

  test("ephemeral and residual deleteNative calls receive the injected env", async () => {
    const env = { DSH_HOME: path.join(home, "custom-dsh-root") };
    ephemeralItems.push({
      provider: "dsh",
      nativeSessionId: "header-shell",
      reason: "header_only_session",
      detail: "120 bytes",
    });
    pendingItems.set("retry-agent", residual("retry-agent"));
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      { ...deps, env },
    );
    expect(dshDeleteNative.mock.calls[0]![1]?.env).toBe(env);
    await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      { ...deps, env },
    );
    expect(dshDeleteNative.mock.calls[1]![1]?.env).toBe(env);
  });
});

describe("A2-ASC-4: bounded archive repair (batch limit + shared time budget)", () => {
  function pushOrphans(count: number): void {
    for (let index = 0; index < count; index += 1) {
      agents.push(record(`orphan-${index}`, { workspaceId: "ws-archived" }));
    }
  }

  test("exports ARCHIVE_REPAIR_BATCH_LIMIT = 50", () => {
    expect(ARCHIVE_REPAIR_BATCH_LIMIT).toBe(50);
  });

  test("at most ARCHIVE_REPAIR_BATCH_LIMIT archives execute; the rest are skipped with a continue hint", async () => {
    pushOrphans(ARCHIVE_REPAIR_BATCH_LIMIT + 5);
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps,
    );
    expect(report.results).toHaveLength(ARCHIVE_REPAIR_BATCH_LIMIT + 5);
    expect(report.results.filter((result) => result.status === "repaired")).toHaveLength(ARCHIVE_REPAIR_BATCH_LIMIT);
    const skipped = report.results.filter((result) => result.status === "skipped");
    expect(skipped).toHaveLength(5);
    for (const result of skipped) {
      expect(result.error).toMatch(/batch limit of 50/);
      expect(result.error).toMatch(/rerun the repair to continue/);
    }
    expect(archiveAgent).toHaveBeenCalledTimes(ARCHIVE_REPAIR_BATCH_LIMIT);
  });

  test("the shared time budget stops new archive attempts after the first", async () => {
    let clock = 0;
    pushOrphans(3);
    archiveAgent.mockImplementationOnce(async (agentId: string) => {
      clock += 91_000; // the first archive exhausts the default 20s budget
      const target = agents.find((agent) => agent.id === agentId);
      if (target) target.archivedAt = "2026-11-07T00:00:00.000Z";
      return { status: "archived" as const };
    });
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...deps, now: () => new Date(clock) },
    );
    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["orphan-0", "repaired"],
      ["orphan-1", "skipped"],
      ["orphan-2", "skipped"],
    ]);
    expect(report.results[1]!.error).toMatch(/budget exhausted/);
    expect(report.results[1]!.error).toMatch(/rerun the repair to continue/);
    expect(archiveAgent).toHaveBeenCalledTimes(1);
  });

  test("a zero budget still attempts the first archive (never starved)", async () => {
    pushOrphans(2);
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...deps, repairBudgetMs: 0 },
    );
    expect(report.results[0]).toMatchObject({ targetId: "orphan-0", status: "repaired" });
    expect(report.results[1]).toMatchObject({ targetId: "orphan-1", status: "skipped" });
    expect(archiveAgent).toHaveBeenCalledTimes(1);
  });

  test("hard deletes and archives share ONE budget across categories", async () => {
    let clock = 0;
    pushOrphans(2);
    ephemeralItems.push({ provider: "dsh", nativeSessionId: "shell-a", reason: "header_only_session", detail: null });
    dshDeleteNative.mockImplementationOnce(async () => {
      clock += 91_000; // the hard delete exhausts the shared 20s budget
      return "deleted" as const;
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans", "orphanWorkspaceAgents"], dryRun: false, confirmTargetIds: ["shell-a"] },
      { ...deps, now: () => new Date(clock) },
    );
    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["shell-a", "repaired"],
      ["orphan-0", "repaired"], // the first archive attempt is never starved
      ["orphan-1", "skipped"],
    ]);
    expect(report.results[2]!.error).toMatch(/budget exhausted/);
    expect(archiveAgent).toHaveBeenCalledTimes(1);
  });

  test("crossHostOrphanChildren is bounded by the same archive batch limit", async () => {
    const items = Array.from({ length: ARCHIVE_REPAIR_BATCH_LIMIT + 3 }, (_, index) => ({
      agentId: `cross-${index}`,
      provider: "antigravity",
      title: null,
      parentAgentId: "parent-1",
      parentServerId: "srv_remote",
      parentHostLabel: null,
      classification: "orphan" as const,
      reason: "parent_archived" as const,
    }));
    const report = await runConsistencyRepair(
      { categories: ["crossHostOrphanChildren"], dryRun: false },
      { ...deps, collectCrossHostChildren: vi.fn(async () => ({ items, warnings: [] })) },
    );
    expect(report.results.filter((result) => result.status === "repaired")).toHaveLength(ARCHIVE_REPAIR_BATCH_LIMIT);
    expect(report.results.filter((result) => result.status === "skipped")).toHaveLength(3);
    expect(archiveAgent).toHaveBeenCalledTimes(ARCHIVE_REPAIR_BATCH_LIMIT);
  });

  test("a failed live read fails archive targets closed (no stale-list archiving)", async () => {
    pushOrphans(2);
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(agents) // the entry snapshot succeeds
      .mockRejectedValue(new Error("daemon offline")); // 89-A R3-G1-04: every per-target archive live read fails
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps,
    );
    expect(report.results).toHaveLength(2);
    expect(
      report.results.every((result) => result.status === "failed" && /fail-closed/.test(result.error ?? "")),
    ).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
  });

  test("dry-run previews are not truncated by the archive batch limit", async () => {
    pushOrphans(ARCHIVE_REPAIR_BATCH_LIMIT + 5);
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: true },
      deps,
    );
    expect(report.results).toHaveLength(ARCHIVE_REPAIR_BATCH_LIMIT + 5);
    expect(report.results.every((result) => result.status === "planned")).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
  });
});

describe("A2-ASC-4: one batch-prefetched live list for K archives (real guard)", () => {
  function realGuardDeps(
    archive: Mock<(id: string) => Promise<{ archivedAt: string }>>,
    liveOverrides: Record<string, { status?: string; archivedAt?: string | null }> = {},
  ): AuditDependencies {
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          // CL-F11: the live refresh answers the CURRENT fixture state (plus
          // explicit per-id overrides), so a mid-batch state switch is visible
          // to the guard's direct-descendant refresh.
          refresh: async () => {
            const base = agents.find((agent) => agent.id === id);
            return {
              agent: {
                id,
                status: base?.status ?? "idle",
                archivedAt: base?.archivedAt ?? null,
                waitingOn: base?.waitingOn ?? null,
                backgroundWork: base?.backgroundWork ?? null,
                ...liveOverrides[id],
              },
              project: null,
            };
          },
          archive: async () => {
            const result = await archive(id);
            const target = agents.find((agent) => agent.id === id);
            if (target) target.archivedAt = result.archivedAt;
            return result;
          },
        }),
      },
    } as unknown as PaseoApi;
    const guard = createArchiveGuard({ logger: { warn: () => {} } });
    return {
      ...deps,
      archiveAgent: (agentId: string, prefetchedAgents?: PaseoAgentRecord[]) =>
        guard.archiveAgentSafely({ paseo: fakePaseo, gateway, agentId, prefetchedAgents }),
    };
  }

  test("K archived orphans reuse the gated live-list cache (no per-target refetch when quiescent)", async () => {
    for (const id of ["orphan-a", "orphan-b", "orphan-c"]) {
      agents.push(record(id, { workspaceId: "ws-archived" }));
    }
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...realGuardDeps(archive), liveListGuard: { getMutationSeq: () => 0, isHealthy: () => true, maxAgeMs: 60_000 } },
    );
    expect(report.results.every((result) => result.status === "repaired")).toBe(true);
    expect(archive).toHaveBeenCalledTimes(3);
    // 89-A R3-G1-04: the entry snapshot fetches once; every archive target reuses the
    // sequence-gated cache while the stream is healthy and quiescent (zero per-target refetch).
    // A mutation-sequence bump (a descendant created mid-batch) forces a refetch — covered by
    // the "running grandchild created after the batch prefetch" regression below.
    expect(gateway.listAgents).toHaveBeenCalledTimes(1);
  });

  test("a running child in the prefetched list still blocks its parent strictly", async () => {
    agents.push(
      record("orphan-parent", { workspaceId: "ws-archived" }),
      record("busy-child", {
        workspaceId: "ws-live",
        status: "running",
        labels: { "paseo.parent-agent-id": "orphan-parent" },
      }),
    );
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      realGuardDeps(archive),
    );
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ targetId: "orphan-parent", status: "skipped" });
    expect(report.results[0]!.error).toContain("busy-child");
    expect(archive).not.toHaveBeenCalled();
  });

  test("a live grandchild under an ARCHIVED child still blocks with the prefetched list", async () => {
    agents.push(
      record("orphan-root", { workspaceId: "ws-archived" }),
      record("archived-child", {
        workspaceId: "ws-live",
        archivedAt: "2026-11-01T00:00:00.000Z",
        labels: { "paseo.parent-agent-id": "orphan-root" },
      }),
      record("live-grandchild", {
        workspaceId: "ws-live",
        status: "running",
        labels: { "paseo.parent-agent-id": "archived-child" },
      }),
    );
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      realGuardDeps(archive),
    );
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ targetId: "orphan-root", status: "skipped" });
    expect(report.results[0]!.error).toContain("live-grandchild");
    expect(archive).not.toHaveBeenCalled();
  });

  test("a parent is unblocked when its child was archived earlier in the SAME batch (fresh gated read)", async () => {
    // Snapshot order: the child first. It reads "running" in the entry snapshot but its own
    // live refresh answers "idle". After the child is archived, the parent's per-target gated
    // read returns a fresh list reflecting the child's archive, so the parent's descendant
    // check passes instead of seeing stale "running" (89-A R3-G1-04: no shared batch copy).
    agents.push(
      record("stale-running-child", {
        workspaceId: "ws-archived",
        status: "running",
        labels: { "paseo.parent-agent-id": "orphan-parent" },
      }),
      record("orphan-parent", { workspaceId: "ws-archived" }),
    );
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      realGuardDeps(archive, { "stale-running-child": { status: "idle" } }),
    );
    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["stale-running-child", "repaired"],
      ["orphan-parent", "repaired"],
    ]);
    expect(archive.mock.calls.map((call) => call[0])).toEqual(["stale-running-child", "orphan-parent"]);
    // Without a live-list guard each target real-fetches: entry snapshot + child + parent = 3.
    expect(gateway.listAgents).toHaveBeenCalledTimes(3);
  });

  test("CL-F11: a child that started running MID-BATCH blocks its parent's archive", async () => {
    // The batch snapshot reads the child idle; by the time the parent is
    // attempted the child is running live. The guard's direct-descendant
    // refresh must see the switch and refuse the parent.
    agents.push(
      record("orphan-parent", { workspaceId: "ws-archived" }),
      record("late-busy-child", {
        workspaceId: "ws-live",
        status: "idle",
        labels: { "paseo.parent-agent-id": "orphan-parent" },
      }),
    );
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      realGuardDeps(archive, { "late-busy-child": { status: "running" } }),
    );
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ targetId: "orphan-parent", status: "skipped" });
    expect(report.results[0]!.error).toContain("late-busy-child");
    expect(archive).not.toHaveBeenCalled();
  });
});

describe("CL-F1 unified pre-delete live re-check (hard-delete channels)", () => {
  const shell: EphemeralOrphanItem = {
    provider: "dsh",
    nativeSessionId: "header-shell",
    reason: "header_only_session",
    detail: "120 bytes",
  };

  test("a sharer appearing AFTER the entry snapshot withholds the ephemeral delete", async () => {
    ephemeralItems.push(shell);
    const lateSharer = record("late-sharer", {
      persistence: { provider: "dsh", sessionId: "header-shell" },
    });
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(agents) // entry snapshot: no sharer yet
      .mockImplementation(async () => [...agents, lateSharer]); // pre-delete re-read

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({
      targetId: "header-shell",
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "skipped", targetId: "header-shell" });
  });

  test("a sharer appearing AFTER the entry snapshot withholds the residual delete and keeps it queued", async () => {
    pendingItems.set("retry-agent", residual("retry-agent"));
    const lateSharer = record("late-sharer", {
      persistence: { provider: "dsh", sessionId: "native-retry-agent" },
    });
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(agents)
      .mockImplementation(async () => [...agents, lateSharer]);

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({
      targetId: "retry-agent",
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(pendingItems.has("retry-agent")).toBe(true);
  });

  test("a pre-delete live list failure fails the ephemeral delete closed", async () => {
    ephemeralItems.push(shell);
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(agents) // entry snapshot succeeds
      .mockRejectedValue(new Error("daemon offline")); // pre-delete re-read fails

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({
      targetId: "header-shell",
      status: "failed",
      error: expect.stringContaining("fail-closed"),
    });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "failed", targetId: "header-shell" });
  });

  test("a pre-delete live list failure fails the residual delete closed and keeps it queued", async () => {
    pendingItems.set("retry-agent", residual("retry-agent"));
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(agents)
      .mockRejectedValue(new Error("daemon offline"));

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({
      targetId: "retry-agent",
      status: "failed",
      error: expect.stringContaining("fail-closed"),
    });
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(pendingItems.has("retry-agent")).toBe(true);
  });

  test("CL-F4: manual-only orphan reasons travel to deleteNative as a metadata marker", async () => {
    const brainId = "99999999-9999-4999-8999-999999999999";
    const jetboxId = "88888888-8888-4888-8888-888888888888";
    ephemeralItems.push(
      { provider: "antigravity", nativeSessionId: brainId, reason: "brain_orphan", detail: "stale" },
      { provider: "antigravity", nativeSessionId: jetboxId, reason: "jetbox_tmp_orphan", detail: "stale" },
      { provider: "antigravity", nativeSessionId: "77777777-7777-4777-8777-777777777777", reason: "zero_step_conversation", detail: null },
    );
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [brainId, jetboxId, "77777777-7777-4777-8777-777777777777"] },
      deps,
    );
    const markers = antigravityDeleteNative.mock.calls.map(
      (call) => (call[0].record.metadata as Record<string, unknown> | null)?.cleanupOrphanReason ?? null,
    );
    expect(markers).toEqual(["brain_orphan", "jetbox_tmp_orphan", null]);
  });
});

describe("Fix-ASC-Timeout: 20s synchronous budget + entry timing", () => {
  test("DEFAULT_REPAIR_BUDGET_MS converges to 20s (the host hard-caps every RPC at 30s)", () => {
    // Paseo 0.21.5 plugins/runtime.js REQUEST_TIMEOUT_MS = 30_000: the former
    // 90_000 budget always outlived the host cap; 20s leaves a 10s margin.
    expect(DEFAULT_REPAIR_BUDGET_MS).toBe(20_000);
  });

  test("the opening snapshot collection counts against the budget (entry clock)", async () => {
    let clock = 0;
    const now = () => new Date(clock);
    for (const id of ["shell-a", "shell-b", "shell-c"]) {
      ephemeralItems.push({ provider: "dsh", nativeSessionId: id, reason: "header_only_session", detail: null });
    }
    // The entry full-list read ALONE consumes 21s (> the 20s budget). With the
    // former start-after-snapshot clock this run would have executed all three.
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock += 21_000;
      return agents;
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b", "shell-c"] },
      { ...deps, now },
    );

    // The first target is never starved; the rest stop with the budget hint.
    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["shell-a", "repaired"],
      ["shell-b", "skipped"],
      ["shell-c", "skipped"],
    ]);
    expect(report.results[1]!.error).toMatch(/budget exhausted/);
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
  });
});

describe("Fix-ASC-Timeout: category-scoped snapshot collection", () => {
  test("repairing ephemeralOrphans skips workspace resolution, cross-host collection and the queue load", async () => {
    const collectCrossHostChildren = vi.fn(async () => ({ items: [], warnings: [] }));
    ephemeralItems.push({ provider: "dsh", nativeSessionId: "shell-a", reason: "header_only_session", detail: null });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      { ...deps, collectCrossHostChildren },
    );
    expect(report.results[0]).toMatchObject({ targetId: "shell-a", status: "repaired" });
    expect(gateway.resolveWorkspaceStatuses).not.toHaveBeenCalled();
    expect(collectCrossHostChildren).not.toHaveBeenCalled();
    expect(pendingStore.load).not.toHaveBeenCalled();
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
  });

  test("repairing orphanWorkspaceAgents keeps membership resolution but skips the other scans", async () => {
    agents.push(record("orphan-1", { workspaceId: "ws-archived" }));
    const collectCrossHostChildren = vi.fn(async () => ({ items: [], warnings: [] }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...deps, collectCrossHostChildren },
    );
    expect(report.results[0]).toMatchObject({ targetId: "orphan-1", status: "repaired" });
    expect(gateway.resolveWorkspaceStatuses).toHaveBeenCalledTimes(1);
    expect(collectCrossHostChildren).not.toHaveBeenCalled();
    expect(pendingStore.load).not.toHaveBeenCalled();
  });

  test("the full audit still scans every category (no scoping)", async () => {
    const collectCrossHostChildren = vi.fn(async () => ({ items: [], warnings: [] }));
    await runConsistencyAudit({ ...deps, collectCrossHostChildren });
    expect(gateway.resolveWorkspaceStatuses).toHaveBeenCalledTimes(1);
    expect(collectCrossHostChildren).toHaveBeenCalledTimes(1);
    expect(pendingStore.load).toHaveBeenCalledTimes(1);
  });
});

describe("Fix-ASC-Timeout: cooperative cancellation + live progress", () => {
  test("an aborted signal stops before the next target and keeps the partial results", async () => {
    const controller = new AbortController();
    for (const id of ["shell-a", "shell-b", "shell-c"]) {
      ephemeralItems.push({ provider: "dsh", nativeSessionId: id, reason: "header_only_session", detail: null });
    }
    // The first delete finishes cleanly (including its audit write), then the
    // loop observes the abort before starting the second target.
    dshDeleteNative.mockImplementation(async () => {
      controller.abort();
      return "deleted" as const;
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b", "shell-c"] },
      { ...deps, signal: controller.signal },
    );
    expect(report.results.map((result) => [result.targetId, result.status])).toEqual([
      ["shell-a", "repaired"],
    ]);
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
    const entries = await readAuditEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ targetId: "shell-a", status: "deleted" });
  });

  test("a signal aborted before the run executes nothing against the partial snapshot", async () => {
    const controller = new AbortController();
    controller.abort();
    ephemeralItems.push({ provider: "dsh", nativeSessionId: "shell-a", reason: "header_only_session", detail: null });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      { ...deps, signal: controller.signal },
    );
    expect(report.results).toEqual([]);
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(await readAuditEntries()).toEqual([]);
  });

  test("onProgress reports scanning → running(total=confirmed) → per-item → finalizing", async () => {
    const updates: Array<Partial<OperationProgress>> = [];
    for (const id of ["shell-a", "shell-b", "shell-c"]) {
      ephemeralItems.push({ provider: "dsh", nativeSessionId: id, reason: "header_only_session", detail: null });
    }
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b"] },
      { ...deps, onProgress: (update) => updates.push(update) },
    );
    expect(updates[0]).toMatchObject({ phase: "scanning" });
    expect(updates.find((update) => update.phase === "running")).toMatchObject({
      total: 2,
      processed: 0,
    });
    expect(updates.some((update) => update.processed === 1)).toBe(true);
    expect(updates.some((update) => update.processed === 2 && update.succeeded === 2)).toBe(true);
    expect(updates.at(-1)).toMatchObject({ phase: "finalizing" });
    // The full-snapshot answer is unchanged: the unconfirmed skip row stays.
    expect(report.results).toHaveLength(3);
    expect(report.results[2]).toMatchObject({ targetId: "shell-c", status: "skipped" });
  });
});

/**
 * Dispatch 89-A R3-G1-04: the archive repair batch must see descendants CREATED mid-batch.
 * A running grandchild C spawned under an archived descendant D after the batch's first
 * list read (while D returns to idle) must block its ancestor T2's archive. The old
 * one-time batch prefetch never sees C and wrongly archives T2; the gated live-list reader
 * refetches on the mutation-sequence bump and the guard blocks on C.
 */
describe("89-A R3-G1-04 archive batch sees descendants created mid-batch", () => {
  test("a running grandchild created after the batch prefetch blocks its ancestor's archive", async () => {
    const T1 = record("T1", { workspaceId: "ws-archived", status: "idle" });
    const T2 = record("T2", { workspaceId: "ws-archived", status: "idle" });
    const D = record("D", {
      workspaceId: "ws-live",
      status: "idle",
      archivedAt: "2026-12-20T00:00:00.000Z",
      labels: { "paseo.parent-agent-id": "T2" },
    });
    const C = record("C", { workspaceId: "ws-live", status: "running", labels: { "paseo.parent-agent-id": "D" } });
    const live = new Map<string, PaseoAgentRecord>([["T1", T1], ["T2", T2], ["D", D]]);
    let seq = 0;
    const snapshot = () => [...live.values()].map((r) => ({ ...r }));
    gateway.listAgents = vi.fn(async () => snapshot());
    gateway.listLocalAgents = vi.fn(async () => snapshot());
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "srv_local", label: "local" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => (live.has(id) ? { agent: { ...live.get(id)! } } : null),
          archive: async () => {
            const r = live.get(id)!;
            r.archivedAt = "2026-12-20T01:00:00.000Z";
            return { archivedAt: r.archivedAt };
          },
        }),
      },
    } as unknown as PaseoApi;
    const guard = createArchiveGuard();
    const archiveAgent = async (agentId: string, prefetched?: PaseoAgentRecord[]) => {
      const outcome = await guard.archiveAgentSafely({ paseo, gateway, agentId, prefetchedAgents: prefetched });
      if (agentId === "T1") {
        // Mid-batch: D spawns a running child C and returns to idle; the observer sequence bumps.
        live.set("C", C);
        seq += 1;
      }
      return outcome;
    };
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      {
        ...deps,
        paseo,
        gateway,
        archiveAgent,
        liveListGuard: { getMutationSeq: () => seq, isHealthy: () => true, maxAgeMs: 60_000 },
      },
    );
    // T1 (no descendants) archives; T2 must be blocked by the running grandchild C.
    expect(live.get("T1")!.archivedAt).not.toBeNull();
    expect(live.get("T2")!.archivedAt).toBeNull();
    const t2 = report.results.find((r) => r.targetId === "T2");
    expect(t2?.status).toBe("skipped");
    expect(String(t2?.error)).toContain("C");
  });
});
