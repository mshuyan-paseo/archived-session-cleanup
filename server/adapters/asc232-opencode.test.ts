import { mkdir, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { opencodeAdapter } from "./opencode";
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

const SID = "ses_asc232_opencode";
const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

function dataRoot(home: string): string {
  return path.join(home, ".local", "share", "opencode");
}
function storageRoot(home: string): string {
  return path.join(dataRoot(home), "storage");
}

function depsFor(home: string, runCommand?: RunCommand): AdapterDependencies {
  return {
    home,
    env: {},
    ...(runCommand ? { runCommand } : {}),
    openCodeVersion: { supportsStandalone: async () => false },
  };
}

function makeSessionDb(dbPath: string, ids: readonly string[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
    const insert = db.prepare("INSERT INTO session (id) VALUES (?)");
    for (const id of ids) insert.run(id);
  } finally {
    db.close();
  }
}

function deleteSessionRow(dbPath: string, id: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("DELETE FROM session WHERE id = ?").run(id);
  } finally {
    db.close();
  }
}

async function makeResidue(home: string): Promise<{
  diff: string;
  legacy: string;
  messageDir: string;
  part1: string;
  part2: string;
  unrelated: string;
}> {
  const storage = storageRoot(home);
  const diff = path.join(storage, "session_diff", `${SID}.json`);
  const legacy = path.join(storage, "session", "info", `${SID}.json`);
  const messageDir = path.join(storage, "message", SID);
  const part1 = path.join(storage, "part", "msg_asc232_1");
  const part2 = path.join(storage, "part", "msg_asc232_2");
  const unrelated = path.join(storage, "session_diff", "ses_other_asc232.json");
  await writeSynthetic(diff);
  await writeSynthetic(legacy);
  await writeSynthetic(unrelated);
  await writeSynthetic(path.join(messageDir, "msg_asc232_1.json"));
  await writeSynthetic(path.join(messageDir, "msg_asc232_2.json"));
  await writeSynthetic(path.join(part1, "part_1.json"));
  await writeSynthetic(path.join(part2, "part_2.json"));
  return { diff, legacy, messageDir, part1, part2, unrelated };
}

async function removeDirectoryLink(link: string): Promise<void> {
  if (process.platform === "win32") await rmdir(link);
  else await unlink(link);
}

describe("232-A opencode lifecycle inspect/purge", () => {
  it("clean: DB rows for other sessions and unrelated storage are clean; inspect does not write", async () => {
    const home = await temp("opencode-clean");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other", SID + "_suffix"]);
    const other = path.join(storageRoot(home), "session_diff", "ses_other.json");
    await writeSynthetic(other);
    const result = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(result).toEqual({ verdict: "clean" });
    expect(await pathExists(other)).toBe(true);
  });

  it("clean: DB absent but an existing data root with provably empty storage directories is clean", async () => {
    const home = await temp("opencode-emptystorage");
    await mkdir(path.join(storageRoot(home), "session_diff"), { recursive: true });
    await mkdir(path.join(storageRoot(home), "nested", "deeper"), { recursive: true });
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("present: enumerates DB row + session_diff + legacy layout + message index + enumerated parts read-only; purge deletes storage (parts before the message index) and leaves other sessions untouched", async () => {
    const home = await temp("opencode-present");
    await mkdir(dataRoot(home), { recursive: true });
    const dbPath = path.join(dataRoot(home), "opencode.db");
    makeSessionDb(dbPath, [SID, "ses_other"]);
    const residue = await makeResidue(home);

    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(inspected.verdict).toBe("present");
    const residues = residuesOf(inspected);
    expect(residues).toContainEqual({
      category: "opencode.db_row",
      location: "opencode data: opencode.db: session(id)",
    });
    expect(residues).toContainEqual({
      category: "opencode.session_diff",
      location: `storage/session_diff/${SID}.json`,
    });
    expect(residues).toContainEqual({
      category: "opencode.session_layout",
      location: `storage/session/info/${SID}.json`,
    });
    expect(residues).toContainEqual({
      category: "opencode.message_index",
      location: `storage/message/${SID}/`,
    });
    expect(residues.filter((r) => r.category === "opencode.part").map((r) => r.location).sort()).toEqual(
      ["storage/part/msg_asc232_1/", "storage/part/msg_asc232_2/"].sort(),
    );
    // read-only: everything still there
    for (const p of [residue.diff, residue.legacy, residue.messageDir, residue.part1, residue.part2]) {
      expect(await pathExists(p)).toBe(true);
    }

    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push([...args]);
      if (args[0] === "session") deleteSessionRow(dbPath, SID);
      return { stdout: "", stderr: "" };
    };
    const report = await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), depsFor(home, runCommand));
    expect(report).toEqual({});
    expect(calls).toEqual([["session", "delete", SID]]);
    for (const p of [residue.diff, residue.legacy, residue.messageDir, residue.part1, residue.part2]) {
      expect(await pathExists(p)).toBe(false);
    }
    expect(await pathExists(residue.unrelated)).toBe(true);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("only secondary data: with the DB row already gone, storage residue alone is present; a CLI not-found retry still removes every storage item and only then is inspect clean", async () => {
    const home = await temp("opencode-storageonly");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other"]);
    const residue = await makeResidue(home);

    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected).some((r) => r.category === "opencode.db_row")).toBe(false);
    expect(residuesOf(inspected).map((r) => r.category).sort()).toEqual(
      [
        "opencode.message_index",
        "opencode.part",
        "opencode.part",
        "opencode.session_diff",
        "opencode.session_layout",
      ].sort(),
    );

    const runCommand: RunCommand = async () => {
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const report = await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), depsFor(home, runCommand));
    expect(report).toEqual({});
    for (const p of [residue.diff, residue.legacy, residue.messageDir, residue.part1, residue.part2]) {
      expect(await pathExists(p)).toBe(false);
    }
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("wrong directory: a missing data root, an existing empty unrelated data root, and a data root that is a file are terminal unknown, never clean", async () => {
    const base = await temp("opencode-wrong");
    expect(
      isTerminalUnknown(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(base))),
    ).toBe(true);

    const emptyRootHome = await temp("opencode-emptyroot");
    await mkdir(dataRoot(emptyRootHome), { recursive: true });
    expect(
      isTerminalUnknown(
        await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(emptyRootHome)),
      ),
    ).toBe(true);

    const fileRootHome = await temp("opencode-fileroot");
    await mkdir(path.dirname(dataRoot(fileRootHome)), { recursive: true });
    await writeFile(dataRoot(fileRootHome), "not a directory", "utf8");
    expect(
      isTerminalUnknown(
        await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(fileRootHome)),
      ),
    ).toBe(true);

    // An explicit OPENCODE_DB override is still honoured even when the default data root is absent.
    const override = path.join(base, "custom", "override.db");
    await mkdir(path.dirname(override), { recursive: true });
    makeSessionDb(override, ["ses_other"]);
    expect(
      await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), {
        home: base,
        env: { OPENCODE_DB: override },
      }),
    ).toEqual({ verdict: "clean" });
  });

  it("invalid id: unsafe ids are terminal unknown and purge refuses without spawning the CLI or touching data", async () => {
    const home = await temp("opencode-badid");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), [SID]);
    const keeper = path.join(storageRoot(home), "session_diff", `${SID}.json`);
    await writeSynthetic(keeper);
    const runCommand = vi.fn<RunCommand>(async () => ({ stdout: "", stderr: "" }));
    const badIds: unknown[] = [
      "",
      "..",
      "../x",
      "a/b",
      "a\\b",
      "a..b",
      "--force",
      "ses 1 & x",
      "x".repeat(201),
      null,
      undefined,
      42,
    ];
    for (const bad of badIds) {
      const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", bad), depsFor(home));
      expect(isTerminalUnknown(inspected), `inspect ${String(bad)}`).toBe(true);
      expect((inspected as Extract<NativeInspection, { verdict: "unknown" }>).locations?.[0]?.category).toBe(
        "opencode.invalid_id",
      );
      const report = await opencodeAdapter.purge(
        lifecycleTarget("opencode", bad, home),
        depsFor(home, runCommand),
      );
      expect(report.refused?.reason, `purge ${String(bad)}`).toMatch(/非法|拒绝/);
    }
    expect(runCommand).not.toHaveBeenCalled();
    expect(await pathExists(keeper)).toBe(true);
  });

  it("read errors: corrupt DB and schema drift are terminal unknown; a locked DB is retryable unknown; a surviving row in a channel DB is found", async () => {
    const corruptHome = await temp("opencode-corrupt");
    await mkdir(dataRoot(corruptHome), { recursive: true });
    await writeFile(path.join(dataRoot(corruptHome), "opencode.db"), "this is not a sqlite file", "utf8");
    expect(
      isTerminalUnknown(
        await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(corruptHome)),
      ),
    ).toBe(true);

    const driftHome = await temp("opencode-drift");
    await mkdir(dataRoot(driftHome), { recursive: true });
    const drift = new DatabaseSync(path.join(dataRoot(driftHome), "opencode.db"));
    try {
      drift.exec("CREATE TABLE something_else (id TEXT PRIMARY KEY)");
    } finally {
      drift.close();
    }
    expect(
      isTerminalUnknown(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(driftHome))),
    ).toBe(true);

    const busyHome = await temp("opencode-busy");
    await mkdir(dataRoot(busyHome), { recursive: true });
    const writer = new DatabaseSync(path.join(dataRoot(busyHome), "opencode.db"));
    try {
      writer.exec("PRAGMA journal_mode = DELETE; CREATE TABLE session (id TEXT PRIMARY KEY); BEGIN EXCLUSIVE");
      const busy = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(busyHome));
      expect(isRetryableUnknown(busy)).toBe(true);
    } finally {
      try {
        writer.exec("ROLLBACK");
      } catch {
        // ignore rollback failures on an already-closed transaction
      }
      writer.close();
    }

    const channelHome = await temp("opencode-channel");
    await mkdir(dataRoot(channelHome), { recursive: true });
    makeSessionDb(path.join(dataRoot(channelHome), "opencode.db"), ["ses_other"]);
    makeSessionDb(path.join(dataRoot(channelHome), "opencode-beta.db"), [SID]);
    const channel = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(channelHome));
    expect(channel.verdict).toBe("present");
    expect(residuesOf(channel)).toEqual([
      { category: "opencode.db_row", location: "opencode data: opencode-beta.db: session(id)" },
    ]);
  });

  it("anomalous message entries are present but refused before any deletion; clearing the anomaly lets purge finish and inspect become clean", async () => {
    const home = await temp("opencode-malformed");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other"]);
    const storage = storageRoot(home);
    const messageDir = path.join(storage, "message", SID);
    const part = path.join(storage, "part", "msg_good");
    await writeSynthetic(path.join(messageDir, "msg_good.json"));
    await writeSynthetic(path.join(messageDir, "..evil.json"));
    await writeSynthetic(path.join(part, "part.json"));

    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected).map((r) => r.category)).toContain("opencode.message_entry");

    const runCommand: RunCommand = async () => ({ stdout: "", stderr: "" });
    const refused = await opencodeAdapter.purge(
      lifecycleTarget("opencode", SID, home),
      depsFor(home, runCommand),
    );
    expect(refused.refused?.reason).toMatch(/异常条目|无法归属/);
    expect(await pathExists(messageDir)).toBe(true);
    expect(await pathExists(part)).toBe(true);

    await rm(path.join(messageDir, "..evil.json"), { force: true });
    expect(
      await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), depsFor(home, runCommand)),
    ).toEqual({});
    expect(await pathExists(messageDir)).toBe(false);
    expect(await pathExists(part)).toBe(false);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("keeps part before message index: a symlinked part obstacle refuses with the message index intact and the link target untouched; retry after the obstacle is cleared removes every part then the index", async () => {
    const home = await temp("opencode-partorder");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other"]);
    const storage = storageRoot(home);
    const messageDir = path.join(storage, "message", SID);
    const goodPart = path.join(storage, "part", "msg_one");
    const blockedPart = path.join(storage, "part", "msg_two");
    const outside = path.join(home, "outside-part");
    const precious = path.join(outside, "precious.json");
    await writeSynthetic(path.join(messageDir, "msg_one.json"));
    await writeSynthetic(path.join(messageDir, "msg_two.json"));
    await writeSynthetic(path.join(goodPart, "p.json"));
    await writeSynthetic(precious, "precious synthetic part payload");
    await symlink(outside, blockedPart, process.platform === "win32" ? "junction" : "dir");

    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(inspected.verdict).toBe("present");
    const blocked = residuesOf(inspected).find((r) => r.location.startsWith("storage/part/msg_two/"));
    expect(blocked?.location).toMatch(/符号链接/);

    let cliCalls = 0;
    const runCommand: RunCommand = async () => {
      cliCalls += 1;
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const first = await opencodeAdapter.purge(
      lifecycleTarget("opencode", SID, home),
      depsFor(home, runCommand),
    );
    expect(first.refused?.reason).toMatch(/符号链接/);
    // Refusal happens before any storage deletion: the message index survives as the retry index.
    expect(await pathExists(goodPart)).toBe(true);
    expect(await pathExists(messageDir)).toBe(true);
    expect(await pathExists(precious)).toBe(true);

    await removeDirectoryLink(blockedPart);
    const second = await opencodeAdapter.purge(
      lifecycleTarget("opencode", SID, home),
      depsFor(home, runCommand),
    );
    expect(second).toEqual({});
    expect(await pathExists(goodPart)).toBe(false);
    expect(await pathExists(messageDir)).toBe(false);
    expect(await pathExists(precious)).toBe(true);
    expect(cliCalls).toBe(2);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("refuses a symlinked message/<sid> directory without touching the link target", async () => {
    const home = await temp("opencode-msg-link");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other"]);
    const outside = path.join(home, "outside-messages");
    const precious = path.join(outside, "msg.json");
    await writeSynthetic(precious, "precious");
    const messageDir = path.join(storageRoot(home), "message", SID);
    await mkdir(path.dirname(messageDir), { recursive: true });
    await symlink(outside, messageDir, process.platform === "win32" ? "junction" : "dir");

    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected).find((r) => r.category === "opencode.message_index")?.location).toMatch(
      /符号链接/,
    );
    const refused = await opencodeAdapter.purge(
      lifecycleTarget("opencode", SID, home),
      depsFor(home, async () => ({ stdout: "", stderr: "" })),
    );
    expect(refused.refused?.reason).toMatch(/符号链接/);
    expect(await pathExists(precious)).toBe(true);
    await removeDirectoryLink(messageDir);
  });

  it("purge reports success but residue remains: a no-op CLI leaves the DB row, so purge returns {} yet a fresh inspect is still present", async () => {
    const home = await temp("opencode-falsesuccess");
    await mkdir(dataRoot(home), { recursive: true });
    makeSessionDb(path.join(dataRoot(home), "opencode.db"), [SID]);
    const diff = path.join(storageRoot(home), "session_diff", `${SID}.json`);
    await writeSynthetic(diff);
    const noopCli: RunCommand = async () => ({ stdout: "", stderr: "" });

    const report = await opencodeAdapter.purge(
      lifecycleTarget("opencode", SID, home),
      depsFor(home, noopCli),
    );
    expect(report).toEqual({});
    expect(report.refused).toBeUndefined();
    const after = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), depsFor(home));
    expect(after.verdict).toBe("present");
    expect(residuesOf(after)).toEqual([
      { category: "opencode.db_row", location: "opencode data: opencode.db: session(id)" },
    ]);
  });
});
