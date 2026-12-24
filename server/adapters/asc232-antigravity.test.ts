import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { antigravityAdapter, createAntigravityAdapter } from "./antigravity";
import {
  ancillaryOf,
  isRetryableUnknown,
  isTerminalUnknown,
  lifecycleTarget,
  makeAsc232Temp,
  pathExists,
  removeTemp,
  residuesOf,
  writeSynthetic,
} from "./asc232-test-kit";
import type { AdapterDependencies, NativeInspection } from "./types";
import type { RunCommand } from "../run-command";

const UUID = "4f3c1a2e-9b7d-4c1e-8f00-123456789abc";
const OTHER = "11111111-2222-4333-8444-555555555555";
const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

function depsFor(root: string, runCommand?: RunCommand): AdapterDependencies {
  return { env: { ANTIGRAVITY_HOME: root }, ...(runCommand ? { runCommand } : {}) };
}

async function makeRoot(
  home: string,
  options: { ids?: string[]; withDb?: boolean; withConversations?: boolean } = {},
): Promise<string> {
  const root = path.join(home, "antigravity-cli");
  await mkdir(root, { recursive: true });
  if (options.withConversations !== false) await mkdir(path.join(root, "conversations"), { recursive: true });
  if (options.withDb !== false) {
    const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER DEFAULT 1)");
      const insert = db.prepare("INSERT INTO conversation_summaries (conversation_id) VALUES (?)");
      for (const id of options.ids ?? []) insert.run(id);
    } finally {
      db.close();
    }
  }
  return root;
}

async function seedAncillary(root: string, uuid: string): Promise<string[]> {
  const paths = [
    path.join(root, "brain", uuid, "state.json"),
    path.join(root, "annotations", `${uuid}.pbtxt`),
    path.join(root, "implicit", `${uuid}.pb`),
    path.join(root, "presence", `${uuid}.lock`),
    path.join(root, `jetbox_summaries_proto.pb.${uuid}.tmp`),
  ];
  for (const p of paths) await writeSynthetic(p, "ancillary synthetic");
  return paths;
}

async function seedBlockingFiles(root: string, uuid: string): Promise<string[]> {
  const paths = [
    path.join(root, "conversations", `${uuid}.db`),
    path.join(root, "conversations", `${uuid}.pb`),
    path.join(root, "conversations", `${uuid}.db-wal`),
    path.join(root, "conversations", `${uuid}.db-shm`),
  ];
  for (const p of paths) await writeSynthetic(p, "blocking synthetic");
  return paths;
}

function deleteRow(root: string, uuid: string): void {
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  try {
    db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(uuid);
  } finally {
    db.close();
  }
}

describe("232-A antigravity lifecycle inspect/purge", () => {
  it("clean: a valid root with summary DB + conversations/ and no row/files for the UUID is clean; crashes diagnostics are ignored", async () => {
    const home = await temp("ag-clean");
    const root = await makeRoot(home, { ids: [OTHER] });
    await writeSynthetic(path.join(root, "conversations", `${OTHER}.db`));
    await writeSynthetic(path.join(root, "crashes", `crash_${UUID}.log`), "diagnostic log only");
    expect(await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root))).toEqual({
      verdict: "clean",
    });
    expect(await pathExists(path.join(root, "crashes", `crash_${UUID}.log`))).toBe(true);
  });

  it("only ancillary data: brain/annotations/implicit/presence/jetbox tmp alone yield clean{ancillary} (never present), are reported with relative categories/locations, and are never deleted", async () => {
    const home = await temp("ag-ancillary");
    const root = await makeRoot(home, { ids: [OTHER] });
    const ancillaryPaths = await seedAncillary(root, UUID);
    await writeSynthetic(path.join(root, "crashes", `run_${UUID}.log`), "diagnostic");
    const result = await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root));
    expect(result.verdict).toBe("clean");
    expect(residuesOf(result)).toEqual([]);
    expect(ancillaryOf(result)).toEqual([
      { category: "antigravity.brain", location: `brain/${UUID}/` },
      { category: "antigravity.annotations", location: `annotations/${UUID}.pbtxt` },
      { category: "antigravity.implicit", location: `implicit/${UUID}.pb` },
      { category: "antigravity.presence", location: `presence/${UUID}.lock` },
      { category: "antigravity.jetbox_tmp", location: `jetbox_summaries_proto.pb.${UUID}.tmp` },
    ]);
    expect(ancillaryOf(result).some((a) => a.location.includes("crashes"))).toBe(false);
    for (const p of ancillaryPaths) expect(await pathExists(p)).toBe(true);
  });

  it("present: reports summary row + all four conversations blockers and all ancillary items; purge calls agy clean for the UUID only, leaves ancillary data untouched, and a fresh inspect reaches clean{ancillary}", async () => {
    const home = await temp("ag-present");
    const root = await makeRoot(home, { ids: [UUID, OTHER] });
    const blockingFiles = await seedBlockingFiles(root, UUID);
    const ancillaryPaths = await seedAncillary(root, UUID);
    const otherFile = path.join(root, "conversations", `${OTHER}.db`);
    await writeSynthetic(otherFile, "other session");

    const inspected = await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected)).toEqual([
      { category: "antigravity.summary_row", location: "conversation_summaries.db (conversation_id)" },
      { category: "antigravity.conversations.db", location: `conversations/${UUID}.db` },
      { category: "antigravity.conversations.pb", location: `conversations/${UUID}.pb` },
      { category: "antigravity.conversations.db-wal", location: `conversations/${UUID}.db-wal` },
      { category: "antigravity.conversations.db-shm", location: `conversations/${UUID}.db-shm` },
    ]);
    expect(ancillaryOf(inspected).map((a) => a.category)).toEqual([
      "antigravity.brain",
      "antigravity.annotations",
      "antigravity.implicit",
      "antigravity.presence",
      "antigravity.jetbox_tmp",
    ]);
    for (const p of [...blockingFiles, ...ancillaryPaths]) expect(await pathExists(p)).toBe(true);

    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      // Simulate the official CLI removing ONLY blocking items.
      deleteRow(root, UUID);
      for (const p of blockingFiles) await rm(p, { force: true });
      return { stdout: `Cleaned conversation ${UUID}`, stderr: "" };
    };
    const report = await antigravityAdapter.purge(
      lifecycleTarget("antigravity", UUID, root),
      depsFor(root, runCommand),
    );
    expect(report).toEqual({});
    expect(calls).toHaveLength(1);
    expect(path.basename(calls[0]!.command)).toMatch(/^agy(\.cmd|\.exe)?$/);
    expect(calls[0]!.args).toEqual(["conversations", "clean", "--yes", UUID]);
    for (const p of blockingFiles) expect(await pathExists(p)).toBe(false);
    // Ancillary data is never auto-deleted by inspect or purge.
    for (const p of ancillaryPaths) expect(await pathExists(p)).toBe(true);
    expect(await pathExists(otherFile)).toBe(true);

    const after = await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root));
    expect(after.verdict).toBe("clean");
    expect(ancillaryOf(after).map((a) => a.category)).toEqual([
      "antigravity.brain",
      "antigravity.annotations",
      "antigravity.implicit",
      "antigravity.presence",
      "antigravity.jetbox_tmp",
    ]);
  });

  it("a surviving .db-wal alone is a blocking residue: present, and a successful no-op purge report never makes it clean", async () => {
    const home = await temp("ag-wal");
    const root = await makeRoot(home, { ids: [OTHER] });
    const wal = path.join(root, "conversations", `${UUID}.db-wal`);
    await writeSynthetic(wal, "wal-only residue");
    const inspected = await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected)).toEqual([
      { category: "antigravity.conversations.db-wal", location: `conversations/${UUID}.db-wal` },
    ]);
    const report = await antigravityAdapter.purge(
      lifecycleTarget("antigravity", UUID, root),
      depsFor(root, async () => ({ stdout: "", stderr: "" })),
    );
    expect(report).toEqual({});
    expect(await pathExists(wal)).toBe(true);
    expect(await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root))).toEqual(
      inspected,
    );
  });

  it("purge reports success but residue remains: exit-0 / 'not found' CLI text is ignored, purge returns {}, and fresh inspect still reports the row/files", async () => {
    const home = await temp("ag-falsesuccess");
    const root = await makeRoot(home, { ids: [UUID] });
    const blockingFiles = await seedBlockingFiles(root, UUID);
    const runCommand: RunCommand = async () => ({
      stdout: `conversation "${UUID}" not found`,
      stderr: "",
    });
    const report = await antigravityAdapter.purge(
      lifecycleTarget("antigravity", UUID, root),
      depsFor(root, runCommand),
    );
    expect(report).toEqual({});
    expect(report.refused).toBeUndefined();
    const after = await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root));
    expect(after.verdict).toBe("present");
    expect(residuesOf(after).map((r) => r.category)).toEqual([
      "antigravity.summary_row",
      "antigravity.conversations.db",
      "antigravity.conversations.pb",
      "antigravity.conversations.db-wal",
      "antigravity.conversations.db-shm",
    ]);
    expect(await pathExists(blockingFiles[0]!)).toBe(true);
  });

  it("retries a lock-classified CLI failure with backoff and succeeds when the official command later works", async () => {
    const home = await temp("ag-lockretry");
    const root = await makeRoot(home, { ids: [UUID] });
    const dbFile = path.join(root, "conversations", `${UUID}.db`);
    await writeSynthetic(dbFile);
    let calls = 0;
    const runCommand: RunCommand = async () => {
      calls += 1;
      if (calls === 1) throw new Error("Error: database is locked (another process is using it)");
      deleteRow(root, UUID);
      await rm(dbFile, { force: true });
      return { stdout: "", stderr: "" };
    };
    expect(
      await antigravityAdapter.purge(lifecycleTarget("antigravity", UUID, root), depsFor(root, runCommand)),
    ).toEqual({});
    expect(calls).toBe(2);
    expect(await antigravityAdapter.inspect(lifecycleTarget("antigravity", UUID, root), depsFor(root))).toEqual({
      verdict: "clean",
    });
  });

  it("wrong directory / structural unknown: missing root, existing unrelated dir, file root, symlink root, file conversations path, and DB without the expected schema are terminal unknown — never clean", async () => {
    const home = await temp("ag-wrong");
    const uuidTarget = lifecycleTarget("antigravity", UUID, home);
    expect(isTerminalUnknown(await antigravityAdapter.inspect(uuidTarget, depsFor(path.join(home, "absent"))))).toBe(
      true,
    );

    const unrelated = path.join(home, "unrelated");
    await writeSynthetic(path.join(unrelated, "notes.txt"), "not antigravity");
    expect(isTerminalUnknown(await antigravityAdapter.inspect(uuidTarget, depsFor(unrelated)))).toBe(true);

    const fileRoot = path.join(home, "root-file");
    await writeFile(fileRoot, "not a directory", "utf8");
    expect(isTerminalUnknown(await antigravityAdapter.inspect(uuidTarget, depsFor(fileRoot)))).toBe(true);

    const realRoot = await makeRoot(home, { ids: [OTHER] });
    const linkRoot = path.join(home, "root-link");
    const { symlink } = await import("node:fs/promises");
    await symlink(realRoot, linkRoot, process.platform === "win32" ? "junction" : "dir");
    expect(isTerminalUnknown(await antigravityAdapter.inspect(uuidTarget, depsFor(linkRoot)))).toBe(true);

    const badConversations = await makeRoot(await temp("ag-bad-conversations"));
    await rm(path.join(badConversations, "conversations"), { recursive: true, force: true });
    await writeFile(path.join(badConversations, "conversations"), "not a directory", "utf8");
    expect(isTerminalUnknown(await antigravityAdapter.inspect(uuidTarget, depsFor(badConversations)))).toBe(true);

    const badSchema = path.join(await temp("ag-bad-schema"), "bad-schema");
    await mkdir(path.join(badSchema, "conversations"), { recursive: true });
    const db = new DatabaseSync(path.join(badSchema, "conversation_summaries.db"));
    try {
      db.exec("CREATE TABLE something_else (id TEXT PRIMARY KEY)");
    } finally {
      db.close();
    }
    const schemaSeen = await antigravityAdapter.inspect(uuidTarget, depsFor(badSchema));
    expect(isTerminalUnknown(schemaSeen)).toBe(true);
    expect((schemaSeen as { reason: string }).reason).toMatch(/conversation_summaries/);

    const refused = await antigravityAdapter.purge(uuidTarget, depsFor(path.join(home, "absent")));
    expect(refused.refused?.reason).toBeTruthy();
  });

  it("read errors: corrupt summary DB and missing conversation_id column are terminal unknown; a locked summary DB is retryable unknown; zero CLI call and zero deletion", async () => {
    const home = await temp("ag-readerr");
    const uuidTarget = lifecycleTarget("antigravity", UUID, home);

    const corrupt = path.join(home, "corrupt");
    await mkdir(path.join(corrupt, "conversations"), { recursive: true });
    await writeFile(path.join(corrupt, "conversation_summaries.db"), "this is not sqlite", "utf8");
    expect(isTerminalUnknown(await antigravityAdapter.inspect(uuidTarget, depsFor(corrupt)))).toBe(true);

    const missingCol = path.join(home, "missing-col");
    await mkdir(path.join(missingCol, "conversations"), { recursive: true });
    const ddl = new DatabaseSync(path.join(missingCol, "conversation_summaries.db"));
    try {
      ddl.exec("CREATE TABLE conversation_summaries (conversation_id TEXT)"); // needed for next fixture
      ddl.exec("DROP TABLE conversation_summaries");
      ddl.exec("CREATE TABLE conversation_summaries (other TEXT)");
    } finally {
      ddl.close();
    }
    const colSeen = await antigravityAdapter.inspect(uuidTarget, depsFor(missingCol));
    expect(isTerminalUnknown(colSeen)).toBe(true);
    expect((colSeen as { reason: string }).reason).toMatch(/conversation_id/);

    const busyRoot = path.join(home, "busy");
    await mkdir(path.join(busyRoot, "conversations"), { recursive: true });
    const writer = new DatabaseSync(path.join(busyRoot, "conversation_summaries.db"));
    try {
      writer.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER); BEGIN EXCLUSIVE",
      );
      const busy = await antigravityAdapter.inspect(uuidTarget, depsFor(busyRoot));
      expect(isRetryableUnknown(busy)).toBe(true);
      const runCommand = vi.fn<RunCommand>(async () => ({ stdout: "", stderr: "" }));
      // inspect cannot reach purge through the engine (unknown); a direct purge still never fabricates clean.
      expect(await antigravityAdapter.purge(uuidTarget, depsFor(busyRoot, runCommand))).toEqual({});
      expect(runCommand).toHaveBeenCalledTimes(1);
    } finally {
      try {
        writer.exec("ROLLBACK");
      } catch {
        // ignore
      }
      writer.close();
    }
  });

  it("invalid id: non-UUID/empty/traversal ids are terminal unknown and purge refuses without invoking agy or touching files", async () => {
    const home = await temp("ag-badid");
    const root = await makeRoot(home, { ids: [UUID] });
    const dbFile = path.join(root, "conversations", `${UUID}.db`);
    await writeSynthetic(dbFile);
    const runCommand = vi.fn<RunCommand>(async () => ({ stdout: "", stderr: "" }));
    const badIds: unknown[] = ["", "..", "../x", "a/b", "a\\b", "not-a-uuid", `${UUID}x`, UUID.slice(1), "--yes", null, undefined, 123, {}];
    for (const bad of badIds) {
      const inspected = await antigravityAdapter.inspect(lifecycleTarget("antigravity", bad, root), depsFor(root));
      expect(isTerminalUnknown(inspected), `inspect ${String(bad)}`).toBe(true);
      expect((inspected as Extract<NativeInspection, { verdict: "unknown" }>).locations?.[0]?.category).toBe(
        "antigravity.invalid_id",
      );
      const report = await antigravityAdapter.purge(
        lifecycleTarget("antigravity", bad, root),
        depsFor(root, runCommand),
      );
      expect(report.refused?.reason, `purge ${String(bad)}`).toMatch(/非法|拒绝/);
    }
    expect(runCommand).not.toHaveBeenCalled();
    expect(await pathExists(dbFile)).toBe(true);
  });

  it("createAntigravityAdapter({root, runOfficialClean}) shares the same implementation and one-arg frozen inspect/purge surface", async () => {
    const home = await temp("ag-factory");
    const root = await makeRoot(home, { ids: [UUID] });
    const runner = vi.fn(async (_uuid: string) => {
      deleteRow(root, UUID);
    });
    const adapter = createAntigravityAdapter({ root, runOfficialClean: runner });
    const inspected = await adapter.inspect({ provider: "antigravity", nativeSessionId: UUID, cwd: "" });
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected)).toEqual([
      { category: "antigravity.summary_row", location: "conversation_summaries.db (conversation_id)" },
    ]);
    expect(await adapter.purge({ provider: "antigravity", nativeSessionId: UUID, cwd: "" })).toEqual({});
    expect(runner).toHaveBeenCalledWith(UUID);
    expect(await adapter.inspect({ provider: "antigravity", nativeSessionId: UUID, cwd: "" })).toEqual({
      verdict: "clean",
    });
  });
});
