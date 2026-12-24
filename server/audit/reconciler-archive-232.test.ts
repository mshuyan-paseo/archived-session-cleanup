/**
 * 232-B: reversible archive-repair orchestration kept by the rewritten
 * reconciler (fail-closed archive guard outcomes, audit rows, cross-host
 * classification, archive batch/time budgets, cooperative abort). Residual and
 * ephemeral deletion coverage lives in server/cleanup/service-reconciler-232.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import type { DeletionAuditEntry } from "./audit-log";
import {
  ARCHIVE_REPAIR_BATCH_LIMIT,
  HARD_DELETE_CONFIRM_ERROR,
  runConsistencyAudit,
  runConsistencyRepair,
  type AuditDependencies,
} from "./reconciler";

const NOW = () => new Date("2026-12-24T12:00:00.000Z");

function agent(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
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

const EMPTY_LEDGER = {
  load: async () => {},
  committed: () => ({ version: 2, nextGeneration: 1, records: [] }),
} as never;

function deps(
  agents: PaseoAgentRecord[],
  overrides: Partial<AuditDependencies> = {},
  statuses: Record<string, "active" | "archived" | "missing" | "unknown"> = {},
): AuditDependencies {
  const gateway = {
    listLocalAgents: vi.fn(async () => agents),
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(Object.entries(statuses)), warnings: [] as string[] })),
    refreshAgent: vi.fn(async (_p: unknown, id: string) => agents.find((a) => a.id === id) ?? null),
  } as unknown as PaseoGateway;
  return {
    paseo: {} as never,
    gateway,
    ledger: EMPTY_LEDGER,
    engine: { cleanupResidual: vi.fn(), cleanupEphemeral: vi.fn() } as never,
    adapters: [],
    now: NOW,
    env: {},
    home: "C:\\synthetic-home",
    collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
    ...overrides,
  };
}

describe("232-B reconciler: reversible archive repairs preserved", () => {
  it("audit reports workspace orphans with reasons and counts; membership is looked up only for unique unarchived workspace ids", async () => {
    const agents = [
      agent("o1", { workspaceId: "ws-archived" }),
      agent("o2", { workspaceId: "ws-missing" }),
      agent("o3", { workspaceId: "ws-ok" }),
      agent("o4", { workspaceId: "ws-archived", archivedAt: "2026-12-01T00:00:00.000Z" }),
      agent("o5", { workspaceId: null }),
    ];
    const d = deps(agents, {}, { "ws-archived": "archived", "ws-missing": "missing", "ws-ok": "active" });
    const report = await runConsistencyAudit(d);
    expect(report.orphanWorkspaceAgents.map((item) => [item.agentId, item.reason])).toEqual([
      ["o1", "workspace_archived"],
      ["o2", "workspace_missing"],
    ]);
    expect(report.counts.orphanWorkspaceAgents).toBe(2);
    const requested = (d.gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string[];
    expect(requested.sort()).toEqual(["ws-archived", "ws-missing", "ws-ok"]);
  });

  it("membership resolution failure or unknown membership is fail-safe: warning only, never an orphan target", async () => {
    const agents = [agent("o1", { workspaceId: "ws-1" })];
    const failed = deps(agents, {}, {});
    (failed.gateway.resolveWorkspaceStatuses as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("membership boom"));
    const report = await runConsistencyAudit(failed);
    expect(report.orphanWorkspaceAgents).toEqual([]);
    expect(report.warnings.join(" ")).toContain("workspace membership resolution failed");
    const unknown = await runConsistencyAudit(deps(agents, {}, { "ws-1": "unknown" }));
    expect(unknown.orphanWorkspaceAgents).toEqual([]);
  });

  it("dry-run plans orphans without mutation; execution archives through the guard outcome and audits repaired/skipped/failed rows", async () => {
    const agents = [agent("ok"), agent("skip"), agent("boom")];
    const statuses = { "ws-1": "archived" as const };
    const audit = vi.fn(async (_entry: Omit<DeletionAuditEntry, "timestamp" | "source">) => {});
    const archiveAgent = vi.fn(async (id: string) => {
      if (id === "ok") return { status: "archived" as const };
      if (id === "skip") return { status: "skipped" as const, reason: "archive guard refused: descendants active" };
      throw new Error("archive guard exploded at 'C:\\Users\\O'Brien\\secret' PGPASSWORD=leak");
    });
    const d = deps(agents, { archiveAgent, appendAudit: audit as never }, statuses);
    const preview = await runConsistencyRepair({ categories: ["orphanWorkspaceAgents"], dryRun: true }, d);
    expect(preview.results.map((r) => [r.targetId, r.status])).toEqual([
      ["ok", "planned"],
      ["skip", "planned"],
      ["boom", "planned"],
    ]);
    expect(archiveAgent).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();

    const executed = await runConsistencyRepair({ categories: ["orphanWorkspaceAgents"], dryRun: false }, d);
    expect(executed.results.map((r) => [r.targetId, r.status])).toEqual([
      ["ok", "repaired"],
      ["skip", "skipped"],
      ["boom", "failed"],
    ]);
    expect(archiveAgent).toHaveBeenCalledTimes(3);
    expect(audit).toHaveBeenCalledTimes(3);
    expect(audit.mock.calls[0]![0]).toMatchObject({
      source: "consistency_repair",
      category: "orphanWorkspaceAgents",
      targetId: "ok",
      workspaceId: "ws-1",
      status: "repaired",
      error: null,
    });
    expect(audit.mock.calls[1]![0]).toMatchObject({ targetId: "skip", status: "skipped", error: "archive guard refused: descendants active" });
    const failedText = String(audit.mock.calls[2]![0].error);
    expect(audit.mock.calls[2]![0]).toMatchObject({ targetId: "boom", status: "failed" });
    expect(failedText).toContain("archive guard exploded");
    expect(failedText).not.toContain("O'Brien");
    expect(failedText).not.toContain("leak");
  });

  it("cross-host children: only verified orphans are archived and audited; unverified classifications are skipped without archive", async () => {
    const agents = [agent("child-ok"), agent("child-unverified")];
    const archiveAgent = vi.fn(async (id: string) => ({ status: "archived" as const }));
    const audit = vi.fn(async (_entry: unknown) => {});
    const d = deps(agents, {
      archiveAgent,
      appendAudit: audit as never,
      collectCrossHostChildren: async () => ({
        items: [
          { agentId: "child-ok", provider: "dsh", title: null, parentAgentId: "p1", parentServerId: "s2", parentHostLabel: "remote", classification: "orphan" as const, reason: "parent_archived" as const },
          { agentId: "child-unverified", provider: "dsh", title: null, parentAgentId: "p2", parentServerId: "s3", parentHostLabel: null, classification: "unverified" as const, reason: "parent_host_offline" as const },
        ],
        warnings: [],
      }),
    });
    const preview = await runConsistencyRepair({ categories: ["crossHostOrphanChildren"], dryRun: true }, d);
    expect(preview.results.map((r) => [r.targetId, r.status])).toEqual([
      ["child-ok", "planned"],
      ["child-unverified", "skipped"],
    ]);
    const executed = await runConsistencyRepair({ categories: ["crossHostOrphanChildren"], dryRun: false }, d);
    expect(executed.results.map((r) => [r.targetId, r.status])).toEqual([
      ["child-ok", "repaired"],
      ["child-unverified", "skipped"],
    ]);
    expect(archiveAgent).toHaveBeenCalledTimes(1);
    expect(archiveAgent).toHaveBeenCalledWith("child-ok", expect.any(Array));
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]![0]).toMatchObject({ category: "crossHostOrphanChildren", targetId: "child-ok", status: "repaired" });
  });

  it("archive batch limit and time budget gate only new attempts; first attempt is never starved and dry-run is not truncated; abort starts nothing", async () => {
    expect(ARCHIVE_REPAIR_BATCH_LIMIT).toBe(50);
    const many = Array.from({ length: ARCHIVE_REPAIR_BATCH_LIMIT + 5 }, (_, i) => agent(`a-${i}`));
    const statuses = { "ws-1": "archived" as const };
    const preview = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: true },
      deps(many, {}, statuses),
    );
    expect(preview.results).toHaveLength(ARCHIVE_REPAIR_BATCH_LIMIT + 5);
    expect(preview.results.every((r) => r.status === "planned")).toBe(true);
    const archiveAgent = vi.fn(async () => ({ status: "archived" as const }));
    const limited = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps(many, { archiveAgent, appendAudit: async () => {} }, statuses),
    );
    expect(archiveAgent).toHaveBeenCalledTimes(ARCHIVE_REPAIR_BATCH_LIMIT);
    expect(limited.results.filter((r) => r.status === "repaired")).toHaveLength(ARCHIVE_REPAIR_BATCH_LIMIT);
    expect(limited.results.filter((r) => r.status === "skipped")).toHaveLength(5);
    expect(limited.results.filter((r) => r.status === "skipped").every((r) => String(r.error).includes("batch limit"))).toBe(true);

    // Zero budget still performs the first archive attempt, then the finite
    // budget stops starting further ones (clock advances on each audit/attempt).
    const clock = { now: Date.now() };
    const tick = () => new Date(clock.now);
    const archiveWithClock = vi.fn(async () => {
      clock.now += 25;
      return { status: "archived" as const };
    });
    const budgeted = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps([agent("a1"), agent("a2"), agent("a3")], { archiveAgent: archiveWithClock, appendAudit: async () => {}, now: tick, repairBudgetMs: 20 }, statuses),
    );
    expect(archiveWithClock).toHaveBeenCalledTimes(1);
    expect(budgeted.results.map((r) => [r.targetId, r.status])).toEqual([
      ["a1", "repaired"],
      ["a2", "skipped"],
      ["a3", "skipped"],
    ]);

    // Abort before the run: no archive attempt and no rows.
    const aborted = new AbortController();
    aborted.abort();
    const startSpy = vi.fn(async () => ({ status: "archived" as const }));
    const abortReport = await runConsistencyRepair(
      { categories: ["orphanWorkspaceAgents"], dryRun: false },
      deps([agent("x")], { archiveAgent: startSpy, appendAudit: async () => {}, signal: aborted.signal }, statuses),
    );
    expect(abortReport.results).toEqual([]);
    expect(startSpy).not.toHaveBeenCalled();
    // Mixed irreversible selections still require confirmTargetIds even for reversible archive categories.
    await expect(
      runConsistencyRepair({ categories: ["orphanWorkspaceAgents", "ephemeralOrphans"], dryRun: false }, deps([], {}, statuses)),
    ).rejects.toThrow(HARD_DELETE_CONFIRM_ERROR);
  });
});
