/**
 * Dispatch 100-A G1-01 / G1-02: execution-phase live re-verification on the
 * REAL Antigravity batch hard-delete paths (worst-case timing adversarial).
 *
 * G1-01: the collection-time layer-3 re-check is NOT enough — a sharer can
 * claim a confirmed target DURING the execution phase (brain batch runs for
 * minutes on large fixtures). These tests drive the REAL batch paths (real
 * antigravityAdapter with deleteNativeBatch, real deleteBrainOrphanBatch on a
 * sandbox disk, CLI intercepted at runProviderCommand) and inject a new live
 * sharer at the worst possible moment:
 *  - during the brain batch shared-SQLite verify (after collection ended);
 *  - during the last collection read (before the brain batch starts);
 *  - inside the batch CLI call itself (per-item fallback window).
 * The old code deletes the claimed target (red); the fix re-verifies
 * immediately before every batch / slice / fallback delete and refuses it
 * with the shared-session rejection (green).
 *
 * G1-02: a fail-closed brain batch refusal (locked store / reappeared summary
 * row) must settle the brain items per-item `failed` (sanitized) and CONTINUE
 * the CLI / per-item categories instead of aborting the whole repair RPC.
 *
 * Fixture pattern mirrors reconciler-speedup.test.ts: mkdtemp sandbox home,
 * node:sqlite fixture store, counting SQLite spy delegating to the real open.
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { antigravityAdapter } from "../adapters/antigravity";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import type { LiveListGuard } from "../live-list";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import type { PendingNativeCleanupStore } from "../state/pending-native-cleanup-store";
import type { DeletionAuditEntry } from "./audit-log";
import { runConsistencyRepair, type AuditDependencies } from "./reconciler";

// Intercept the CLI at the shared util boundary (never a real spawn).
const cliMocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../adapters/util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters/util")>();
  return { ...actual, runProviderCommand: cliMocks.run };
});

// Counting SQLite spy delegating to the real open; onOpen is the worst-case
// injection point (open #1 = scan, open #2 = brain batch shared verify).
const sqliteMocks = vi.hoisted(() => ({
  open: vi.fn(),
  actual: null as null | ((dbPath: string) => Promise<unknown>),
  onOpen: null as null | ((dbPath: string) => void | Promise<void>),
}));
vi.mock("../adapters/sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters/sqlite")>();
  sqliteMocks.actual = actual.openReadOnlySqlite;
  sqliteMocks.open.mockImplementation(async (dbPath: string) => {
    await sqliteMocks.onOpen?.(dbPath);
    return sqliteMocks.actual!(dbPath);
  });
  return { ...actual, openReadOnlySqlite: sqliteMocks.open };
});

let home: string;
let liveAgents: PaseoAgentRecord[];
let gateway: PaseoGateway;
let pendingStore: PendingNativeCleanupStore;
let appendAudit: Mock<(entry: DeletionAuditEntry) => Promise<void>>;
let deps: AuditDependencies;
let guardState: { seq: number; healthy: boolean };
let guard: LiveListGuard;
const paseo = {} as PaseoApi;

function uuid(n: number): string {
  return `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, "0")}`;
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
async function makeJetboxFile(id: string): Promise<string> {
  const base = agyBase();
  await mkdir(base, { recursive: true });
  const file = path.join(base, `jetbox_summaries_proto.pb.${id}.tmp`);
  await writeFile(file, "proto");
  const old = STALE_DATE();
  await utimes(file, old, old);
  return file;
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

/** A live Paseo agent claiming the native session (the worst-case sharer). */
function sharer(id: string, nativeSessionId: string): PaseoAgentRecord {
  return {
    id,
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: "ws-live",
    title: null,
    archivedAt: null,
    persistence: { provider: "antigravity", sessionId: nativeSessionId },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

/**
 * Inject at the brain batch shared-SQLite verify open (open #2): collection
 * has fully ended, the brain batch is executing, and the CLI slices have not
 * run yet — the exact worst-case window of G1-01.
 */
function injectOnBrainVerifyOpen(mutate: () => void | Promise<void>): void {
  let opens = 0;
  sqliteMocks.onOpen = async () => {
    opens += 1;
    if (opens === 2) await mutate();
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-recon-exec-guard-"));
  liveAgents = [];
  cliMocks.run.mockReset();
  sqliteMocks.open.mockClear();
  sqliteMocks.onOpen = null;
  appendAudit = vi.fn(async () => {});
  guardState = { seq: 0, healthy: true };
  guard = { getMutationSeq: () => guardState.seq, isHealthy: () => guardState.healthy };
  // One shared list mock for both gateway read routes: these tests prove the
  // reconciler's re-check TIMING; the connection routing itself is proven by
  // the gateway-level projectless suite.
  const list = vi.fn(async () => [...liveAgents]);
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

describe("G1-01: execution-phase live re-check on the REAL batch paths (worst-case timing)", () => {
  test("a sharer claiming a zero-step target DURING the brain batch is refused before the CLI slice", async () => {
    const [z1, z2, b1, b2] = [uuid(1), uuid(2), uuid(3), uuid(4)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    await makeBrainDir(b1);
    await makeBrainDir(b2);
    const calls = stubCli();
    injectOnBrainVerifyOpen(() => {
      liveAgents.push(sharer("late-sharer", z1));
      guardState.seq += 1; // the observation stream sees the create/update
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, z2, b1, b2] },
      { ...deps, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(z1)).toMatchObject({
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(byId.get(z2)).toMatchObject({ status: "repaired" });
    expect(byId.get(b1)).toMatchObject({ status: "repaired" });
    expect(byId.get(b2)).toMatchObject({ status: "repaired" });
    // The claimed target never reaches the CLI; only the still-safe id does.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(3)).toEqual([z2]);
    // The claimed target's native data survives on disk; the rest is cleaned.
    await expect(stat(path.join(agyBase(), "conversations", `${z1}.db`))).resolves.toBeDefined();
    await expect(stat(path.join(agyBase(), "conversations", `${z2}.db`))).rejects.toThrow();
    await expect(stat(path.join(agyBase(), "brain", b1))).rejects.toThrow();
    await expect(stat(path.join(agyBase(), "brain", b2))).rejects.toThrow();
    // The refusal is audited immediately with the real native identity.
    const refused = appendAudit.mock.calls.map((call) => call[0]).find((entry) => entry.targetId === z1);
    expect(refused).toMatchObject({ status: "skipped", nativeSessionId: z1 });
  });

  test("a sharer claiming a brain orphan after collection is excluded before the brain batch executes", async () => {
    const [z1, b1, b2] = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    await makeBrainDir(b1);
    await makeBrainDir(b2);
    const calls = stubCli();
    // No liveListGuard: every collection verify real-fetches (entry + 3 items).
    // The sharer lands DURING the last collection read, after its list was
    // computed — collection never sees it; only an execution-phase re-check can.
    let reads = 0;
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      reads += 1;
      const snapshot = [...liveAgents];
      if (reads === 4) liveAgents.push(sharer("late-brain-sharer", b1));
      return snapshot;
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, b1, b2] },
      deps,
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(b1)).toMatchObject({
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(byId.get(b2)).toMatchObject({ status: "repaired" });
    expect(byId.get(z1)).toMatchObject({ status: "repaired" });
    await expect(stat(path.join(agyBase(), "brain", b1))).resolves.toBeDefined();
    await expect(stat(path.join(agyBase(), "brain", b2))).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(3)).toEqual([z1]);
  });

  test("when every CLI slice target becomes shared mid-execution the CLI call is skipped entirely", async () => {
    const [z1, z2, b1] = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    await makeBrainDir(b1);
    const calls = stubCli();
    injectOnBrainVerifyOpen(() => {
      liveAgents.push(sharer("sharer-1", z1), sharer("sharer-2", z2));
      guardState.seq += 1;
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, z2, b1] },
      { ...deps, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(z1)).toMatchObject({ status: "skipped" });
    expect(byId.get(z2)).toMatchObject({ status: "skipped" });
    expect(byId.get(b1)).toMatchObject({ status: "repaired" });
    // Emptied slice: NO CLI call at all.
    expect(calls).toHaveLength(0);
    await expect(stat(path.join(agyBase(), "conversations", `${z1}.db`))).resolves.toBeDefined();
    await expect(stat(path.join(agyBase(), "conversations", `${z2}.db`))).resolves.toBeDefined();
    await expect(stat(path.join(agyBase(), "brain", b1))).rejects.toThrow();
  });

  test("the per-item CLI fallback re-verifies immediately before deleteNative", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    const calls = stubCli();
    // The batch call itself is the injection window: it settles nothing (empty
    // Map) so every target falls back to per-item deleteNative, and a sharer
    // appears while the batch runs.
    vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockImplementation(async () => {
      liveAgents.push(sharer("late-sharer", z1));
      guardState.seq += 1;
      return new Map();
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, z2] },
      { ...deps, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(z1)).toMatchObject({
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(byId.get(z2)).toMatchObject({ status: "repaired" });
    await expect(stat(path.join(agyBase(), "conversations", `${z1}.db`))).resolves.toBeDefined();
    await expect(stat(path.join(agyBase(), "conversations", `${z2}.db`))).rejects.toThrow();
    // Only the still-safe target reaches the fallback single-id CLI delete.
    expect(calls.map((args) => args.slice(3))).toEqual([[z2]]);
  });

  test("the jetbox per-item path re-verifies immediately before deletion", async () => {
    const [b1, j1] = [uuid(1), uuid(2)];
    await makeSummaryDb([]);
    await makeBrainDir(b1);
    const jetboxFile = await makeJetboxFile(j1);
    const calls = stubCli();
    injectOnBrainVerifyOpen(() => {
      liveAgents.push(sharer("late-jetbox-sharer", j1));
      guardState.seq += 1;
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [b1, j1] },
      { ...deps, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(j1)).toMatchObject({
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    });
    expect(byId.get(b1)).toMatchObject({ status: "repaired" });
    await expect(stat(jetboxFile)).resolves.toBeDefined();
    await expect(stat(path.join(agyBase(), "brain", b1))).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("G1-02: a fail-closed brain batch refusal settles per-item and continues the other categories", () => {
  test("a locked store during brain verify fails brain items closed (sanitized) and still cleans zero-step", async () => {
    const [z1, b1] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    await makeBrainDir(b1);
    const calls = stubCli();
    let opens = 0;
    sqliteMocks.onOpen = async () => {
      opens += 1;
      if (opens === 2) {
        throw new Error("database is locked: Bearer supersecrettoken1234567890abcdef");
      }
    };

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, b1] },
      { ...deps, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(b1)).toMatchObject({ status: "failed" });
    // The credential material never reaches the result row; the cap holds.
    expect(byId.get(b1)!.error).not.toContain("supersecrettoken1234567890abcdef");
    expect(byId.get(b1)!.error!.length).toBeLessThanOrEqual(500);
    // The CLI category still runs (symmetric with the CLI batch fallback).
    expect(byId.get(z1)).toMatchObject({ status: "repaired" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(3)).toEqual([z1]);
    // Fail-closed: the brain directory is untouched.
    await expect(stat(path.join(agyBase(), "brain", b1))).resolves.toBeDefined();
    const failedAudit = appendAudit.mock.calls.map((call) => call[0]).find((entry) => entry.targetId === b1);
    expect(failedAudit).toMatchObject({ status: "failed" });
    expect(failedAudit!.error).not.toContain("supersecrettoken1234567890abcdef");
  });

  test("a reappeared summary row refuses the brain batch per-item while CLI targets still run", async () => {
    const [z1, b1] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    await makeBrainDir(b1);
    const calls = stubCli();
    let opens = 0;
    sqliteMocks.onOpen = async () => {
      opens += 1;
      if (opens === 2) {
        // The summary row reappears AFTER collection (design-internal
        // fail-closed trigger of verifyBrainOrphanBatchSummary).
        const db = await openFixtureDb(path.join(agyBase(), "conversation_summaries.db"));
        db.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)").run(b1, 3);
        db.close();
      }
    };

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, b1] },
      { ...deps, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(b1)).toMatchObject({ status: "failed" });
    expect(byId.get(b1)!.error).toContain("fail-closed");
    expect(byId.get(z1)).toMatchObject({ status: "repaired" });
    expect(calls).toHaveLength(1);
    await expect(stat(path.join(agyBase(), "brain", b1))).resolves.toBeDefined();
  });
});

describe("G1-ASC-01: reconciler batch post-delete settle is never aborted", () => {
  test("G1-ASC-01: abort arriving during reconciler deleteNativeBatch still settles and audits already-deleted zero-step targets", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    const controller = new AbortController();
    const batchSpy = vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockImplementationOnce(async () => {
      await deleteFromStore([z1]);
      controller.abort();
      // z1 physically deleted; z2 unsettled (must NOT start a new fallback delete after abort).
      return new Map<string, "deleted" | "missing" | "unsupported">([[z1, "deleted"]]);
    });
    const calls = stubCli();

    try {
      const report = await runConsistencyRepair(
        { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, z2] },
        { ...deps, signal: controller.signal, liveListGuard: guard },
      );

      expect(batchSpy).toHaveBeenCalledTimes(1);
      const byId = new Map(report.results.map((result) => [result.targetId, result]));
      expect(byId.get(z1)).toMatchObject({ status: "repaired" });
      expect(appendAudit).toHaveBeenCalledWith(expect.objectContaining({ targetId: z1, status: "deleted" }));
      expect(byId.get(z2)).toBeUndefined();
      expect(calls).toHaveLength(0);
      await expect(stat(path.join(agyBase(), "conversations", `${z2}.db`))).resolves.toBeDefined();
    } finally {
      batchSpy.mockRestore();
    }
  });

  test("G1-ASC-01: budget exhaustion during reconciler deleteNativeBatch still settles already-deleted items and skips unsettled fallback", async () => {
    const [z1, z2] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0], [z2, 0]]);
    await makeConversationFile(z1);
    await makeConversationFile(z2);
    let clock = 0;
    const batchSpy = vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockImplementationOnce(async () => {
      await deleteFromStore([z1]);
      clock = 25_000;
      return new Map<string, "deleted" | "missing" | "unsupported">([[z1, "deleted"]]);
    });
    const calls = stubCli();

    try {
      const report = await runConsistencyRepair(
        { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1, z2] },
        { ...deps, now: () => new Date(clock), repairBudgetMs: 20_000, liveListGuard: guard },
      );

      const byId = new Map(report.results.map((result) => [result.targetId, result]));
      expect(byId.get(z1)).toMatchObject({ status: "repaired" });
      expect(appendAudit).toHaveBeenCalledWith(expect.objectContaining({ targetId: z1, status: "deleted" }));
      expect(byId.get(z2)).toMatchObject({ status: "skipped", error: expect.stringContaining("budget exhausted") });
      expect(calls).toHaveLength(0);
      await expect(stat(path.join(agyBase(), "conversations", `${z2}.db`))).resolves.toBeDefined();
    } finally {
      batchSpy.mockRestore();
    }
  });
});

describe("G1-ASC-04: slow scan never starves the first batch hard-delete target", () => {
  test("G1-ASC-04: slow snapshot with a single brain_orphan still executes the first target", async () => {
    const b1 = uuid(1);
    await makeSummaryDb([]);
    const dir = await makeBrainDir(b1);
    let clock = 0;
    (gateway.listLocalAgents as Mock).mockImplementationOnce(async () => {
      clock = 25_000; // snapshot alone consumes the entire 20s sync budget
      return [];
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [b1] },
      { ...deps, now: () => new Date(clock), repairBudgetMs: 20_000, liveListGuard: guard },
    );

    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ targetId: b1, status: "repaired" });
    await expect(stat(dir)).rejects.toThrow();
  });

  test("G1-ASC-04: slow snapshot with a single zero_step target still executes the first target", async () => {
    const z1 = uuid(1);
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    const calls = stubCli();
    let clock = 0;
    (gateway.listLocalAgents as Mock).mockImplementationOnce(async () => {
      clock = 25_000;
      return [];
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [z1] },
      { ...deps, now: () => new Date(clock), repairBudgetMs: 20_000, liveListGuard: guard },
    );

    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ targetId: z1, status: "repaired" });
    expect(calls).toHaveLength(1);
  });

  test("G1-ASC-04: slow snapshot with 1 brain_orphan + 1 zero_step executes the first and budget-skips the second", async () => {
    const [b1, z1] = [uuid(1), uuid(2)];
    await makeSummaryDb([[z1, 0]]);
    await makeConversationFile(z1);
    const dir = await makeBrainDir(b1);
    const calls = stubCli();
    let clock = 0;
    (gateway.listLocalAgents as Mock).mockImplementationOnce(async () => {
      clock = 25_000;
      return [];
    });

    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [b1, z1] },
      { ...deps, now: () => new Date(clock), repairBudgetMs: 20_000, liveListGuard: guard },
    );

    const byId = new Map(report.results.map((result) => [result.targetId, result]));
    expect(byId.get(b1)).toMatchObject({ status: "repaired" });
    expect(byId.get(z1)).toMatchObject({ status: "skipped", error: expect.stringContaining("budget exhausted") });
    await expect(stat(dir)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
