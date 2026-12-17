import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import type { RunCommand } from "../run-command";
import { antigravityAdapter, directoryStaleness } from "./antigravity";
import { ownershipOfIds } from "./registry";
import type { NativeTarget } from "./types";

// Fix-ASC-Timeout: wrap ONLY `rm` with a recording spy (delegating to the real
// implementation) so the brain-orphan delete's Windows handle-retry options
// can be asserted; every other fs/promises export stays real.
const fsMocks = vi.hoisted(() => ({ rm: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsMocks.rm.mockImplementation(actual.rm);
  return { ...actual, rm: fsMocks.rm };
});

const UUID = "123e4567-e89b-42d3-a456-426614174000";

let root: string;
let cwd: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "paseo-agy-"));
  cwd = path.join(root, "project");
  await mkdir(cwd, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function recordWith(sessionId: string, provider = "antigravity"): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider,
    cwd,
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: { provider, sessionId },
  };
}

function targetFor(record: ArchivedAgentRecord): NativeTarget {
  return { record, nativeSessionId: antigravityAdapter.extractNativeSessionId(record) };
}

function recordingRunCommand(outcome: { stdout: string; stderr: string } | Error) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runCommand: RunCommand = async (command, args) => {
    calls.push({ command, args });
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { calls, runCommand };
}

// node:sqlite is loaded through an indirect dynamic import because the repo's
// @types/node predates it; the fixture database is created in a temp directory.
interface FixtureDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}
async function openFixtureDb(dbPath: string): Promise<FixtureDb> {
  const specifier: string = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as {
    DatabaseSync: new (path: string) => FixtureDb;
  };
  return new DatabaseSync(dbPath);
}

describe("antigravityAdapter", () => {
  test("matches antigravity only (the legacy antigravity-forms alias was retired)", () => {
    expect(antigravityAdapter.matches("antigravity")).toBe(true);
    expect(antigravityAdapter.matches("antigravity-forms")).toBe(false);
    expect(antigravityAdapter.matches("codex")).toBe(false);
    expect(antigravityAdapter.capabilities).toEqual({
      hardDelete: true,
      detectEphemeral: true,
    });
  });

  test("deletes through agy conversations clean with --yes", async () => {
    const { calls, runCommand } = recordingRunCommand({ stdout: "Cleaned 1 conversation", stderr: "" });
    const result = await antigravityAdapter.deleteNative(targetFor(recordWith(UUID)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("deleted");
    expect(calls).toHaveLength(1);
    expect(path.basename(calls[0]!.command)).toMatch(/^agy(\.cmd|\.exe)?$/);
    expect(calls[0]!.args).toEqual(["conversations", "clean", "--yes", UUID]);
  });

  test("treats 'not found' output as missing", async () => {
    const { runCommand } = recordingRunCommand({ stdout: "Conversation not found", stderr: "" });
    const result = await antigravityAdapter.deleteNative(targetFor(recordWith(UUID)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("missing");
  });

  test("treats a missing-session error as missing", async () => {
    const { runCommand } = recordingRunCommand(new Error("Session not found"));
    const result = await antigravityAdapter.deleteNative(targetFor(recordWith(UUID)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("missing");
  });

  test("refuses to treat a flag-order error as missing", async () => {
    const { runCommand } = recordingRunCommand(
      new Error('Error: conversation "--yes" not found'),
    );
    await expect(
      antigravityAdapter.deleteNative(targetFor(recordWith(UUID)), { runCommand, env: {} }),
    ).rejects.toThrow(/--yes/);
  });

  test("retries once after a transient lock then succeeds", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    let attempt = 0;
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      attempt++;
      if (attempt === 1) throw new Error("database is locked");
      return { stdout: "", stderr: "" };
    };
    const result = await antigravityAdapter.deleteNative(targetFor(recordWith(UUID)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("deleted");
    expect(calls).toHaveLength(2);
  });

  test("gives up after a bounded number of lock retries", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      throw new Error("database is locked");
    };
    await expect(
      antigravityAdapter.deleteNative(targetFor(recordWith(UUID)), { runCommand, env: {} }),
    ).rejects.toThrow(/locked/);
    expect(calls).toHaveLength(4);
  });

  test.each(["../evil", "not-a-uuid", "--yes"])(
    "refuses unsafe id %s before calling the CLI",
    async (badId) => {
      const calls: Array<{ command: string; args: string[] }> = [];
      const runCommand: RunCommand = async (command, args) => {
        calls.push({ command, args });
        return { stdout: "", stderr: "" };
      };
      await expect(
        antigravityAdapter.deleteNative(targetFor(recordWith(badId)), { runCommand, env: {} }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  test("unwraps the plugin envelope to the UUID before deleting", async () => {
    const envelope = `plugin:{"version":1,"data":{"sessionId":"${UUID}"}}`;
    const record = recordWith(envelope);
    expect(antigravityAdapter.extractNativeSessionId(record)).toBe(UUID);
    const { calls, runCommand } = recordingRunCommand({ stdout: "", stderr: "" });
    const result = await antigravityAdapter.deleteNative(targetFor(record), { runCommand, env: {} });
    expect(result).toBe("deleted");
    expect(calls[0]!.args).toEqual(["conversations", "clean", "--yes", UUID]);
  });

  test("scan reports zero-step conversations not owned by Paseo", async () => {
    const dbDir = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(dbDir, { recursive: true });
    const db = await openFixtureDb(path.join(dbDir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
    const insert = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)",
    );
    const zeroOwned = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const zeroOrphan = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const nonZero = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    insert.run(zeroOwned, 0);
    insert.run(zeroOrphan, 0);
    insert.run(nonZero, 3);
    db.close();

    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([zeroOwned]),
    });
    expect(result).toEqual({
      items: [
        {
          provider: "antigravity",
          nativeSessionId: zeroOrphan,
          reason: "zero_step_conversation",
          detail: null,
        },
      ],
      warnings: [],
    });
  });

  test("scan ignores SQLite tombstone rows whose conversation file is already deleted", async () => {
    const dbDir = path.join(root, ".gemini", "antigravity-cli");
    const convDir = path.join(dbDir, "conversations");
    await mkdir(convDir, { recursive: true });
    const db = await openFixtureDb(path.join(dbDir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
    const insert = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)",
    );
    const realOrphan = "11111111-1111-4111-8111-111111111111";
    const tombstone = "22222222-2222-4222-8222-222222222222";
    await writeFile(path.join(convDir, `${realOrphan}.db`), "");
    insert.run(realOrphan, 0);
    insert.run(tombstone, 0);
    db.close();

    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result).toEqual({
      items: [
        {
          provider: "antigravity",
          nativeSessionId: realOrphan,
          reason: "zero_step_conversation",
          detail: null,
        },
      ],
      warnings: [],
    });
  });

  test("scan returns a clean empty result when the database is missing", async () => {
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result).toEqual({ items: [], warnings: [] });
  });

  test("an existing but corrupt database surfaces a warning instead of silence", async () => {
    const dbDir = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(dbDir, { recursive: true });
    await writeFile(path.join(dbDir, "conversation_summaries.db"), "this is not a sqlite file");
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("antigravity conversation scan failed");
  });

  test("an existing database with a changed schema surfaces a warning", async () => {
    const dbDir = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(dbDir, { recursive: true });
    const db = await openFixtureDb(path.join(dbDir, "conversation_summaries.db"));
    db.exec("CREATE TABLE unrelated_table (x TEXT)");
    db.close();
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("antigravity conversation scan failed");
  });
});

/**
 * CL-F4: brain_orphan / jetbox_tmp_orphan — strictly manual-only orphan
 * classes. Every fixture lives in the temp root; the real ~/.gemini is never
 * touched. Staleness is produced with explicit utimes (8 days old).
 */
const STALE_DATE = () => new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
const OTHER_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function agyBase(home: string): string {
  return path.join(home, ".gemini", "antigravity-cli");
}

async function makeSummaryDb(home: string, rows: Array<[string, number]> = []): Promise<void> {
  const base = agyBase(home);
  await mkdir(base, { recursive: true });
  const db = await openFixtureDb(path.join(base, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
  const insert = db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)",
  );
  for (const [id, steps] of rows) insert.run(id, steps);
  db.close();
}

async function makeBrainDir(
  home: string,
  id: string,
  options: { recentFile?: boolean } = {},
): Promise<string> {
  const dir = path.join(agyBase(home), "brain", id);
  await mkdir(path.join(dir, ".user_uploaded"), { recursive: true });
  await writeFile(path.join(dir, ".user_uploaded", "upload.bin"), "user-data");
  await writeFile(path.join(dir, "scratch-note.txt"), "note");
  const old = STALE_DATE();
  await utimes(path.join(dir, ".user_uploaded", "upload.bin"), old, old);
  await utimes(path.join(dir, "scratch-note.txt"), old, old);
  if (options.recentFile) {
    await writeFile(path.join(dir, "fresh.txt"), "fresh");
  }
  await utimes(path.join(dir, ".user_uploaded"), old, old);
  await utimes(dir, old, old);
  return dir;
}

async function makeJetboxTmp(home: string, id: string, stale = true): Promise<string> {
  const base = agyBase(home);
  await mkdir(base, { recursive: true });
  const file = path.join(base, `jetbox_summaries_proto.pb.${id}.tmp`);
  await writeFile(file, "proto-bytes");
  if (stale) {
    const old = STALE_DATE();
    await utimes(file, old, old);
  }
  return file;
}

function orphanTarget(id: string, reason: "brain_orphan" | "jetbox_tmp_orphan"): NativeTarget {
  const record = { ...recordWith(id), metadata: { cleanupOrphanReason: reason } };
  return { record, nativeSessionId: id };
}

describe("antigravity brain/jetbox orphan scan (CL-F4)", () => {
  test("reports a stale brain orphan with no summary row and no conversation files", async () => {
    await makeSummaryDb(root, [[OTHER_UUID, 3]]);
    const dir = await makeBrainDir(root, UUID);
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([
      {
        provider: "antigravity",
        nativeSessionId: UUID,
        reason: "brain_orphan",
        detail: expect.stringContaining("2 files"),
      },
    ]);
    expect(result.warnings).toEqual([]);
    // Read-only: the brain directory is untouched by the scan.
    await expect(stat(path.join(dir, "scratch-note.txt"))).resolves.toBeDefined();
  });

  test("a brain directory WITH a summary row is never a brain orphan", async () => {
    await makeSummaryDb(root, [[UUID, 3]]);
    await makeBrainDir(root, UUID);
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
  });

  test("a brain directory with conversations/<id>.db present is skipped", async () => {
    await makeSummaryDb(root, []);
    await makeBrainDir(root, UUID);
    const convDir = path.join(agyBase(root), "conversations");
    await mkdir(convDir, { recursive: true });
    await writeFile(path.join(convDir, `${UUID}.db`), "");
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
  });

  test("an active-owned brain id is skipped", async () => {
    await makeSummaryDb(root, []);
    await makeBrainDir(root, UUID);
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([UUID]),
    });
    expect(result.items).toEqual([]);
  });

  test("ANY recent file inside the brain directory disqualifies the orphan", async () => {
    await makeSummaryDb(root, []);
    await makeBrainDir(root, UUID, { recentFile: true });
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
  });

  test("non-UUID brain directories are ignored", async () => {
    await makeSummaryDb(root, []);
    const dir = path.join(agyBase(root), "brain", "not-a-uuid");
    await mkdir(dir, { recursive: true });
    const old = STALE_DATE();
    await utimes(dir, old, old);
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
  });

  test("reports a stale jetbox tmp orphan; fresh and non-matching files are ignored", async () => {
    await makeSummaryDb(root, []);
    const staleFile = await makeJetboxTmp(root, UUID, true);
    const freshId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await makeJetboxTmp(root, freshId, false);
    await writeFile(path.join(agyBase(root), "jetbox_summaries_proto.pb"), "main");
    await writeFile(path.join(agyBase(root), "unrelated.tmp"), "x");
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      home: root,
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([
      {
        provider: "antigravity",
        nativeSessionId: UUID,
        reason: "jetbox_tmp_orphan",
        detail: expect.stringContaining(`jetbox_summaries_proto.pb.${UUID}.tmp`),
      },
    ]);
    // Read-only scan: the tmp file is still on disk.
    await expect(stat(staleFile)).resolves.toBeDefined();
  });
});

describe("antigravity brain/jetbox manual repair (CL-F4)", () => {
  test("brain repair re-verifies the signature, removes the directory and never calls the CLI", async () => {
    await makeSummaryDb(root, [[OTHER_UUID, 3]]);
    const dir = await makeBrainDir(root, UUID);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      return { stdout: "", stderr: "" };
    };
    const result = await antigravityAdapter.deleteNative(orphanTarget(UUID, "brain_orphan"), {
      home: root,
      runCommand,
      env: {},
    });
    expect(result).toBe("deleted");
    expect(calls).toEqual([]);
    await expect(stat(dir)).rejects.toThrow(); // really gone from disk
  });

  test("brain repair refuses when a summary row reappeared (fail-closed)", async () => {
    await makeSummaryDb(root, [[UUID, 0]]);
    const dir = await makeBrainDir(root, UUID);
    await expect(
      antigravityAdapter.deleteNative(orphanTarget(UUID, "brain_orphan"), { home: root, env: {} }),
    ).rejects.toThrow(/summary row reappeared/);
    await expect(stat(dir)).resolves.toBeDefined(); // nothing was deleted
  });

  test("brain repair refuses when conversation files reappeared", async () => {
    await makeSummaryDb(root, []);
    await makeBrainDir(root, UUID);
    const convDir = path.join(agyBase(root), "conversations");
    await mkdir(convDir, { recursive: true });
    await writeFile(path.join(convDir, `${UUID}.pb`), "");
    await expect(
      antigravityAdapter.deleteNative(orphanTarget(UUID, "brain_orphan"), { home: root, env: {} }),
    ).rejects.toThrow(/conversation files reappeared/);
  });

  test("brain repair refuses when recent activity appeared", async () => {
    await makeSummaryDb(root, []);
    const dir = await makeBrainDir(root, UUID);
    await writeFile(path.join(dir, "fresh.txt"), "fresh");
    await expect(
      antigravityAdapter.deleteNative(orphanTarget(UUID, "brain_orphan"), { home: root, env: {} }),
    ).rejects.toThrow(/recent activity/);
  });

  test("brain repair reports missing when the directory is already gone", async () => {
    await makeSummaryDb(root, []);
    const result = await antigravityAdapter.deleteNative(orphanTarget(UUID, "brain_orphan"), {
      home: root,
      env: {},
    });
    expect(result).toBe("missing");
  });

  test("jetbox repair removes the stale tmp file, verifies, and never calls the CLI", async () => {
    await makeSummaryDb(root, []);
    const file = await makeJetboxTmp(root, UUID, true);
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      return { stdout: "", stderr: "" };
    };
    const result = await antigravityAdapter.deleteNative(orphanTarget(UUID, "jetbox_tmp_orphan"), {
      home: root,
      runCommand,
      env: {},
    });
    expect(result).toBe("deleted");
    expect(calls).toEqual([]);
    await expect(stat(file)).rejects.toThrow(); // really gone from disk
  });

  test("jetbox repair refuses a fresh file and reports missing when gone", async () => {
    await makeSummaryDb(root, []);
    await makeJetboxTmp(root, UUID, false);
    await expect(
      antigravityAdapter.deleteNative(orphanTarget(UUID, "jetbox_tmp_orphan"), { home: root, env: {} }),
    ).rejects.toThrow(/recent activity/);

    const freshId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const result = await antigravityAdapter.deleteNative(orphanTarget(freshId, "jetbox_tmp_orphan"), {
      home: root,
      env: {},
    });
    expect(result).toBe("missing");
  });
});

/**
 * Fix-ASC-Timeout: directoryStaleness short-circuits on the FIRST recent entry
 * when a stale cutoff is supplied, so a disqualified brain candidate no longer
 * costs a full recursive lstat of thousands of files. A qualifying (fully
 * stale) directory is still walked completely with exact aggregates.
 */
const STALE_CUTOFF_MS = () => Date.now() - 7 * 24 * 60 * 60 * 1000;

describe("directoryStaleness short-circuit (Fix-ASC-Timeout)", () => {
  test("a recent directory mtime short-circuits before ANY descendant is visited", async () => {
    const dir = path.join(root, "brain-candidate");
    await mkdir(path.join(dir, "deep", "nested"), { recursive: true });
    for (let index = 0; index < 30; index += 1) {
      await writeFile(path.join(dir, "deep", "nested", `file-${index}.txt`), "x");
    }
    const old = STALE_DATE();
    await utimes(path.join(dir, "deep", "nested"), old, old);
    await utimes(path.join(dir, "deep"), old, old);
    // The directory ITSELF is recent: the walk must stop before readdir.
    const stale = await directoryStaleness(dir, STALE_CUTOFF_MS());
    expect(stale.maxMs).toBeGreaterThan(STALE_CUTOFF_MS());
    expect(stale.files).toBe(0);
    expect(stale.bytes).toBe(0);
  });

  test("a recent child stops the walk before unrelated deep subtrees are counted", async () => {
    const dir = path.join(root, "brain-candidate");
    await mkdir(path.join(dir, "zzz-deep", "nested"), { recursive: true });
    for (let index = 0; index < 50; index += 1) {
      await writeFile(path.join(dir, "zzz-deep", "nested", `file-${index}.txt`), "x");
    }
    await writeFile(path.join(dir, "aaa-recent.txt"), "fresh");
    const old = STALE_DATE();
    await utimes(path.join(dir, "zzz-deep", "nested"), old, old);
    await utimes(path.join(dir, "zzz-deep"), old, old);
    await utimes(dir, old, old);

    const stale = await directoryStaleness(dir, STALE_CUTOFF_MS());
    expect(stale.maxMs).toBeGreaterThan(STALE_CUTOFF_MS());
    // Without the short-circuit all 51 files would be counted; with it the
    // recent file disqualifies the candidate and the walk stops (on NTFS the
    // alphabetically-first recent file stops it before the 50 deep files).
    expect(stale.files).toBeLessThanOrEqual(50);
  });

  test("a fully stale directory is still walked completely with exact aggregates", async () => {
    await makeSummaryDb(root, []);
    const dir = await makeBrainDir(root, UUID);
    const stale = await directoryStaleness(dir, STALE_CUTOFF_MS());
    expect(stale.files).toBe(2);
    expect(stale.bytes).toBe("user-data".length + "note".length);
    expect(stale.maxMs).toBeLessThanOrEqual(STALE_CUTOFF_MS());
  });

  test("without a cutoff the legacy full-walk behavior is unchanged", async () => {
    const dir = path.join(root, "brain-candidate");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "fresh.txt"), "fresh");
    const stale = await directoryStaleness(dir);
    expect(stale.files).toBe(1);
    expect(stale.maxMs).toBeGreaterThan(STALE_CUTOFF_MS());
  });
});

describe("brain orphan rm handle retries (Fix-ASC-Timeout)", () => {
  test("deleteBrainOrphan passes bounded Windows handle-retry options to rm", async () => {
    await makeSummaryDb(root, [[OTHER_UUID, 3]]);
    const dir = await makeBrainDir(root, UUID);
    fsMocks.rm.mockClear();
    const result = await antigravityAdapter.deleteNative(orphanTarget(UUID, "brain_orphan"), {
      home: root,
      env: {},
    });
    expect(result).toBe("deleted");
    expect(fsMocks.rm).toHaveBeenCalledWith(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
    // The post-delete disk verification still runs: the directory is gone.
    await expect(stat(dir)).rejects.toThrow();
  });
});
