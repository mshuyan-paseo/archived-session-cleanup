import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { EphemeralOrphanItem } from "../../shared/contracts";
import type { AdapterDependencies, NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { createArchiveGuard, type SafeArchiveOutcome } from "../safety/archive-guard";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import type { PaseoWorkspaceRecord } from "../storage";
import { runConsistencyAudit, runConsistencyRepair, type AuditDependencies } from "./reconciler";

/** Task G module 5: three-category audit/repair on one shared real-time snapshot. */

type DeleteNativeMock = Mock<
  (target: NativeTarget, dependencies?: AdapterDependencies) => Promise<"deleted" | "missing" | "unsupported">
>;

let home: string;
let agents: PaseoAgentRecord[];
let workspaces: PaseoWorkspaceRecord[];
let ephemeralItems: EphemeralOrphanItem[];
let scanWarnings: string[];
let archiveAgent: Mock<(agentId: string) => Promise<SafeArchiveOutcome>>;
let dshDeleteNative: DeleteNativeMock;
let devinDeleteNative: DeleteNativeMock;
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
        (item) => item.provider === "dsh" && !context.activeNativeSessionIds.has(item.nativeSessionId),
      ),
      warnings: [...scanWarnings],
    }),
  };
}

function makeDevinAdapter(): ProviderLifecycleAdapter {
  return {
    id: "devin",
    matches: (provider) => provider === "devin",
    capabilities: { hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (r) => r.persistence?.sessionId ?? null,
    deleteNative: devinDeleteNative,
    scanEphemeralOrphans: async (context) => ({
      items: ephemeralItems.filter(
        (item) => item.provider === "devin" && !context.activeNativeSessionIds.has(item.nativeSessionId),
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
  workspaces = [
    { workspaceId: "ws-live", archivedAt: null, background: false, metadata: null },
    { workspaceId: "ws-archived", archivedAt: "2026-11-01T00:00:00.000Z", background: false, metadata: null },
  ];
  ephemeralItems = [];
  scanWarnings = [];
  archiveAgent = vi.fn(async (agentId: string) => {
    const target = agents.find((agent) => agent.id === agentId);
    if (target) target.archivedAt = "2026-11-07T00:00:00.000Z";
    return { status: "archived" as const };
  });
  dshDeleteNative = vi.fn(async (_target: NativeTarget) => "deleted" as const);
  devinDeleteNative = vi.fn(async (target: NativeTarget) => {
    ephemeralItems = ephemeralItems.filter((item) => item.nativeSessionId !== target.nativeSessionId);
    return "deleted" as const;
  });
  gateway = {
    listAgents: vi.fn(async () => agents),
    reloadAgent: vi.fn(),
    deleteAgent: vi.fn(),
    restoreWorkspace: vi.fn(),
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
  const adapters = [makeDshAdapter(), makeDevinAdapter()];
  deps = {
    paseo: {} as PaseoApi,
    gateway,
    pendingStore,
    readWorkspaceRecordsWithDiagnostics: async () => ({
      records: workspaces,
      fileMissing: false,
      readError: null,
    }),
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
  test("reports all three categories with exact counts and details", async () => {
    agents.push(
      record("orphan-archived-ws", { workspaceId: "ws-archived" }),
      record("orphan-missing-ws", { workspaceId: "ws-gone" }),
      record("healthy"),
      record("archived-session", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    );
    ephemeralItems.push(
      { provider: "devin", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null },
      { provider: "dsh", nativeSessionId: "header-shell", reason: "header_only_session", detail: "120 bytes" },
      // Owned by a live Paseo record: must never be reported.
      { provider: "devin", nativeSessionId: "native-healthy", reason: "title_generation_session", detail: null },
    );
    pendingItems.set("retry-agent", residual("retry-agent", { lastError: "lock" }));

    const report = await runConsistencyAudit(deps);

    expect(report.counts).toEqual({
      orphanWorkspaceAgents: 2,
      ephemeralOrphans: 2,
      uncleanedNativeResiduals: 1,
    });
    expect(report.orphanWorkspaceAgents).toEqual([
      expect.objectContaining({ agentId: "orphan-archived-ws", reason: "workspace_archived" }),
      expect.objectContaining({ agentId: "orphan-missing-ws", reason: "workspace_missing" }),
    ]);
    expect(report.ephemeralOrphans.map((item) => item.nativeSessionId).sort()).toEqual([
      "header-shell",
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

  test("workspace read failures and missing files surface as warnings", async () => {
    const failing = await runConsistencyAudit({
      ...deps,
      readWorkspaceRecordsWithDiagnostics: async () => ({
        records: [],
        fileMissing: false,
        readError: "EACCES",
      }),
    });
    expect(failing.warnings.some((warning) => warning.includes("workspaces.json read failed"))).toBe(true);

    const missing = await runConsistencyAudit({
      ...deps,
      readWorkspaceRecordsWithDiagnostics: async () => ({
        records: [],
        fileMissing: true,
        readError: null,
      }),
    });
    expect(missing.warnings.some((warning) => warning.includes("workspaces.json missing"))).toBe(true);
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
    expect(devinDeleteNative).not.toHaveBeenCalled();
    expect(await readAuditEntries()).toEqual([]);
  });

  test("refuses an empty confirmTargetIds list", async () => {
    ephemeralItems.push({ provider: "devin", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    await expect(
      runConsistencyRepair({ categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [] }, deps),
    ).rejects.toThrow(/confirmTargetIds/);
    expect(devinDeleteNative).not.toHaveBeenCalled();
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
    ephemeralItems.push({ provider: "devin", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null });
    pendingItems.set("retry-agent", residual("retry-agent"));

    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents", "ephemeralOrphans", "uncleanedNativeResiduals"], dryRun: true },
      deps,
    );

    expect(report.dryRun).toBe(true);
    expect(report.results).toHaveLength(3);
    expect(report.results.every((result) => result.status === "planned")).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
    expect(devinDeleteNative).not.toHaveBeenCalled();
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
  });

  test("ephemeral repair deletes only confirmed targets and audits each execution", async () => {
    ephemeralItems.push(
      { provider: "devin", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null },
      { provider: "devin", nativeSessionId: "shell-b", reason: "title_generation_session", detail: null },
    );
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "shell-a", status: "repaired" }),
      expect.objectContaining({ targetId: "shell-b", status: "skipped" }),
    ]);
    expect(devinDeleteNative).toHaveBeenCalledTimes(1);
    const entries = await readAuditEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "consistency_repair",
      category: "ephemeralOrphans",
      targetId: "shell-a",
      provider: "devin",
      nativeSessionId: "shell-a",
      status: "deleted",
      error: null,
    });
  });

  test("a failed confirmed ephemeral deletion is audited as failed", async () => {
    ephemeralItems.push({ provider: "devin", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    devinDeleteNative.mockRejectedValue(new Error("cli missing"));
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    expect(report.results[0]).toMatchObject({ status: "failed", error: "cli missing" });
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "failed", error: "cli missing" });
  });

  test("ephemeral execution refuses when the live agent list is unavailable (fail-closed)", async () => {
    ephemeralItems.push({ provider: "devin", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null });
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon offline"));
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    // With no live list the scan sees no owned ids, so the shell is listed but
    // execution must refuse.
    expect(report.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fail-closed") });
    expect(devinDeleteNative).not.toHaveBeenCalled();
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

  test("LAYER 3: a sharer appearing after the snapshot skips the delete and audits skipped", async () => {
    pendingItems.set("retry-shared", residual("retry-shared"));
    // Audit snapshot sees no sharer; the pre-delete live re-check does.
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([])
      .mockResolvedValue([record("live-sharer", { persistence: { provider: "dsh", sessionId: "native-retry-shared" } })]);

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-shared"] },
      deps,
    );

    expect(report.results).toEqual([
      {
        category: "uncleanedNativeResiduals",
        targetId: "retry-shared",
        action: "clean native residual",
        status: "skipped",
        error: "Native session is shared with another active Paseo agent",
      },
    ]);
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(pendingItems.has("retry-shared")).toBe(true);
    const entries = await readAuditEntries();
    expect(entries[0]).toMatchObject({ status: "skipped", targetId: "retry-shared" });
  });

  test("LAYER 3: an unavailable live re-check fails closed and keeps the item queued", async () => {
    pendingItems.set("retry-agent", residual("retry-agent"));
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([])
      .mockRejectedValue(new Error("daemon offline"));

    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: ["retry-agent"] },
      deps,
    );

    expect(report.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fail-closed") });
    expect(dshDeleteNative).not.toHaveBeenCalled();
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