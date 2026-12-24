import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { codexAdapter, createCodexAdapter, resolveCodexRoot } from "./codex";
import {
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

const UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CACHED_UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SECRET_TITLE = "SECRET_TITLE_SENTINEL_232A";
const SECRET_MESSAGE = "SECRET_FIRST_USER_MESSAGE_SENTINEL_232A";
const SECRET_BODY = "SECRET_SESSION_FILE_BODY_SENTINEL_232A";
const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

function depsFor(home: string, runCommand?: RunCommand): AdapterDependencies {
  return { home, env: {}, ...(runCommand ? { runCommand } : {}) };
}

interface ThreadRow {
  id: string;
  rolloutPath?: string;
  title?: string;
  firstUserMessage?: string;
}

async function makeRootAt(root: string, rows: ThreadRow[] = []): Promise<void> {
  await mkdir(root, { recursive: true });
  const db = new DatabaseSync(path.join(root, "state_5.sqlite"));
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, first_user_message TEXT)",
    );
    const insert = db.prepare("INSERT INTO threads (id, rollout_path, title, first_user_message) VALUES (?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(row.id, row.rolloutPath ?? "", row.title ?? "", row.firstUserMessage ?? "");
    }
  } finally {
    db.close();
  }
}

async function makeHomeRoot(home: string, rows: ThreadRow[] = []): Promise<string> {
  const root = path.join(home, ".codex");
  await makeRootAt(root, rows);
  return root;
}

function deleteRow(root: string, id: string): void {
  const db = new DatabaseSync(path.join(root, "state_5.sqlite"));
  try {
    db.prepare("DELETE FROM threads WHERE id = ?").run(id);
  } finally {
    db.close();
  }
}

describe("232-A codex lifecycle inspect/purge", () => {
  it("clean: threads rows/files for other ids leave this UUID clean; resolveCodexRoot honours CODEX_HOME", async () => {
    const home = await temp("codex-clean");
    const root = await makeHomeRoot(home, [{ id: OTHER, rolloutPath: "" }]);
    await writeSynthetic(path.join(root, "sessions", "2026", `rollout-${OTHER}.jsonl`), SECRET_BODY);
    expect(await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home))).toEqual({
      verdict: "clean",
    });

    const customHome = await temp("codex-custom");
    const customRoot = path.join(customHome, "my-codex");
    await makeRootAt(customRoot, [{ id: OTHER }]);
    expect(resolveCodexRoot({ home, env: { CODEX_HOME: `  ${customRoot}  ` } })).toBe(customRoot);
    expect(
      await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), {
        home,
        env: { CODEX_HOME: customRoot },
      }),
    ).toEqual({ verdict: "clean" });
  });

  it("present: reports threads row + rollout session file; read-only inspect never exposes title/message/file content; official purge deletes and fresh inspect is clean", async () => {
    const home = await temp("codex-present");
    const root = await makeHomeRoot(home, []);
    const rollout = path.join(root, "sessions", "2026", "09", `rollout-2026-${UUID}.jsonl`);
    await writeSynthetic(rollout, `${SECRET_BODY}\n`);
    const db = new DatabaseSync(path.join(root, "state_5.sqlite"));
    try {
      db.prepare("INSERT INTO threads (id, rollout_path, title, first_user_message) VALUES (?, ?, ?, ?)").run(
        UUID,
        rollout,
        SECRET_TITLE,
        SECRET_MESSAGE,
      );
    } finally {
      db.close();
    }

    const inspected = await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected)).toEqual([
      { category: "codex.thread_row", location: "state_5.sqlite:threads(id)" },
      { category: "codex.session_file", location: `会话文件名包含该 UUID（rollout-2026-${UUID}.jsonl）` },
    ]);
    const serialized = JSON.stringify(inspected);
    expect(serialized).not.toContain(SECRET_TITLE);
    expect(serialized).not.toContain(SECRET_MESSAGE);
    expect(serialized).not.toContain(SECRET_BODY);
    expect(JSON.stringify(inspected)).not.toContain(root);
    expect(await pathExists(rollout)).toBe(true);

    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      deleteRow(root, UUID);
      await rm(rollout, { force: true });
      return { stdout: "", stderr: "" };
    };
    expect(
      await codexAdapter.purge(lifecycleTarget("codex", UUID, root), depsFor(home, runCommand)),
    ).toEqual({});
    expect(calls).toHaveLength(1);
    expect(path.basename(calls[0]!.command)).toMatch(/^codex(\.cmd|\.exe)?$/);
    expect(calls[0]!.args).toEqual(["delete", UUID, "--force"]);
    expect(await pathExists(rollout)).toBe(false);
    expect(await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("read-only WAL proof: an uncheckpointed WAL row is seen without reading title/message/file content; a no-op CLI report keeps it present; retry after real deletion is clean", async () => {
    const home = await temp("codex-wal");
    const root = path.join(home, ".codex");
    await mkdir(root, { recursive: true });
    const rollout = path.join(root, "sessions", `rollout-${UUID}.jsonl`);
    await writeSynthetic(rollout, SECRET_BODY);
    const writer = new DatabaseSync(path.join(root, "state_5.sqlite"));
    try {
      writer.exec("PRAGMA journal_mode = WAL");
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      writer.exec(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, first_user_message TEXT)",
      );
      writer
        .prepare("INSERT INTO threads (id, rollout_path, title, first_user_message) VALUES (?, ?, ?, ?)")
        .run(UUID, rollout, SECRET_TITLE, SECRET_MESSAGE);

      const first = await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home));
      expect(first.verdict).toBe("present");
      expect(residuesOf(first).map((r) => r.category)).toEqual(["codex.thread_row", "codex.session_file"]);
      const firstJson = JSON.stringify(first);
      for (const secret of [SECRET_TITLE, SECRET_MESSAGE, SECRET_BODY]) {
        expect(firstJson).not.toContain(secret);
      }

      // CLI claims success but removes nothing (row is only in the WAL).
      const report = await codexAdapter.purge(
        lifecycleTarget("codex", UUID, root),
        depsFor(home, async () => ({ stdout: `Deleted thread ${UUID}`, stderr: "" })),
      );
      expect(report).toEqual({});
      const still = await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home));
      expect(still.verdict).toBe("present");
      expect(JSON.stringify(still)).not.toContain(SECRET_TITLE);

      // Real deletion of both row and session file, retry succeeds.
      const second = new DatabaseSync(path.join(root, "state_5.sqlite"));
      try {
        second.prepare("DELETE FROM threads WHERE id = ?").run(UUID);
      } finally {
        second.close();
      }
      await rm(rollout, { force: true });
      expect(
        await codexAdapter.purge(
          lifecycleTarget("codex", UUID, root),
          depsFor(home, async () => ({ stdout: "not found", stderr: "" })),
        ),
      ).toEqual({});
      expect(await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home))).toEqual({
        verdict: "clean",
      });
    } finally {
      writer.close();
    }
  });

  it("only secondary data: a surviving session file with no DB row is present (filename-only scan) and purge removes it -> clean", async () => {
    const home = await temp("codex-fileonly");
    const root = await makeHomeRoot(home, [{ id: OTHER }]);
    const active = path.join(root, "sessions", "2026", `rollout-${UUID}-live.jsonl`);
    const archived = path.join(root, "archived_sessions", `archived-${UUID}.jsonl`);
    await writeSynthetic(active, SECRET_BODY);
    await writeSynthetic(archived, SECRET_BODY);

    const inspected = await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected).map((r) => r.category)).toEqual(["codex.session_file", "codex.session_file"]);
    expect(residuesOf(inspected).map((r) => r.location).sort()).toEqual(
      [
        `会话文件名包含该 UUID（rollout-${UUID}-live.jsonl）`,
        `会话文件名包含该 UUID（archived-${UUID}.jsonl）`,
      ].sort(),
    );
    expect(JSON.stringify(inspected)).not.toContain(SECRET_BODY);

    const runCommand: RunCommand = async () => {
      await rm(active, { force: true });
      await rm(archived, { force: true });
      return { stdout: "", stderr: "" };
    };
    expect(
      await codexAdapter.purge(lifecycleTarget("codex", UUID, root), depsFor(home, runCommand)),
    ).toEqual({});
    expect(await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("remembers the rollout_path observed on the row: after the row disappears, a still-existing non-UUID-named rollout file remains blocking until it is removed", async () => {
    const home = await temp("codex-cache");
    const root = await makeHomeRoot(home, []);
    const customRollout = path.join(root, "sessions", "custom-rollout-name.jsonl");
    await writeSynthetic(customRollout, SECRET_BODY);
    const db = new DatabaseSync(path.join(root, "state_5.sqlite"));
    try {
      db.prepare("INSERT INTO threads (id, rollout_path, title, first_user_message) VALUES (?, ?, ?, ?)").run(
        CACHED_UUID,
        customRollout,
        SECRET_TITLE,
        SECRET_MESSAGE,
      );
    } finally {
      db.close();
    }
    const first = await codexAdapter.inspect(lifecycleTarget("codex", CACHED_UUID, root), depsFor(home));
    expect(first.verdict).toBe("present");
    expect(residuesOf(first).map((r) => r.category)).toEqual(["codex.thread_row", "codex.session_file"]);

    deleteRow(root, CACHED_UUID);
    const second = await codexAdapter.inspect(lifecycleTarget("codex", CACHED_UUID, root), depsFor(home));
    expect(second.verdict).toBe("present");
    expect(residuesOf(second)).toEqual([
      { category: "codex.session_file", location: "会话文件名包含该 UUID（custom-rollout-name.jsonl）" },
    ]);
    expect(JSON.stringify(second)).not.toContain(SECRET_BODY);

    expect(
      await codexAdapter.purge(
        lifecycleTarget("codex", CACHED_UUID, root),
        depsFor(home, async () => {
          await rm(customRollout, { force: true });
          return { stdout: "", stderr: "" };
        }),
      ),
    ).toEqual({});
    expect(await codexAdapter.inspect(lifecycleTarget("codex", CACHED_UUID, root), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("wrong directory / missing structure: missing root, unrelated existing dir, file root, symlinked root, and a directory named state_5.sqlite are terminal unknown (never clean); direct purge refuses", async () => {
    const target = lifecycleTarget("codex", UUID);
    const missingHome = await temp("codex-missing");
    expect(isTerminalUnknown(await codexAdapter.inspect(target, depsFor(missingHome)))).toBe(true);
    expect((await codexAdapter.purge(target, depsFor(missingHome))).refused?.reason).toBeTruthy();

    const unrelatedHome = await temp("codex-unrelated");
    await writeSynthetic(path.join(unrelatedHome, ".codex", "notes.txt"), "not codex");
    expect(isTerminalUnknown(await codexAdapter.inspect(target, depsFor(unrelatedHome)))).toBe(true);

    const fileHome = await temp("codex-fileroot");
    await writeFile(path.join(fileHome, ".codex"), "not a directory", "utf8");
    expect(isTerminalUnknown(await codexAdapter.inspect(target, depsFor(fileHome)))).toBe(true);

    const linkInside = await temp("codex-linktarget");
    await makeRootAt(path.join(linkInside, "real"), [{ id: OTHER }]);
    const linkHome = await temp("codex-linkhome");
    const { symlink } = await import("node:fs/promises");
    await mkdir(path.join(linkHome, ".codex"), { recursive: true });
    await rm(path.join(linkHome, ".codex"), { recursive: true, force: true });
    await symlink(path.join(linkInside, "real"), path.join(linkHome, ".codex"), process.platform === "win32" ? "junction" : "dir");
    expect(isTerminalUnknown(await codexAdapter.inspect(target, depsFor(linkHome)))).toBe(true);

    const dirDbHome = await temp("codex-dirdb");
    await mkdir(path.join(dirDbHome, ".codex", "state_5.sqlite"), { recursive: true });
    expect(isTerminalUnknown(await codexAdapter.inspect(target, depsFor(dirDbHome)))).toBe(true);
  });

  it("invalid id: non-UUID/legacy-shaped/empty/traversal ids are terminal unknown; purge refuses with zero CLI calls and leaves row/files untouched", async () => {
    const home = await temp("codex-badid");
    const root = await makeHomeRoot(home, [{ id: UUID, rolloutPath: "" }]);
    const sessionFile = path.join(root, "sessions", `rollout-${UUID}.jsonl`);
    await writeSynthetic(sessionFile);
    const runCommand = vi.fn<RunCommand>(async () => ({ stdout: "", stderr: "" }));
    const badIds: unknown[] = [
      "",
      "..",
      "../bad",
      "a/b",
      "a\\b",
      "not-a-uuid",
      "thread-1",
      `${UUID}x`,
      UUID.slice(1),
      "--force",
      null,
      undefined,
      123,
      {},
    ];
    for (const bad of badIds) {
      const inspected = await codexAdapter.inspect(lifecycleTarget("codex", bad, root), depsFor(home));
      expect(isTerminalUnknown(inspected), `inspect ${String(bad)}`).toBe(true);
      expect((inspected as Extract<NativeInspection, { verdict: "unknown" }>).locations?.[0]?.category).toBe(
        "codex.invalid_id",
      );
      const report = await codexAdapter.purge(
        lifecycleTarget("codex", bad, root),
        depsFor(home, runCommand),
      );
      expect(report.refused?.reason, `purge ${String(bad)}`).toMatch(/非法|拒绝/);
    }
    expect(runCommand).not.toHaveBeenCalled();
    expect(await pathExists(sessionFile)).toBe(true);
    // The real row is still there as well.
    expect((await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home))).verdict).toBe(
      "present",
    );
  });

  it("read errors / unrecognised structures: newer state_N, corrupt DB, missing threads table/column are terminal unknown; a locked DB is retryable unknown", async () => {
    const target = lifecycleTarget("codex", UUID);

    const newerHome = await temp("codex-newer");
    await makeHomeRoot(newerHome, [{ id: OTHER }]);
    await writeFile(path.join(newerHome, ".codex", "state_6.sqlite"), "placeholder", "utf8");
    const newer = await codexAdapter.inspect(target, depsFor(newerHome));
    expect(isTerminalUnknown(newer)).toBe(true);
    expect((newer as { reason: string }).reason).toContain("state_6");
    const newerCli = vi.fn<RunCommand>(async () => ({ stdout: "", stderr: "" }));
    const newerRefused = await codexAdapter.purge(target, depsFor(newerHome, newerCli));
    expect(newerRefused.refused?.reason).toContain("state_6");
    expect(newerCli).not.toHaveBeenCalled();

    const corruptHome = await temp("codex-corrupt");
    await mkdir(path.join(corruptHome, ".codex"), { recursive: true });
    await writeFile(path.join(corruptHome, ".codex", "state_5.sqlite"), "this is not sqlite", "utf8");
    expect(isTerminalUnknown(await codexAdapter.inspect(target, depsFor(corruptHome)))).toBe(true);

    const noTableHome = await temp("codex-notable");
    await mkdir(path.join(noTableHome, ".codex"), { recursive: true });
    const noTable = new DatabaseSync(path.join(noTableHome, ".codex", "state_5.sqlite"));
    try {
      noTable.exec("CREATE TABLE something_else (id TEXT PRIMARY KEY)");
    } finally {
      noTable.close();
    }
    const noTableResult = await codexAdapter.inspect(target, depsFor(noTableHome));
    expect(isTerminalUnknown(noTableResult)).toBe(true);
    expect((noTableResult as { reason: string }).reason).toMatch(/threads/);

    const noColumnHome = await temp("codex-nocolumn");
    await mkdir(path.join(noColumnHome, ".codex"), { recursive: true });
    const noColumn = new DatabaseSync(path.join(noColumnHome, ".codex", "state_5.sqlite"));
    try {
      noColumn.exec("CREATE TABLE threads (id TEXT PRIMARY KEY)");
    } finally {
      noColumn.close();
    }
    const noColumnResult = await codexAdapter.inspect(target, depsFor(noColumnHome));
    expect(isTerminalUnknown(noColumnResult)).toBe(true);
    expect((noColumnResult as { reason: string }).reason).toMatch(/rollout_path/);

    const busyHome = await temp("codex-busy");
    await mkdir(path.join(busyHome, ".codex"), { recursive: true });
    const writer = new DatabaseSync(path.join(busyHome, ".codex", "state_5.sqlite"));
    try {
      writer.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT); BEGIN EXCLUSIVE",
      );
      expect(isRetryableUnknown(await codexAdapter.inspect(target, depsFor(busyHome)))).toBe(true);
    } finally {
      try {
        writer.exec("ROLLBACK");
      } catch {
        // ignore
      }
      writer.close();
    }
  });

  it("purge reports success but residue remains: exit-0 CLI output is ignored; purge returns {} yet fresh inspect still reports row+file", async () => {
    const home = await temp("codex-falsesuccess");
    const root = await makeHomeRoot(home, []);
    const rollout = path.join(root, "sessions", "2026", `rollout-${UUID}.jsonl`);
    await writeSynthetic(rollout, SECRET_BODY);
    const db = new DatabaseSync(path.join(root, "state_5.sqlite"));
    try {
      db.prepare("INSERT INTO threads (id, rollout_path, title, first_user_message) VALUES (?, ?, ?, ?)").run(
        UUID,
        rollout,
        SECRET_TITLE,
        SECRET_MESSAGE,
      );
    } finally {
      db.close();
    }
    const runCommand: RunCommand = async () => ({
      stdout: `Deleted thread ${UUID}\nnot found`,
      stderr: "",
    });
    const report = await codexAdapter.purge(lifecycleTarget("codex", UUID, root), depsFor(home, runCommand));
    expect(report).toEqual({});
    expect(report.refused).toBeUndefined();
    const after = await codexAdapter.inspect(lifecycleTarget("codex", UUID, root), depsFor(home));
    expect(after.verdict).toBe("present");
    expect(residuesOf(after).map((r) => r.category)).toEqual(["codex.thread_row", "codex.session_file"]);
    expect(await pathExists(rollout)).toBe(true);
    // The protected content is still never read into the receipt.
    expect(JSON.stringify(after)).not.toContain(SECRET_TITLE);
    expect(JSON.stringify(after)).not.toContain(SECRET_MESSAGE);
  });

  it("factory createCodexAdapter({root, runOfficialDelete}) shares the same implementation on the one-arg frozen surface", async () => {
    const home = await temp("codex-factory");
    const root = path.join(home, "codex-fixed");
    await makeRootAt(root, [{ id: UUID, rolloutPath: "" }]);
    const runner = vi.fn(async (id: string) => {
      deleteRow(root, id);
    });
    const adapter = createCodexAdapter({ root, runOfficialDelete: runner });
    const inspected = await adapter.inspect({ provider: "codex", nativeSessionId: UUID, cwd: "" });
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected)).toEqual([{ category: "codex.thread_row", location: "state_5.sqlite:threads(id)" }]);
    expect(await adapter.purge({ provider: "codex", nativeSessionId: UUID, cwd: "" })).toEqual({});
    expect(runner).toHaveBeenCalledWith(UUID);
    expect(await adapter.inspect({ provider: "codex", nativeSessionId: UUID, cwd: "" })).toEqual({
      verdict: "clean",
    });
  });
});
