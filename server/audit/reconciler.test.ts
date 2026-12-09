import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";
import type { ArchivedAgentRecord } from "../cleanup";
import type { AdapterDependencies, NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import { startLifecycleGuard, type SafeArchiveOutcome } from "../guard/lifecycle-guard";
import { createLedgerStore, type LedgerStore } from "../ledger/store";
import { readAgentRecordsWithDiagnostics, type PaseoWorkspaceRecord } from "../storage";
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
let archiveAgent: Mock<(agentId: string) => Promise<SafeArchiveOutcome>>;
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
    return { status: "archived" as const };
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
    expect(report.warnings).toEqual([]);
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
    expect(report.warnings).toEqual([]);
  });

  test("a failing provider scan never breaks the audit and surfaces a warning (G3)", async () => {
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
    expect(report.warnings.some((warning) => warning.includes("broken") && warning.includes("db locked"))).toBe(true);
  });

  test("a failing native archive listing surfaces a warning (G3)", async () => {
    records.push(record("archived-1", { archivedAt: "2026-11-05T00:00:00.000Z" }));
    const broken = makeDshAdapter();
    broken.listNativeArchivedIds = async () => {
      throw new Error("storage busy");
    };
    const report = await runConsistencyAudit({
      ...deps,
      adapters: [broken],
      getAdapter: () => broken,
    });
    expect(report.warnings.some((warning) => warning.includes("native archive listing failed") && warning.includes("storage busy"))).toBe(true);
  });

  test("corrupt agent files surface as warnings and never mark ledger entries deleted (P2/G3)", async () => {
    const agentsDir = path.join(home, "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      path.join(agentsDir, "good.json"),
      JSON.stringify(record("orphan-1", { workspaceId: "ws-archived" })),
      "utf8",
    );
    await writeFile(path.join(agentsDir, "bad.json"), "{corrupt", "utf8");
    await ledger.upsertFromRecord(record("agent-bad"));

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const report = await runConsistencyAudit({
      ...deps,
      readAgentRecords: undefined,
      readAgentRecordsWithDiagnostics: (targetHome) => readAgentRecordsWithDiagnostics(targetHome),
    });
    warn.mockRestore();

    expect(report.warnings.some((warning) => warning.includes("Skipped 1 unreadable agent record"))).toBe(true);
    expect(report.orphanWorkspaceAgents.map((item) => item.agentId)).toEqual(["orphan-1"]);
    expect(ledger.get("agent-bad")?.deletedAt).toBeNull();
  });

  test("a missing agents directory surfaces a warning (G3)", async () => {
    const report = await runConsistencyAudit({
      ...deps,
      readAgentRecords: undefined,
      readAgentRecordsWithDiagnostics: (targetHome) => readAgentRecordsWithDiagnostics(targetHome),
    });
    expect(report.warnings.some((warning) => warning.includes("agents directory missing"))).toBe(true);
    expect(report.counts.orphanWorkspaceAgents).toBe(0);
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
    expect(await readAuditEntries()).toEqual([]);
  });

  test("repairs orphans, native archives and confirmed ephemeral shells idempotently", async () => {
    records.push(
      record("orphan-1", { workspaceId: "ws-archived" }),
      record("archived-unsynced", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    );
    ephemeralItems.push({ provider: "devin", nativeSessionId: "title-shell", reason: "title_generation_session", detail: null });

    const first = await runConsistencyRepair(
      {
        categories: ["orphanWorkspaceAgents", "unsyncedNativeArchives", "ephemeralOrphans"],
        dryRun: false,
        confirmTargetIds: ["title-shell"],
      },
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

  test("orphan repair reports the guard's skipped outcome with its reason (P5)", async () => {
    records.push(record("orphan-running", { workspaceId: "ws-archived" }));
    archiveAgent.mockResolvedValue({ status: "skipped", reason: 'agent status "running" is protected from auto-archive' });
    const report = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps,
    );
    expect(report.results[0]).toMatchObject({
      targetId: "orphan-running",
      status: "skipped",
      error: expect.stringContaining("running"),
    });
    expect(records[0]!.archivedAt).toBeNull();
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

  test("pending retry repair succeeds or records the failure, with audit entries", async () => {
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

    const report = await runConsistencyRepair(
      { categories: ["pendingDeleteRetries"], dryRun: false, confirmTargetIds: ["retry-ok", "retry-fail"] },
      deps,
    );

    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "retry-ok", status: "repaired" }),
      expect.objectContaining({ targetId: "retry-fail", status: "failed", error: "still locked" }),
    ]);
    expect(ledger.get("retry-ok")?.nativeSyncState).toBe("hard_deleted");
    expect(ledger.get("retry-fail")).toMatchObject({ nativeSyncState: "pending_retry", retryCount: 2 });

    const entries = await readAuditEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      source: "consistency_repair",
      category: "pendingDeleteRetries",
      targetId: "retry-ok",
      provider: "dsh",
      nativeSessionId: "native-retry-ok",
      status: "deleted",
      error: null,
    });
    expect(entries[1]).toMatchObject({
      targetId: "retry-fail",
      status: "failed",
      error: "still locked",
    });
  });
});

describe("P4 hard-delete confirmation gate", () => {
  beforeEach(() => {
    ephemeralItems.push(
      { provider: "devin", nativeSessionId: "shell-a", reason: "title_generation_session", detail: null },
      { provider: "devin", nativeSessionId: "shell-b", reason: "title_generation_session", detail: null },
    );
  });

  test("refuses ephemeral hard deletion without confirmTargetIds", async () => {
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false },
      deps,
    );
    expect(report.results).toHaveLength(2);
    expect(report.results.every((result) => result.status === "failed")).toBe(true);
    expect(report.results[0]!.error).toContain("confirmTargetIds");
    expect(devinDeleteNative).not.toHaveBeenCalled();
    expect(await readAuditEntries()).toEqual([]);
  });

  test("refuses hard deletion with an empty confirmTargetIds list", async () => {
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [] },
      deps,
    );
    expect(report.results.every((result) => result.status === "failed")).toBe(true);
    expect(devinDeleteNative).not.toHaveBeenCalled();
  });

  test("deletes only confirmed targets and writes one audit entry per execution", async () => {
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a"] },
      deps,
    );
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: "shell-a", status: "repaired" }),
      expect.objectContaining({ targetId: "shell-b", status: "skipped" }),
    ]);
    expect(devinDeleteNative).toHaveBeenCalledTimes(1);
    expect(devinDeleteNative.mock.calls[0]![0].nativeSessionId).toBe("shell-a");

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
    expect(entries[0]!.timestamp).toMatch(/^\d{4}-/);
  });

  test("pendingDeleteRetries also requires confirmation and only deletes confirmed agents", async () => {
    for (const id of ["retry-a", "retry-b"]) {
      await ledger.upsertFromRecord(record(id));
      await ledger.patch(id, {
        deletedAt: "2026-11-06T00:00:00.000Z",
        nativeSyncState: "pending_retry",
        retryCount: 1,
        lastError: "lock",
      });
    }
    const refused = await runConsistencyRepair(
      { categories: ["pendingDeleteRetries"], dryRun: false },
      deps,
    );
    expect(refused.results.every((result) => result.status === "failed")).toBe(true);
    expect(dshDeleteNative).not.toHaveBeenCalled();

    const confirmed = await runConsistencyRepair(
      { categories: ["pendingDeleteRetries"], dryRun: false, confirmTargetIds: ["retry-a"] },
      deps,
    );
    expect(confirmed.results).toEqual([
      expect.objectContaining({ targetId: "retry-a", status: "repaired" }),
      expect.objectContaining({ targetId: "retry-b", status: "skipped" }),
    ]);
    expect(dshDeleteNative).toHaveBeenCalledTimes(1);
    expect(ledger.get("retry-a")?.nativeSyncState).toBe("hard_deleted");
    expect(ledger.get("retry-b")?.nativeSyncState).toBe("pending_retry");
    const entries = await readAuditEntries();
    expect(entries.map((entry) => entry.targetId)).toEqual(["retry-a"]);
  });

  test("a failed confirmed deletion is audited as failed", async () => {
    devinDeleteNative.mockRejectedValue(new Error("cli missing"));
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["shell-a", "shell-b"] },
      deps,
    );
    expect(report.results.every((result) => result.status === "failed")).toBe(true);
    const entries = await readAuditEntries();
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.status === "failed" && entry.error === "cli missing")).toBe(true);
  });
});

describe("shared native session protection (layers 2 and 3)", () => {
  test("audit excludes pending retries whose native session is still shared (layer 2)", async () => {
    await ledger.upsertFromRecord(record("gone-agent"));
    await ledger.patch("gone-agent", {
      deletedAt: "2026-11-06T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "lock",
    });
    // A live Paseo agent still owns the same native session id.
    await ledger.upsertFromRecord(
      record("live-sharer", { persistence: { provider: "dsh", sessionId: "native-gone-agent" } }),
    );
    const report = await runConsistencyAudit(deps);
    expect(report.counts.pendingDeleteRetries).toBe(0);
    expect(report.pendingDeleteRetries).toEqual([]);
  });

  test("repair re-checks sharing before deletion and writes a skipped audit entry (layer 3)", async () => {
    await ledger.upsertFromRecord(record("retry-shared"));
    await ledger.patch("retry-shared", {
      deletedAt: "2026-11-06T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "lock",
    });
    // Simulate a live sharer reviving after the audit snapshot: the audit
    // filter sees no sharing, but the pre-delete re-check does.
    let sharerRevived = false;
    const wrapped: LedgerStore = {
      filePath: ledger.filePath,
      load: () => ledger.load(),
      entries: () => ledger.entries(),
      get: (agentId) => {
        if (agentId === "retry-shared") sharerRevived = true;
        return ledger.get(agentId);
      },
      workspaces: () => ledger.workspaces(),
      getWorkspace: (workspaceId) => ledger.getWorkspace(workspaceId),
      upsertFromRecord: (input) => ledger.upsertFromRecord(input),
      patch: (agentId, patch) => ledger.patch(agentId, patch),
      syncFromDisk: () => ledger.syncFromDisk(),
      isNativeSessionShared: (provider, nativeSessionId, excludeAgentId) =>
        sharerRevived && excludeAgentId === "retry-shared"
          ? true
          : ledger.isNativeSessionShared(provider, nativeSessionId, excludeAgentId),
      activeNativeSessionIds: () => ledger.activeNativeSessionIds(),
    };

    const report = await runConsistencyRepair(
      { categories: ["pendingDeleteRetries"], dryRun: false, confirmTargetIds: ["retry-shared"] },
      { ...deps, ledger: wrapped },
    );

    expect(report.results).toEqual([
      {
        category: "pendingDeleteRetries",
        targetId: "retry-shared",
        action: "retry native deletion",
        status: "skipped",
        error: "Native session is shared with another active Paseo agent",
      },
    ]);
    expect(dshDeleteNative).not.toHaveBeenCalled();
    expect(ledger.get("retry-shared")?.nativeSyncState).toBe("pending_retry");
    const entries = await readAuditEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "consistency_repair",
      category: "pendingDeleteRetries",
      targetId: "retry-shared",
      provider: "dsh",
      nativeSessionId: "native-retry-shared",
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
  });
});

describe("P5 integration: repair through the real lifecycle guard", () => {
  test("orphan repair skips running/error sessions and parents with active descendants", async () => {
    records.push(
      record("orphan-idle", { workspaceId: "ws-archived" }),
      record("orphan-running", { workspaceId: "ws-archived" }),
      record("orphan-error", { workspaceId: "ws-archived" }),
      record("orphan-parent", { workspaceId: "ws-archived" }),
      record("busy-child", {
        workspaceId: "ws-live",
        labels: { "paseo.parent-agent-id": "orphan-parent" },
      }),
    );
    const statuses = new Map<string, string>([
      ["orphan-idle", "idle"],
      ["orphan-running", "running"],
      ["orphan-error", "error"],
      ["orphan-parent", "idle"],
      ["busy-child", "running"],
    ]);
    const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    let subscribed = false;
    const subscription = {
      subscribe: () => {
        subscribed = true;
        return () => {};
      },
      release: async () => {},
    };
    const fakeApi = {
      hosts: { list: async () => ({ self: { serverId: "local-server", label: "Local" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: statuses.get(id) ?? "idle" }, project: null }),
          current: () => null,
          archive: () => archive(id),
        }),
        list: async () => ({
          entries: records.map((r) => ({
            agent: {
              id: r.id,
              provider: r.provider,
              cwd: r.cwd,
              status: statuses.get(r.id) ?? "idle",
              workspaceId: r.workspaceId ?? null,
              archivedAt: r.archivedAt,
              labels: r.labels ?? null,
              persistence: r.persistence ?? null,
            },
          })),
          subscription,
          subscriptionId: "sub-1",
          requestId: "r",
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        }),
      },
      observeEvents: () => ({
        subscribe: () => () => {},
        release: async () => {},
        ready: Promise.resolve({}),
        subscriptionId: "ev-1",
      }),
    } as unknown as PaseoApi;

    const guard = startLifecycleGuard(
      { addHook: () => () => {} },
      {
        ledger,
        createObservationApi: async () => ({ api: fakeApi, dispose: async () => {} }),
        readAgentRecords: async () => records,
        paseoHome: home,
        reconcileIntervalMs: 3_600_000,
        logger: { warn: () => {}, error: () => {} },
      },
    );
    try {
      // Wait until the guard finished processing the observed agent list.
      const deadline = Date.now() + 4000;
      while (!subscribed && Date.now() < deadline) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(subscribed).toBe(true);

      const report = await runConsistencyRepair(
        { categories: ["orphanWorkspaceAgents"], dryRun: false },
        { ...deps, archiveAgent: (agentId) => guard.archiveAgentSafely(fakeApi, agentId) },
      );
      const byTarget = new Map(report.results.map((result) => [result.targetId, result]));
      expect(byTarget.get("orphan-idle")?.status).toBe("repaired");
      expect(byTarget.get("orphan-running")?.status).toBe("skipped");
      expect(byTarget.get("orphan-error")?.status).toBe("skipped");
      expect(byTarget.get("orphan-parent")?.status).toBe("skipped");
      expect(byTarget.get("orphan-parent")?.error).toContain("busy-child");
      expect(archive.mock.calls.map((call) => call[0])).toEqual(["orphan-idle"]);
    } finally {
      guard.dispose();
    }
  });
});