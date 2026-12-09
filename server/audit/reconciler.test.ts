import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import type { AdapterDependencies, NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import { createLedgerStore, type LedgerStore } from "../ledger/store";
import type { PaseoWorkspaceRecord } from "../storage";
import { runConsistencyAudit, runConsistencyRepair, type AuditDependencies } from "./reconciler";

type DeleteNativeMock = Mock<
  (target: NativeTarget, dependencies?: AdapterDependencies) => Promise<"deleted" | "missing" | "unsupported">
>;

let home: string;
let ledger: LedgerStore;
let records: ArchivedAgentRecord[];
let workspaces: PaseoWorkspaceRecord[];
let dshArchived: Set<string>;
let ephemeralItems: Array<{ provider: string; nativeSessionId: string; reason: string; detail: string | null }>;
let archiveAgent: Mock<(agentId: string) => Promise<void>>;
let dshArchiveNative: Mock<(target: NativeTarget, dependencies?: AdapterDependencies) => Promise<void>>;
let dshDeleteNative: DeleteNativeMock;
let devinDeleteNative: DeleteNativeMock;
let deps: AuditDependencies;

function record(id: string, overrides: Partial<ArchivedAgentRecord> = {}): ArchivedAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
    workspaceId: "ws-live",
    archivedAt: null,
    persistence: { provider: "dsh", sessionId: `native-${id}` },
    ...overrides,
  };
}

function makeDshAdapter(): ProviderLifecycleAdapter {
  return {
    id: "dsh",
    matches: (provider) => provider === "dsh" || provider === "dsh-managed",
    capabilities: { softArchive: true, hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (r) => r.persistence?.sessionId ?? null,
    archiveNative: dshArchiveNative,
    listNativeArchivedIds: async () => dshArchived,
    deleteNative: dshDeleteNative,
    scanEphemeralOrphans: async (context) =>
      ephemeralItems.filter(
        (item) =>
          item.provider === "dsh" && !context.activeNativeSessionIds.has(item.nativeSessionId),
      ),
  };
}

function makeDevinAdapter(): ProviderLifecycleAdapter {
  return {
    id: "devin",
    matches: (provider) => provider === "devin",
    capabilities: { softArchive: false, hardDelete: true, detectEphemeral: true },
    extractNativeSessionId: (r) => r.persistence?.sessionId ?? null,
    deleteNative: devinDeleteNative,
    scanEphemeralOrphans: async (context) =>
      ephemeralItems.filter(
        (item) =>
          item.provider === "devin" && !context.activeNativeSessionIds.has(item.nativeSessionId),
      ),
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-audit-test-"));
  records = [];
  workspaces = [
    { workspaceId: "ws-live", archivedAt: null, background: false, metadata: null },
    { workspaceId: "ws-archived", archivedAt: "2026-11-01T00:00:00.000Z", background: false, metadata: null },
  ];
  dshArchived = new Set();
  ephemeralItems = [];
  archiveAgent = vi.fn(async (agentId: string) => {
    const target = records.find((r) => r.id === agentId);
    if (target) target.archivedAt = "2026-11-07T00:00:00.000Z";
  });
  dshArchiveNative = vi.fn(async (target: NativeTarget) => {
    if (target.nativeSessionId) dshArchived.add(target.nativeSessionId);
  });
  dshDeleteNative = vi.fn(async (_target: NativeTarget) => "deleted" as const);
  devinDeleteNative = vi.fn(async (target: NativeTarget) => {
    ephemeralItems = ephemeralItems.filter((item) => item.nativeSessionId !== target.nativeSessionId);
    return "deleted" as const;
  });
  const readAgentRecords = async () => records;
  const readWorkspaceRecords = async () => workspaces;
  ledger = createLedgerStore({
    filePath: path.join(home, "ledger.json"),
    paseoHome: home,
    readAgentRecords,
    readWorkspaceRecords,
  });
  const adapters = [makeDshAdapter(), makeDevinAdapter()];
  deps = {
    ledger,
    readAgentRecords,
    readWorkspaceRecords,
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
    records.push(
      record("orphan-archived-ws", { workspaceId: "ws-archived" }),
      record("orphan-missing-ws", { workspaceId: "ws-gone" }),
      record("healthy"),
      record("archived-unsynced", { archivedAt: "2026-11-05T00:00:00.000Z" }),
      record("archived-synced", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    );
    dshArchived.add("native-archived-synced");
    ephemeralItems.push(
      { provider: "devin", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null },
      { provider: "dsh", nativeSessionId: "header-shell", reason: "header_only_session", detail: "120 bytes" },
      // Owned by a live Paseo record: must never be reported.
      { provider: "devin", nativeSessionId: "native-healthy", reason: "title_generation_session", detail: null },
    );
    await ledger.upsertFromRecord(record("retry-agent"));
    await ledger.patch("retry-agent", {
      deletedAt: "2026-11-06T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 2,
      lastError: "lock",
    });

    const report = await runConsistencyAudit(deps);

    expect(report.counts).toEqual({
      orphanWorkspaceAgents: 2,
      unsyncedNativeArchives: 1,
      ephemeralOrphans: 2,
      pendingDeleteRetries: 1,
    });
    expect(report.orphanWorkspaceAgents).toEqual([
      expect.objectContaining({ agentId: "orphan-archived-ws", reason: "workspace_archived" }),
      expect.objectContaining({ agentId: "orphan-missing-ws", reason: "workspace_missing" }),
    ]);
    expect(report.unsyncedNativeArchives).toEqual([
      { agentId: "archived-unsynced", provider: "dsh", nativeSessionId: "native-archived-unsynced" },
    ]);
    expect(report.ephemeralOrphans.map((item) => item.nativeSessionId).sort()).toEqual([
      "header-shell",
      "title-shell",
    ]);
    expect(report.pendingDeleteRetries).toEqual([
      { agentId: "retry-agent", provider: "dsh", nativeSessionId: "native-retry-agent", retryCount: 2, lastError: "lock" },
    ]);
    expect(report.generatedAt).toMatch(/^\d{4}-/);
  });

  test("a healthy world audits clean", async () => {
    records.push(record("healthy"));
    const report = await runConsistencyAudit(deps);
    expect(report.counts).toEqual({
      orphanWorkspaceAgents: 0,
      unsyncedNativeArchives: 0,
      ephemeralOrphans: 0,
      pendingDeleteRetries: 0,
    });
  });

  test("a failing provider scan never breaks the audit", async () => {
    const broken: ProviderLifecycleAdapter = {
      id: "broken",
      matches: () => false,
      capabilities: { softArchive: false, hardDelete: false, detectEphemeral: true },
      extractNativeSessionId: () => null,
      deleteNative: async () => "unsupported",
      scanEphemeralOrphans: async () => {
        throw new Error("db locked");
      },
    };
    const report = await runConsistencyAudit({ ...deps, adapters: [...(deps.adapters ?? []), broken] });
    expect(report.counts.ephemeralOrphans).toBe(0);
  });
});

describe("runConsistencyRepair", () => {
  test("dryRun previews every selected category without any mutation", async () => {
    records.push(
      record("orphan-1", { workspaceId: "ws-archived" }),
      record("archived-unsynced", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    );
    ephemeralItems.push({ provider: "devin", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null });
    await ledger.upsertFromRecord(record("retry-agent"));
    await ledger.patch("retry-agent", {
      deletedAt: "2026-11-06T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "lock",
    });

    const report = await runConsistencyRepair(
      {
        categories: ["orphanWorkspaceAgents", "unsyncedNativeArchives", "ephemeralOrphans", "pendingDeleteRetries"],
        dryRun: true,
      },
      deps,
    );

    expect(report.dryRun).toBe(true);
    expect(report.results).toHaveLength(4);
    expect(report.results.every((result) => result.status === "planned")).toBe(true);
    expect(archiveAgent).not.toHaveBeenCalled();
    expect(dshArchiveNative).not.toHaveBeenCalled();
    expect(devinDeleteNative).not.toHaveBeenCalled();
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(ledger.get("retry-agent")?.nativeSyncState).toBe("pending_retry");
    expect(records.find((r) => r.id === "orphan-1")?.archivedAt).toBeNull();
  });

  test("repairs orphans, native archives and ephemeral shells idempotently", async () => {
    records.push(
      record("orphan-1", { workspaceId: "ws-archived" }),
      record("archived-unsynced", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    );
    ephemeralItems.push({ provider: "devin", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null });

    const first = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents", "unsyncedNativeArchives", "ephemeralOrphans"], dryRun: false },
      deps,
    );
    expect(first.results.every((result) => result.status === "repaired")).toBe(true);
    expect(archiveAgent).toHaveBeenCalledWith("orphan-1");
    expect(dshArchiveNative).toHaveBeenCalledTimes(1);
    expect(devinDeleteNative).toHaveBeenCalledTimes(1);
    expect(ledger.get("archived-unsynced")?.nativeSyncState).toBe("soft_archived");

    // Archiving the orphan created a fresh native-archive obligation; the
    // next audit surfaces it and a second pass converges to zero.
    const second = await runConsistencyAudit(deps);
    expect(second.counts.orphanWorkspaceAgents).toBe(0);
    expect(second.counts.ephemeralOrphans).toBe(0);
    expect(second.counts.unsyncedNativeArchives).toBe(1);
    expect(second.unsyncedNativeArchives[0]!.agentId).toBe("orphan-1");

    await runConsistencyRepair({ categories: ["unsyncedNativeArchives"], dryRun: false }, deps);
    const third = await runConsistencyAudit(deps);
    expect(third.counts).toEqual({
      orphanWorkspaceAgents: 0,
      unsyncedNativeArchives: 0,
      ephemeralOrphans: 0,
      pendingDeleteRetries: 0,
    });
  });

  test("pending retry repair succeeds or records the failure", async () => {
    await ledger.upsertFromRecord(record("retry-ok"));
    await ledger.patch("retry-ok", {
      deletedAt: "2026-11-06T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "lock",
    });
    await ledger.upsertFromRecord(record("retry-fail"));
    await ledger.patch("retry-fail", {
      deletedAt: "2026-11-06T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "lock",
    });
    dshDeleteNative.mockImplementation(async (target: NativeTarget) => {
      if (target.nativeSessionId === "native-retry-fail") throw new Error("still locked");
      return "deleted" as const;
    });

    const report = await runConsistencyRepair({ categories: ["pendingDeleteRetries"], dryRun: false }, deps);

    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "retry-ok", status: "repaired" }),
      expect.objectContaining({ targetId: "retry-fail", status: "failed", error: "still locked" }),
    ]);
    expect(ledger.get("retry-ok")?.nativeSyncState).toBe("hard_deleted");
    expect(ledger.get("retry-fail")).toMatchObject({ nativeSyncState: "pending_retry", retryCount: 2 });
  });

  test("orphan repair without an archive API fails safely", async () => {
    records.push(record("orphan-1", { workspaceId: "ws-archived" }));
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      { ...deps, archiveAgent: undefined },
    );
    expect(report.results[0]).toMatchObject({ status: "failed" });
    expect(records[0]!.archivedAt).toBeNull();
  });
});