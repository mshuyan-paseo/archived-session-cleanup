/**
 * Fix-ASC-Speedup §1/§2: Antigravity batch CLI + shared-SQLite brain deletes.
 *
 * All fixtures live in a mkdtemp sandbox home; the CLI is a mocked runCommand
 * (never a real spawn) and the SQLite store is a temporary node:sqlite fixture.
 * openReadOnlySqlite is wrapped with a counting spy delegating to the real
 * implementation; node:fs/promises `rm` is wrapped so bounded concurrency and
 * mid-batch cancellation can be probed deterministically.
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { RunCommand } from "../run-command";
import {
  ANTIGRAVITY_CLI_BATCH_SIZE,
  antigravityAdapter,
  BRAIN_DELETE_CONCURRENCY,
  deleteBrainOrphanBatch,
  directoryStaleness,
  verifyBrainOrphanBatchSummary,
  type BrainBatchItemResult,
} from "./antigravity";
import type { NativeTarget } from "./types";

// --- counting spy over the shared read-only SQLite open ---------------------
const sqliteMocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sqlite")>();
  sqliteMocks.open.mockImplementation(actual.openReadOnlySqlite);
  return { ...actual, openReadOnlySqlite: sqliteMocks.open };
});

// --- rm wrapper for concurrency / cancellation probes -----------------------
const fsMocks = vi.hoisted(() => ({
  realRm: null as unknown as typeof rm,
  rmImpl: null as null | ((...args: Parameters<typeof rm>) => Promise<unknown>),
  active: 0,
  maxActive: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsMocks.realRm = actual.rm;
  const rmSpy = vi.fn(async (...args: Parameters<typeof rm>) => {
    if (fsMocks.rmImpl) return fsMocks.rmImpl(...args);
    return actual.rm(...args);
  });
  return { ...actual, rm: rmSpy };
});

let home: string;

function uuid(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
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

async function makeBrainDir(id: string, options: { recentFile?: boolean } = {}): Promise<string> {
  const dir = path.join(agyBase(), "brain", id);
  await mkdir(path.join(dir, ".user_uploaded"), { recursive: true });
  await writeFile(path.join(dir, ".user_uploaded", "upload.bin"), "user-data");
  await writeFile(path.join(dir, "scratch-note.txt"), "note");
  const old = STALE_DATE();
  await utimes(path.join(dir, ".user_uploaded", "upload.bin"), old, old);
  await utimes(path.join(dir, "scratch-note.txt"), old, old);
  if (options.recentFile) await writeFile(path.join(dir, "fresh.txt"), "fresh");
  await utimes(path.join(dir, ".user_uploaded"), old, old);
  await utimes(dir, old, old);
  return dir;
}

async function makeJetboxTmp(id: string): Promise<string> {
  const base = agyBase();
  await mkdir(base, { recursive: true });
  const file = path.join(base, `jetbox_summaries_proto.pb.${id}.tmp`);
  await writeFile(file, "proto-bytes");
  const old = STALE_DATE();
  await utimes(file, old, old);
  return file;
}

/** Simulate the CLI's effect: remove summary rows + conversation files. */
async function deleteFromStore(ids: readonly string[]): Promise<void> {
  const base = agyBase();
  const db = await openFixtureDb(path.join(base, "conversation_summaries.db"));
  const del = db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?");
  for (const id of ids) del.run(id);
  db.close();
  for (const id of ids) {
    await rm(path.join(base, "conversations", `${id}.db`), { force: true });
    await rm(path.join(base, "conversations", `${id}.pb`), { force: true });
  }
}

function targetFor(id: string, reason?: "brain_orphan" | "jetbox_tmp_orphan"): NativeTarget {
  return {
    record: {
      id: `ephemeral-${id}`,
      provider: "antigravity",
      cwd: home,
      archivedAt: null,
      persistence: { provider: "antigravity", sessionId: id },
      metadata: reason ? { cleanupOrphanReason: reason } : null,
    },
    nativeSessionId: id,
  };
}

/** args = ["conversations","clean","--yes", ...ids] */
function idsOfArgs(args: string[]): string[] {
  return args.slice(3);
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-agy-speedup-"));
  sqliteMocks.open.mockClear();
  fsMocks.rmImpl = null;
  fsMocks.active = 0;
  fsMocks.maxActive = 0;
});

afterEach(async () => {
  fsMocks.rmImpl = null;
  await rm(home, { recursive: true, force: true });
});

describe("deleteNativeBatch: regular / zero-step CLI batching", () => {
  test("success path issues exactly ONE batch CLI call for all existing ids", async () => {
    const ids = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      await deleteFromStore(idsOfArgs(args));
      return { stdout: `Cleaned ${idsOfArgs(args).length} conversations`, stderr: "" };
    };
    const out = await antigravityAdapter.deleteNativeBatch!(ids.map((id) => targetFor(id)), {
      home,
      env: {},
      runCommand,
    });
    expect(calls).toHaveLength(1);
    expect(idsOfArgs(calls[0]!)).toEqual(ids);
    expect(out.get(ids[0]!)).toBe("deleted");
    expect(out.get(ids[1]!)).toBe("deleted");
    expect(out.get(ids[2]!)).toBe("deleted");
  });

  test("pre-check marks already-absent ids missing without sending them to the CLI", async () => {
    const present = uuid(1);
    const absent = [uuid(2), uuid(3)];
    await makeSummaryDb([[present, 0]]);
    await makeConversationFile(present);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      await deleteFromStore(idsOfArgs(args));
      return { stdout: "Cleaned 1 conversation", stderr: "" };
    };
    const out = await antigravityAdapter.deleteNativeBatch!(
      [present, ...absent].map((id) => targetFor(id)),
      { home, env: {}, runCommand },
    );
    expect(calls).toHaveLength(1);
    expect(idsOfArgs(calls[0]!)).toEqual([present]);
    expect(out.get(present)).toBe("deleted");
    expect(out.get(absent[0]!)).toBe("missing");
    expect(out.get(absent[1]!)).toBe("missing");
  });

  test("M2: a residual id the batch failed to remove is left unsettled for the caller's live-rechecked fallback", async () => {
    const ids = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      const batchIds = idsOfArgs(args);
      // The batch only removes the FIRST id; the rest stay residual.
      await deleteFromStore(batchIds.length > 1 ? [batchIds[0]!] : batchIds);
      return { stdout: "Cleaned", stderr: "" };
    };
    const out = await antigravityAdapter.deleteNativeBatch!(ids.map((id) => targetFor(id)), {
      home,
      env: {},
      runCommand,
    });
    // Dispatch 137-A M2: ONLY the batch call runs. The adapter never physically
    // deletes in an internal fallback — residual ids stay UNSETTLED so the
    // caller's single-source live re-check runs immediately before the fallback
    // delete (a late sharer during the batch window must be refused).
    expect(calls).toHaveLength(1);
    expect(idsOfArgs(calls[0]!)).toEqual(ids);
    expect(out.get(ids[0]!)).toBe("deleted");
    expect(out.get(ids[1]!)).toBeUndefined();
    expect(out.get(ids[2]!)).toBeUndefined();
  });

  test("M2: a batch CLI error / lock conflict leaves every target unsettled for the caller's live-rechecked fallback", async () => {
    const ids = [uuid(1), uuid(2), uuid(3)];
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      const batchIds = idsOfArgs(args);
      if (batchIds.length > 1) throw new Error("database is locked");
      await deleteFromStore(batchIds);
      return { stdout: "Cleaned", stderr: "" };
    };
    const out = await antigravityAdapter.deleteNativeBatch!(ids.map((id) => targetFor(id)), {
      home,
      env: {},
      runCommand,
    });
    // Dispatch 137-A M2: the failed batch settles nothing; no per-item CLI call
    // happens inside the adapter. The caller re-checks live, then deletes.
    expect(calls).toHaveLength(1);
    expect(idsOfArgs(calls[0]!)).toEqual(ids);
    for (const id of ids) expect(out.get(id)).toBeUndefined();
  });

  test("slices into batches of at most ANTIGRAVITY_CLI_BATCH_SIZE (25)", async () => {
    expect(ANTIGRAVITY_CLI_BATCH_SIZE).toBe(25);
    const ids = Array.from({ length: 30 }, (_, index) => uuid(index + 1));
    await makeSummaryDb(ids.map((id) => [id, 0] as [string, number]));
    for (const id of ids) await makeConversationFile(id);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      await deleteFromStore(idsOfArgs(args));
      return { stdout: "Cleaned", stderr: "" };
    };
    const out = await antigravityAdapter.deleteNativeBatch!(ids.map((id) => targetFor(id)), {
      home,
      env: {},
      runCommand,
    });
    expect(calls).toHaveLength(2);
    expect(idsOfArgs(calls[0]!)).toHaveLength(25);
    expect(idsOfArgs(calls[1]!)).toHaveLength(5);
    for (const id of ids) expect(out.get(id)).toBe("deleted");
  });
});

describe("deleteNativeBatch: manual-only isolation (CL-F4)", () => {
  test("brain_orphan / jetbox_tmp_orphan never enter the CLI batch (guarded per-item rm)", async () => {
    const regular = uuid(1);
    const brain = uuid(2);
    const jetbox = uuid(3);
    await makeSummaryDb([[regular, 0]]);
    await makeConversationFile(regular);
    const brainDir = await makeBrainDir(brain);
    const jetboxFile = await makeJetboxTmp(jetbox);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      await deleteFromStore(idsOfArgs(args));
      return { stdout: "Cleaned", stderr: "" };
    };
    const out = await antigravityAdapter.deleteNativeBatch!(
      [targetFor(regular), targetFor(brain, "brain_orphan"), targetFor(jetbox, "jetbox_tmp_orphan")],
      { home, env: {}, runCommand },
    );
    // Only the regular id reaches the CLI; brain/jetbox are isolated.
    expect(calls).toHaveLength(1);
    expect(idsOfArgs(calls[0]!)).toEqual([regular]);
    expect(out.get(regular)).toBe("deleted");
    expect(out.get(brain)).toBe("deleted");
    expect(out.get(jetbox)).toBe("deleted");
    await expect(stat(brainDir)).rejects.toThrow();
    await expect(stat(jetboxFile)).rejects.toThrow();
  });
});

describe("deleteBrainOrphanBatch: shared read-only SQLite + bounded concurrency", () => {
  test("opens openReadOnlySqlite exactly ONCE for the whole batch", async () => {
    const ids = Array.from({ length: 5 }, (_, index) => uuid(index + 1));
    await makeSummaryDb([]);
    for (const id of ids) await makeBrainDir(id);
    sqliteMocks.open.mockClear();
    const results: BrainBatchItemResult[] = [];
    await deleteBrainOrphanBatch(ids, { home, env: {} }, { onResult: (r) => { results.push(r); } });
    expect(sqliteMocks.open).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.status === "deleted")).toBe(true);
    for (const id of ids) await expect(stat(path.join(agyBase(), "brain", id))).rejects.toThrow();
  });

  test("a missing / unavailable store fail-closes the ENTIRE batch (no delete, no onResult)", async () => {
    const ids = [uuid(1), uuid(2)];
    // No conversation_summaries.db at all.
    const dirs = await Promise.all(ids.map((id) => makeBrainDir(id)));
    const results: BrainBatchItemResult[] = [];
    await expect(
      deleteBrainOrphanBatch(ids, { home, env: {} }, { onResult: (r) => { results.push(r); } }),
    ).rejects.toThrow(/fail-closed/);
    expect(results).toHaveLength(0);
    for (const dir of dirs) await expect(stat(dir)).resolves.toBeDefined();
  });

  test("a reappeared summary row fail-closes the ENTIRE batch", async () => {
    const ids = [uuid(1), uuid(2)];
    await makeSummaryDb([[ids[0]!, 3]]); // row reappeared for the first id
    await Promise.all(ids.map((id) => makeBrainDir(id)));
    const results: BrainBatchItemResult[] = [];
    await expect(
      deleteBrainOrphanBatch(ids, { home, env: {} }, { onResult: (r) => { results.push(r); } }),
    ).rejects.toThrow(/summary row reappeared/);
    expect(results).toHaveLength(0);
  });

  test("verifyBrainOrphanBatchSummary alone fail-closes on a missing store", async () => {
    await expect(verifyBrainOrphanBatchSummary([uuid(1)], { home, env: {} })).rejects.toThrow(/fail-closed/);
  });

  test("bounded concurrency never exceeds BRAIN_DELETE_CONCURRENCY (4)", async () => {
    expect(BRAIN_DELETE_CONCURRENCY).toBe(4);
    const ids = Array.from({ length: 12 }, (_, index) => uuid(index + 1));
    await makeSummaryDb([]);
    for (const id of ids) await makeBrainDir(id);
    fsMocks.active = 0;
    fsMocks.maxActive = 0;
    fsMocks.rmImpl = async (...args) => {
      fsMocks.active += 1;
      fsMocks.maxActive = Math.max(fsMocks.maxActive, fsMocks.active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await fsMocks.realRm(...args);
      } finally {
        fsMocks.active -= 1;
      }
    };
    const results: BrainBatchItemResult[] = [];
    await deleteBrainOrphanBatch(ids, { home, env: {} }, { onResult: (r) => { results.push(r); } });
    expect(results).toHaveLength(12);
    expect(fsMocks.maxActive).toBeLessThanOrEqual(BRAIN_DELETE_CONCURRENCY);
    expect(fsMocks.maxActive).toBe(BRAIN_DELETE_CONCURRENCY); // parallelism actually used
  });

  test("mid-batch signal.abort stops further dispatch and preserves completed results", async () => {
    const ids = Array.from({ length: 8 }, (_, index) => uuid(index + 1));
    await makeSummaryDb([]);
    for (const id of ids) await makeBrainDir(id);
    const gate = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => { resolve = res; });
      return { promise, resolve };
    })();
    fsMocks.active = 0;
    fsMocks.rmImpl = async (...args) => {
      fsMocks.active += 1;
      await gate.promise; // hold every delete until the test releases it
      try {
        return await fsMocks.realRm(...args);
      } finally {
        fsMocks.active -= 1;
      }
    };
    const controller = new AbortController();
    const results: BrainBatchItemResult[] = [];
    const running = deleteBrainOrphanBatch(ids, { home, env: {} }, {
      signal: controller.signal,
      onResult: (r) => { results.push(r); },
    });
    // Wait until the initial 4 workers are dispatched and blocked at rm.
    const deadline = Date.now() + 2000;
    while (fsMocks.active < BRAIN_DELETE_CONCURRENCY) {
      if (Date.now() > deadline) throw new Error("initial workers never dispatched");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort(); // cancel BEFORE any item completes
    gate.resolve();
    await running;
    // Only the 4 already-dispatched items finish; the remaining 4 are never dispatched.
    expect(results).toHaveLength(BRAIN_DELETE_CONCURRENCY);
    expect([...results.map((r) => r.id)].sort()).toEqual([...ids.slice(0, BRAIN_DELETE_CONCURRENCY)].sort());
    expect(results.every((r) => r.status === "deleted")).toBe(true);
    for (const id of ids.slice(BRAIN_DELETE_CONCURRENCY)) {
      await expect(stat(path.join(agyBase(), "brain", id))).resolves.toBeDefined();
    }
  });
});

describe("directoryStaleness: chunked concurrent walk + recent short-circuit", () => {
  test("a recent file short-circuits so the files count stays far below the full tree", async () => {
    const dir = path.join(home, "brain-candidate");
    await mkdir(path.join(dir, "zzz-deep", "nested"), { recursive: true });
    for (let index = 0; index < 60; index += 1) {
      await writeFile(path.join(dir, "zzz-deep", "nested", `file-${index}.txt`), "x");
    }
    await writeFile(path.join(dir, "aaa-recent.txt"), "fresh");
    const old = STALE_DATE();
    await utimes(path.join(dir, "zzz-deep", "nested"), old, old);
    await utimes(path.join(dir, "zzz-deep"), old, old);
    await utimes(dir, old, old);
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const stale = await directoryStaleness(dir, cutoff);
    expect(stale.maxMs).toBeGreaterThan(cutoff);
    expect(stale.files).toBeLessThan(60); // deep subtree not fully counted
  });

  test("a fully stale directory is still walked completely with exact aggregates", async () => {
    const dir = await makeBrainDir(uuid(1));
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const stale = await directoryStaleness(dir, cutoff);
    expect(stale.files).toBe(2);
    expect(stale.bytes).toBe("user-data".length + "note".length);
    expect(stale.maxMs).toBeLessThanOrEqual(cutoff);
  });
});
