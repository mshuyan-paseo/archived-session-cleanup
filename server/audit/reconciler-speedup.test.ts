/**
 * Fix-ASC-Speedup §1/§2/§3 integration: the reconciler drives the REAL
 * antigravityAdapter batch paths and the observation-gated live-list reader.
 *
 * The CLI is intercepted at runProviderCommand (mocked, never a real spawn);
 * the SQLite store is a temporary node:sqlite fixture; openReadOnlySqlite is a
 * counting spy delegating to the real implementation. A real session-observer
 * supplies the liveListGuard so the seq / health rules are exercised end to end.
 * All fixtures live in a mkdtemp sandbox home.
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { EphemeralOrphanItem } from "../../shared/contracts";
import { antigravityAdapter } from "../adapters/antigravity";
import type { NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { createSessionObserver } from "../state/session-observer";
import type { PendingNativeCleanupStore } from "../state/pending-native-cleanup-store";
import type { DeletionAuditEntry } from "./audit-log";
import { runConsistencyRepair, type AuditDependencies } from "./reconciler";
import type { LiveListGuard } from "../live-list";

// Intercept the CLI at the shared util boundary (the reconciler builds adapter
// deps without a runCommand, so this is the only safe interception point).
const cliMocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../adapters/util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters/util")>();
  return { ...actual, runProviderCommand: cliMocks.run };
});

// Count read-only SQLite opens (scan + batch verify) delegating to the real open.
const sqliteMocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../adapters/sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters/sqlite")>();
  sqliteMocks.open.mockImplementation(actual.openReadOnlySqlite);
  return { ...actual, openReadOnlySqlite: sqliteMocks.open };
});

let home: string;
let gateway: PaseoGateway;
let pendingStore: PendingNativeCleanupStore;
let appendAudit: Mock<(entry: DeletionAuditEntry) => Promise<void>>;
let deps: AuditDependencies;
const paseo = {} as PaseoApi;

function uuid(n: number): string {
  return `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, "0")}`;
}
function agyBase(): string {
  return path.join(home, ".gemini", "antigravity-cli");
}
interface FixtureDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}
async function openFixtureDb(dbPath: string): Promise<FixtureDb> {
  const specifier = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (p: string) => FixtureDb };
  return new DatabaseSync(dbPath);
}
async function makeSummaryDb(rows: Array<[string, number]> = []): Promise<void> {
  const base = agyBase();
  await mkdir(base, { recursive: true });
  const db = await openFixtureDb(path.join(base, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
  const insert = db.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)");
  for (const [id, steps] of rows) insert.run(id, steps);
  db.close();
}
async function makeConversationFile(id: string): Promise<void> {
  const convDir = path.join(agyBase(), "conversations");
  await mkdir(convDir, { recursive: true });
  await writeFile(path.join(convDir, `${id}.db`), "");
}
const STALE_DATE = () => new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
async function makeBrainDir(id: string): Promise<string> {
  const dir = path.join(agyBase(), "brain", id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "note.txt"), "note");
  const old = STALE_DATE();
  await utimes(path.join(dir, "note.txt"), old, old);
  await utimes(dir, old, old);
  return dir;
}
async function deleteFromStore(ids: readonly string[]): Promise<void> {
  const base = agyBase();
  const db = await openFixtureDb(path.join(base, "conversation_summaries.db"));
  const del = db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?");
  for (const id of ids) del.run(id);
  db.close();
  for (const id of ids) await rm(path.join(base, "conversations", `${id}.db`), { force: true });
}

/** Mock CLI: record the call and simulate the clean effect on the fixture. */
function stubCli(): string[][] {
  const calls: string[][] = [];
  cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
    calls.push(args);
    await deleteFromStore(args.slice(3));
    return { stdout: `Cleaned ${args.length - 3}`, stderr: "" };
  });
  return calls;
}

function makeGuard(): { guard: LiveListGuard; state: { seq: number; healthy: boolean } } {
  const state = { seq: 0, healthy: true };
  return {
    state,
    guard: { getMutationSeq: () => state.seq, isHealthy: () => state.healthy },
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-recon-speedup-"));
  cliMocks.run.mockReset();
  sqliteMocks.open.mockClear();
  appendAudit = vi.fn(async () => {});
  // G1-05: both read routes share ONE list mock (routing is proven by the
  // gateway-level projectless suite; here the counts cover every full read).
  const list = vi.fn(async () => [] as PaseoAgentRecord[]);
  gateway = {
    listAgents: list,
    listLocalAgents: list,
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] as string[] })),
    refreshAgent: vi.fn(async () => null),
    deleteAgent: vi.fn(async () => {}),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  pendingStore = {
    filePath: "synthetic-queue.json",
    load: vi.fn(async () => {}),
    list: () => [],
    get: vi.fn(() => undefined),
    add: vi.fn(async () => {}),
    remove: vi.fn(async () => true),
    setError: vi.fn(async () => {}),
  };
  deps = {
    paseo,
    gateway,
    pendingStore,
    adapters: [antigravityAdapter] as readonly ProviderLifecycleAdapter[],
    getAdapter: (provider) => (antigravityAdapter.matches(provider) ? antigravityAdapter : null),
    home,
    paseoHome: home,
    env: {},
    appendAudit,
    collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe("ephemeralOrphans: real Antigravity batch CLI", () => {
  test("multiple zero_step shells are cleaned with ONE batch CLI call", async () => {
    const ids = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    const calls = stubCli();
    const { guard } = makeGuard();

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(3)).toEqual(ids);
    expect(report.results).toHaveLength(3);
    expect(report.results.every((r) => r.status === "repaired")).toBe(true);
    // Each executed delete is audited immediately.
    expect(appendAudit).toHaveBeenCalledTimes(3);
  });

  test("brain_orphan batch shares ONE read-only SQLite open (scan + verify = 2 total)", async () => {
    const ids = Array.from({ length: 5 }, (_, index) => uuid(index + 1));
    await makeSummaryDb([]);
    for (const id of ids) await makeBrainDir(id);
    const calls = stubCli();
    sqliteMocks.open.mockClear();
    const { guard } = makeGuard();

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );

    // brain orphans NEVER reach the CLI.
    expect(calls).toHaveLength(0);
    // ONE scan open + ONE shared batch verify open (not one per item).
    expect(sqliteMocks.open).toHaveBeenCalledTimes(2);
    expect(report.results.every((r) => r.status === "repaired")).toBe(true);
    for (const id of ids) await expect(stat(path.join(agyBase(), "brain", id))).rejects.toThrow();
  });
});

describe("liveListGuard: observation-gated live-list reuse across hard deletes", () => {
  async function seedZeroStep(count: number): Promise<string[]> {
    const ids = Array.from({ length: count }, (_, index) => uuid(index + 1));
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    return ids;
  }

  test("healthy + stable seq: entry snapshot + every verifyLive share ONE listAgents", async () => {
    const ids = await seedZeroStep(4);
    stubCli();
    const { guard } = makeGuard();
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );
    expect(gateway.listAgents).toHaveBeenCalledTimes(1);
  });

  test("without a guard each verifyLive real-fetches (1 entry + N collection + N slice pre-checks)", async () => {
    const ids = await seedZeroStep(4);
    stubCli();
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      deps,
    );
    // G1-01 ② adds one execution-phase re-check per CLI slice item.
    expect(gateway.listAgents).toHaveBeenCalledTimes(1 + ids.length * 2);
  });

  test("an onUpdate/create seq bump mid-fetch forces a refetch, then reuse resumes", async () => {
    const ids = await seedZeroStep(2);
    stubCli();
    const observer = createSessionObserver({ pendingStore });
    observer.applySnapshot([]); // healthy, seq 1
    const guard: LiveListGuard = {
      getMutationSeq: () => observer.getMutationSeq(),
      isHealthy: () => observer.isObservationHealthy(),
    };
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      observer.applyUpdate({ id: "new-agent" } as PaseoAgentRecord); // bumps seq during the fetch
      return [] as PaseoAgentRecord[];
    });
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );
    // entry fetch + ONE forced refetch; the second verify reuses the fresh cache.
    expect(gateway.listAgents).toHaveBeenCalledTimes(2);
  });

  test("onDeleted does NOT bump seq: the cache is not self-invalidated (still ONE listAgents)", async () => {
    const ids = await seedZeroStep(3);
    stubCli();
    const observer = createSessionObserver({ pendingStore });
    observer.applySnapshot([]); // healthy, seq 1
    const seqBefore = observer.getMutationSeq();
    const guard: LiveListGuard = {
      getMutationSeq: () => observer.getMutationSeq(),
      isHealthy: () => observer.isObservationHealthy(),
    };
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      await observer.handleDeletion("gone-agent"); // a delete echo during the fetch
      return [] as PaseoAgentRecord[];
    });
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );
    expect(observer.getMutationSeq()).toBe(seqBefore); // handleDeletion never bumps
    expect(gateway.listAgents).toHaveBeenCalledTimes(1);
  });

  test("observation onError (healthy=false) forces a refetch on every re-check", async () => {
    const ids = await seedZeroStep(2);
    stubCli();
    const observer = createSessionObserver({ pendingStore });
    observer.applySnapshot([]);
    const guard: LiveListGuard = {
      getMutationSeq: () => observer.getMutationSeq(),
      isHealthy: () => observer.isObservationHealthy(),
    };
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      observer.setObservationHealthy(false); // observation error during the fetch
      return [] as PaseoAgentRecord[];
    });
    await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );
    // entry + one refetch per verify (unhealthy never reuses): collection
    // re-checks AND the G1-01 ② slice pre-checks each real-fetch.
    expect(gateway.listAgents).toHaveBeenCalledTimes(1 + ids.length * 2);
  });

  test("a failed refetch fail-closes the hard delete (no CLI, failed result)", async () => {
    const ids = await seedZeroStep(1);
    const calls = stubCli();
    const { guard, state } = makeGuard();
    (gateway.listAgents as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async () => {
        state.seq += 1; // force the verifyLive to refetch
        return [] as PaseoAgentRecord[];
      })
      .mockRejectedValueOnce(new Error("daemon offline"));
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, liveListGuard: guard },
    );
    expect(report.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fail-closed") });
    expect(calls).toHaveLength(0);
  });
});

describe("Fix-ASC-Polish §2: batch execution budget / cancellation / mock-adapter guard", () => {
  test("finite sync budget skips remaining batch targets with REPAIR_BUDGET_EXHAUSTED", async () => {
    const ids = Array.from({ length: 30 }, (_, index) => uuid(index + 1));
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    let clock = 0;
    // The batch CLI call consumes the budget synchronously; the second slice
    // (5 ids) is over budget and skipped, the first slice (25) never starved.
    cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
      clock += 2000;
      await deleteFromStore(args.slice(3));
      return { stdout: "Cleaned", stderr: "" };
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, now: () => new Date(clock), repairBudgetMs: 1000 },
    );
    expect(report.results.filter((r) => r.status === "repaired")).toHaveLength(25);
    const budgetSkipped = report.results.filter(
      (r) => r.status === "skipped" && /budget exhausted/.test(r.error ?? ""),
    );
    expect(budgetSkipped).toHaveLength(5);
    expect(cliMocks.run).toHaveBeenCalledTimes(1);
  });

  test("the per-item fallback loop honors signal.abort() and keeps partial results", async () => {
    const ids = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    const controller = new AbortController();
    let calls = 0;
    cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
      calls += 1;
      await deleteFromStore(args.slice(3));
      if (calls === 1) controller.abort();
      return { stdout: "Cleaned", stderr: "" };
    });
    // Batch settles nothing -> every target falls back to per-item deleteNative.
    vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockResolvedValue(new Map());
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ids },
      { ...deps, signal: controller.signal },
    );
    // The first fallback item executed; the loop stopped before the rest.
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ targetId: ids[0], status: "repaired" });
  });

  test("a mock getAdapter never invokes the real deleteBrainOrphanBatch disk path", async () => {
    const id = uuid(1);
    await makeSummaryDb([]);
    const dir = await makeBrainDir(id);
    const deleteNative = vi.fn(async (_target: NativeTarget) => "deleted" as const);
    const mockAdapter: ProviderLifecycleAdapter = {
      id: "antigravity",
      matches: (provider) => provider === "antigravity",
      capabilities: { hardDelete: true, detectEphemeral: true },
      extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
      deleteNative,
      deleteNativeBatch: vi.fn(async () => new Map()),
      scanEphemeralOrphans: async () => ({
        items: [{ provider: "antigravity", nativeSessionId: id, reason: "brain_orphan", detail: null }],
        warnings: [],
      }),
    };
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [id] },
      { ...deps, adapters: [mockAdapter], getAdapter: (provider) => (mockAdapter.matches(provider) ? mockAdapter : null) },
    );
    // brain routed to the per-item MOCK deleteNative (marker preserved); the
    // real shared-SQLite batch disk path was never touched.
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect((deleteNative.mock.calls[0]![0].record.metadata as Record<string, unknown>)?.cleanupOrphanReason).toBe("brain_orphan");
    await expect(stat(dir)).resolves.toBeDefined();
    expect(report.results[0]).toMatchObject({ targetId: id, status: "repaired" });
  });
});
