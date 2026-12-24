import { mkdir, mkdtemp, readdir, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { cleanupArchivedAgent, type ArchivedAgentRecord } from "../cleanup";
import type { RunCommand } from "../run-command";
import { opencodeAdapter } from "./opencode";
import { deleteProviderSession } from "./registry";
import type { AdapterDependencies } from "./types";

/**
 * 228-B / ASC-1 regression: an OpenCode retry whose CLI now answers
 * "session not found" must still verify the DB row read-only, still clean the
 * session-keyed storage residue, and must NEVER report "missing" while a row
 * survives or while storage cleanup keeps failing (the Paseo record and the
 * residual queue stay retryable until everything is really gone).
 *
 * RED LINE: every fixture lives in a fresh mkdtemp home; the real OpenCode
 * data root is never read or written.
 */

const SID = "ses_fix228b_retry";
let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-asc-opencode-228b-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function dataRoot(): string {
  return path.join(home, ".local", "share", "opencode");
}

function storageRoot(): string {
  return path.join(dataRoot(), "storage");
}

function record(): ArchivedAgentRecord {
  return {
    id: "agent-opencode-228b",
    provider: "opencode",
    cwd: path.join(home, "project"),
    archivedAt: "2026-12-24T00:00:00.000Z",
    persistence: { provider: "opencode", sessionId: SID },
  };
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function makeSessionDb(dbPath: string, sessionIds: string[]): Promise<void> {
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
  const insert = db.prepare("INSERT INTO session (id) VALUES (?)");
  for (const id of sessionIds) insert.run(id);
  db.close();
}

function baseDeps(runCommand: RunCommand): AdapterDependencies {
  return {
    home,
    env: {},
    runCommand,
    openCodeVersion: { supportsStandalone: async () => false },
  };
}

interface Fixture {
  diff: string;
  legacy: string;
  messageDir: string;
  partDir: string;
  part2Dir: string;
  unrelated: string;
  outside: string;
  outsidePayload: string;
  messageLink: string;
}

/**
 * Storage residue the real CLI leaves behind: session_diff, a legacy session
 * layout file, message/<sid>/ with message JSON files, and the part/<msgId>/
 * directories keyed by those message ids. `message/<sid>` is a real directory
 * junction/symlink to an outside payload for the transient-obstacle scenario.
 */
async function makeResidue(withMessageLink: boolean): Promise<Fixture> {
  const storage = storageRoot();
  const diff = path.join(storage, "session_diff", `${SID}.json`);
  const legacy = path.join(storage, "session", "info", `${SID}.json`);
  const messageDir = path.join(storage, "message", SID);
  const partDir = path.join(storage, "part", "msg_228b_1");
  const part2Dir = path.join(storage, "part", "msg_228b_2");
  const unrelated = path.join(storage, "session_diff", "ses_other_228b.json");
  const outside = path.join(home, "outside-opencode-messages");
  const outsidePayload = path.join(outside, "msg_228b_1.json");
  const messageLink = messageDir;
  await mkdir(path.dirname(diff), { recursive: true });
  await mkdir(path.dirname(legacy), { recursive: true });
  await mkdir(path.join(storage, "message"), { recursive: true });
  await writeFile(diff, "{}");
  await writeFile(legacy, "{}");
  await writeFile(unrelated, "{}");
  if (withMessageLink) {
    await mkdir(outside, { recursive: true });
    await writeFile(outsidePayload, "precious synthetic payload");
    await symlink(outside, messageDir, process.platform === "win32" ? "junction" : "dir");
  } else {
    await mkdir(partDir, { recursive: true });
    await mkdir(part2Dir, { recursive: true });
    await writeFile(path.join(partDir, "part_1.json"), "{}");
    await writeFile(path.join(part2Dir, "part_2.json"), "{}");
    await mkdir(messageDir, { recursive: true });
    await writeFile(path.join(messageDir, "msg_228b_1.json"), "{}");
    await writeFile(path.join(messageDir, "msg_228b_2.json"), "{}");
  }
  return { diff, legacy, messageDir, partDir, part2Dir, unrelated, outside, outsidePayload, messageLink };
}

/** Remove ONLY the junction/symlink entry; the outside payload is untouched. */
async function removeLink(linkPath: string): Promise<void> {
  if (process.platform === "win32") await rmdir(linkPath);
  else await unlink(linkPath);
}

describe("228-B ASC-1: OpenCode CLI not-found retries never skip residue cleanup", () => {
  test("two failed retries keep the Paseo record and residue; only the clean third retry reports missing and deletes it", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode.db"), [SID, "ses_other_228b"]);
    const residue = await makeResidue(true);
    const cliCalls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      cliCalls.push([...args]);
      // Attempt 1: the upstream CLI really removes the DB row, then exits 0.
      if (cliCalls.length === 1) {
        const db = new DatabaseSync(path.join(dataRoot(), "opencode.db"));
        db.prepare("DELETE FROM session WHERE id = ?").run(SID);
        db.close();
        return { stdout: "", stderr: "" };
      }
      // Later attempts: the DB row is already gone, so the real CLI fails with not found.
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const deps = baseDeps(runCommand);
    const paseoDeletedIds: string[] = [];
    const providerResults: string[] = [];
    const runCleanup = () =>
      cleanupArchivedAgent({
        record: record(),
        allRecords: [record()],
        dependencies: {
          deleteProviderSession: async (target) => {
            const result = await deleteProviderSession(target, deps);
            providerResults.push(result);
            return result;
          },
          deletePaseoAgent: async (agentId) => {
            paseoDeletedIds.push(agentId);
          },
        },
      });

    // Attempt 1: CLI success + DB row really gone, but storage/message/<sid> is a
    // junction the cleanup refuses; session_diff was already removed before the failure.
    const first = await runCleanup();
    expect(first.status).toBe("provider_failed");
    expect(first.paseoDeleted).toBe(false);
    expect(first.providerDeleted).toBe(false);
    // cleanupArchivedAgent returns the display-sanitized refusal text (the raw
    // adapter rejection is asserted verbatim in the sweep test below).
    expect(first.error).toMatch(/Refusing OpenCode storage cleanup/);
    expect(paseoDeletedIds).toEqual([]);
    expect(providerResults).toEqual([]);
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0]).toEqual(["session", "delete", SID]);
    expect(await exists(residue.diff)).toBe(false);
    expect(await exists(residue.outsidePayload)).toBe(true);

    // Attempt 2: the CLI now reports not found. The DB row IS gone, but the same
    // storage obstacle still fails cleanup: the retry must throw, never "missing".
    const second = await runCleanup();
    expect(cliCalls).toHaveLength(2);
    expect(cliCalls[1]).toEqual(["session", "delete", SID]);
    expect(second.status).toBe("provider_failed");
    expect(second.paseoDeleted).toBe(false);
    expect(second.providerDeleted).toBe(false);
    expect(second.error).toMatch(/Refusing OpenCode storage cleanup/);
    expect(paseoDeletedIds).toEqual([]);
    expect(providerResults).toEqual([]);
    expect(await exists(residue.outsidePayload)).toBe(true);
    expect((await readdir(path.join(storageRoot(), "message"))).includes(SID)).toBe(true);

    // Obstacle removed by the user/OS: the third attempt must now clean everything,
    // report "missing", and only then delete the Paseo record.
    await removeLink(residue.messageLink);
    expect(await exists(residue.outsidePayload)).toBe(true);
    const third = await runCleanup();
    expect(cliCalls).toHaveLength(3);
    expect(providerResults).toEqual(["missing"]);
    expect(third.status).toBe("deleted");
    expect(third.providerDeleted).toBe(true);
    expect(third.paseoDeleted).toBe(true);
    expect(third.error).toBeNull();
    expect(paseoDeletedIds).toEqual(["agent-opencode-228b"]);
    expect(await exists(residue.legacy)).toBe(false);
    expect(await exists(residue.partDir)).toBe(false);
    expect(await exists(residue.part2Dir)).toBe(false);
    expect(await exists(residue.outsidePayload)).toBe(true);
    expect(await exists(residue.unrelated)).toBe(true);
  });

  test("CLI says not found but the DB row survives: throws still-present, never returns missing, touches no storage and keeps the Paseo record", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode.db"), [SID]);
    const residue = await makeResidue(false);
    const runCommand: RunCommand = async () => {
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const deps = baseDeps(runCommand);
    await expect(deleteProviderSession(record(), deps)).rejects.toThrow(/still present/);
    expect(await exists(residue.diff)).toBe(true);
    expect(await exists(residue.legacy)).toBe(true);
    expect(await exists(path.join(residue.messageDir, "msg_228b_1.json"))).toBe(true);

    const paseoDeletedIds: string[] = [];
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [record()],
      dependencies: {
        deleteProviderSession: (target) => deleteProviderSession(target, deps),
        deletePaseoAgent: async (id) => {
          paseoDeletedIds.push(id);
        },
      },
    });
    expect(result.status).toBe("provider_failed");
    expect(result.paseoDeleted).toBe(false);
    expect(result.providerDeleted).toBe(false);
    expect(result.error).toMatch(/still present/);
    expect(paseoDeletedIds).toEqual([]);
  });

  test("CLI says not found, DB row is really gone and storage cleanup succeeds: all session residue is removed before missing is returned", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode.db"), ["ses_other_228b"]);
    const residue = await makeResidue(false);
    const runCommand: RunCommand = async () => {
      throw new Error(`Error: Session not found: ${SID}`);
    };
    expect(await deleteProviderSession(record(), baseDeps(runCommand))).toBe("missing");
    expect(await exists(residue.diff)).toBe(false);
    expect(await exists(residue.legacy)).toBe(false);
    expect(await exists(residue.messageDir)).toBe(false);
    expect(await exists(residue.partDir)).toBe(false);
    expect(await exists(residue.part2Dir)).toBe(false);
    expect(await exists(residue.unrelated)).toBe(true);
  });

  test("CLI says not found while the DB cannot be verified: fails closed as unverified, never missing", async () => {
    await mkdir(dataRoot(), { recursive: true });
    await writeFile(path.join(dataRoot(), "opencode.db"), "this is not a sqlite file");
    const runCommand: RunCommand = async () => {
      throw new Error(`Error: Session not found: ${SID}`);
    };
    await expect(deleteProviderSession(record(), baseDeps(runCommand))).rejects.toThrow(/unverified/);
  });

  test("a mid-cleanup failure on part/<msgId> keeps message/<sid> as the retry index; the not-found retry still fails until the obstacle is cleared, then cleans every part before missing", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode.db"), ["ses_other_228b"]);
    const storage = storageRoot();
    const messageDir = path.join(storage, "message", SID);
    const partDir = path.join(storage, "part", "msg_228b_1");
    const blockedPart = path.join(storage, "part", "msg_228b_2");
    const outside = path.join(home, "outside-part-payload");
    const outsidePayload = path.join(outside, "precious-part.bin");
    await mkdir(messageDir, { recursive: true });
    await writeFile(path.join(messageDir, "msg_228b_1.json"), "{}");
    await writeFile(path.join(messageDir, "msg_228b_2.json"), "{}");
    await mkdir(partDir, { recursive: true });
    await writeFile(path.join(partDir, "part_1.json"), "{}");
    await mkdir(outside, { recursive: true });
    await writeFile(outsidePayload, "precious synthetic part payload");
    await symlink(outside, blockedPart, process.platform === "win32" ? "junction" : "dir");
    let cliCalls = 0;
    const runCommand: RunCommand = async () => {
      cliCalls += 1;
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const deps = baseDeps(runCommand);

    // Attempt 1: msg_228b_1.json part is removed, then part/<msg_228b_2> is refused.
    await expect(deleteProviderSession(record(), deps)).rejects.toThrow(/symlink/);
    expect(cliCalls).toBe(1);
    expect(await exists(partDir)).toBe(false);
    expect(await exists(messageDir)).toBe(true);
    expect(await exists(outsidePayload)).toBe(true);

    // Attempt 2: CLI not found, DB row gone; cleanup runs again and still fails.
    await expect(deleteProviderSession(record(), deps)).rejects.toThrow(/symlink/);
    expect(cliCalls).toBe(2);
    expect(await exists(messageDir)).toBe(true);

    // Obstacle cleared: the third cleanup removes every part and the message index last.
    await removeLink(blockedPart);
    expect(await deleteProviderSession(record(), deps)).toBe("missing");
    expect(cliCalls).toBe(3);
    expect(await exists(partDir)).toBe(false);
    expect(await exists(messageDir)).toBe(false);
    expect(await exists(outsidePayload)).toBe(true);
  });
});

describe("228-B ASC-1 sweep: thrown cleanup errors are never re-typed from free text", () => {
  test("deleteProviderSession propagates an adapter failure that merely mentions a missing-session phrase", async () => {
    // The fixture directory name contains "not found": the refusal error text therefore
    // contains the phrase too. A generic error->missing re-classifier would turn this
    // failed cleanup (DB row gone, junction residue kept) into a false final success.
    const hostileHome = await mkdtemp(path.join(tmpdir(), "paseo-asc-opencode-not found-"));
    try {
      const storage = path.join(hostileHome, ".local", "share", "opencode", "storage");
      const outside = path.join(hostileHome, "outside");
      await mkdir(path.join(storage, "message"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(path.join(outside, "msg.json"), "precious");
      await symlink(outside, path.join(storage, "message", SID), process.platform === "win32" ? "junction" : "dir");
      const runCommand: RunCommand = async () => ({ stdout: "", stderr: "" });
      const hostileRecord = { ...record(), cwd: path.join(hostileHome, "project") };
      const deps: AdapterDependencies = {
        home: hostileHome,
        env: {},
        runCommand,
        openCodeVersion: { supportsStandalone: async () => false },
      };
      await expect(deleteProviderSession(hostileRecord, deps)).rejects.toThrow(/symlink/);
      expect(await exists(path.join(outside, "msg.json"))).toBe(true);
      // Direct adapter agreement: the same failure is an error, not a result.
      await expect(
        opencodeAdapter.deleteNative!({ record: hostileRecord, nativeSessionId: SID }, deps),
      ).rejects.toThrow(/symlink/);
    } finally {
      await rm(hostileHome, { recursive: true, force: true });
    }
  });
});
