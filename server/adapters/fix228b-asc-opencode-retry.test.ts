import { mkdir, mkdtemp, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import { createResidualLedger } from "../cleanup/ledger";
import { createRecordEngine } from "../cleanup/record-engine";
import type { ProviderLifecycleAdapter as FrozenAdapter } from "../cleanup/types";
import type { RunCommand } from "../run-command";
import { opencodeAdapter } from "./opencode";
import { lifecycleTarget, makeAsc232Temp, pathExists, removeTemp } from "./asc232-test-kit";
import type { AdapterDependencies } from "./types";

/**
 * 228-B / ASC-1 regression, migrated to the frozen 229-5 `inspect`/`purge`
 * interface by dispatch 232-A/232 final (the former direct three-state
 * entry points were removed by the service rewrite and the 232 closeout):
 *
 * - a retry whose CLI now answers "session not found" must still clean the
 *   session-keyed storage residue;
 * - a CLI "not found" is only a claim: a surviving DB row or an unverifiable
 *   DB never becomes clean;
 * - `part/<msgId>/` is deleted before `message/<sid>/`, which stays as the
 *   retry index until every part is gone;
 * - a thrown storage error whose text merely contains "not found" is never
 *   re-typed into a missing/clean verdict — the engine re-inspects and keeps
 *   the Paseo record.
 *
 * RED LINE: every fixture lives in a fresh mkdtemp home with synthetic data;
 * the real OpenCode data root is never read or written.
 */

const SID = "ses_fix228b_retry";
const tempDirs: string[] = [];

async function makeTemp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  tempDirs.push(dir);
  return dir;
}

/** Only `rm` is wrapped, solely for the sixths hostile-error-text scenario. */
const rmFaults = vi.hoisted(() => new Map<string, Error>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async rm(...args: Parameters<typeof actual.rm>) {
      const injected = rmFaults.get(path.resolve(String(args[0])));
      if (injected) throw injected;
      return actual.rm(...args);
    },
  };
});

afterEach(async () => {
  rmFaults.clear();
  while (tempDirs.length > 0) await removeTemp(tempDirs.pop()!);
});

function dataRoot(home: string): string {
  return path.join(home, ".local", "share", "opencode");
}
function storageRoot(home: string): string {
  return path.join(home, ".local", "share", "opencode", "storage");
}

function recordFor(home: string): ArchivedAgentRecord {
  return {
    id: "agent-opencode-228b",
    provider: "opencode",
    cwd: home,
    archivedAt: "2026-12-24T00:00:00.000Z",
    persistence: { provider: "opencode", sessionId: SID },
  };
}

async function makeSessionDb(dbPath: string, sessionIds: string[]): Promise<void> {
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
    const insert = db.prepare("INSERT INTO session (id) VALUES (?)");
    for (const id of sessionIds) insert.run(id);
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

function baseDeps(home: string, runCommand: RunCommand): AdapterDependencies {
  return {
    home,
    env: {},
    runCommand,
    openCodeVersion: { supportsStandalone: async () => false },
  };
}

function boundOpenCode(dependencies: AdapterDependencies): FrozenAdapter {
  return {
    id: opencodeAdapter.id,
    matches: (provider) => opencodeAdapter.matches(provider),
    hardDelete: opencodeAdapter.hardDelete,
    inspect: (target) => opencodeAdapter.inspect(target, dependencies),
    purge: (target) => opencodeAdapter.purge(target, dependencies),
  };
}

async function makeEngine(home: string, dependencies: AdapterDependencies) {
  const dir = await makeTemp("fix228b-ledger");
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: () => new Date("2026-12-24T12:00:00.000Z"),
    logger: { warn: () => {} },
  });
  await ledger.load();
  const adapter = boundOpenCode(dependencies);
  const paseoDeletedIds: string[] = [];
  const engine = createRecordEngine({
    ledger,
    getAdapter: (provider) => (provider === "opencode" ? adapter : null),
    deletePaseoAgent: async (record) => {
      paseoDeletedIds.push(record.id);
    },
    now: () => new Date("2026-12-24T12:00:00.000Z"),
  });
  return { engine, ledger, paseoDeletedIds };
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
}

/** CLI-leaves-behind storage residue: diff, legacy layout, message index, parts. */
async function makeResidue(home: string): Promise<Fixture> {
  const storage = storageRoot(home);
  const diff = path.join(storage, "session_diff", `${SID}.json`);
  const legacy = path.join(storage, "session", "info", `${SID}.json`);
  const messageDir = path.join(storage, "message", SID);
  const partDir = path.join(storage, "part", "msg_228b_1");
  const part2Dir = path.join(storage, "part", "msg_228b_2");
  const unrelated = path.join(storage, "session_diff", "ses_other_228b.json");
  const outside = path.join(home, "outside-opencode-messages");
  const outsidePayload = path.join(outside, "msg_228b_1.json");
  await mkdir(path.dirname(diff), { recursive: true });
  await mkdir(path.dirname(legacy), { recursive: true });
  await mkdir(partDir, { recursive: true });
  await mkdir(part2Dir, { recursive: true });
  await writeFile(diff, "{}");
  await writeFile(legacy, "{}");
  await writeFile(unrelated, "{}");
  await writeFile(path.join(partDir, "part_1.json"), "{}");
  await writeFile(path.join(part2Dir, "part_2.json"), "{}");
  await mkdir(messageDir, { recursive: true });
  await writeFile(path.join(messageDir, "msg_228b_1.json"), "{}");
  await writeFile(path.join(messageDir, "msg_228b_2.json"), "{}");
  await mkdir(outside, { recursive: true });
  await writeFile(outsidePayload, "precious synthetic payload");
  return { diff, legacy, messageDir, partDir, part2Dir, unrelated, outside, outsidePayload };
}

async function removeDirectoryLink(link: string): Promise<void> {
  if (process.platform === "win32") await rmdir(link);
  else await unlink(link);
}

describe("228-B ASC-1 migrated to inspect/purge: OpenCode not-found retries never skip residue cleanup", () => {
  test("1. two failed retries keep the Paseo record and all residue; only the clean third retry deletes Paseo", async () => {
    const home = await makeTemp("fix228b-retry");
    const dbPath = path.join(dataRoot(home), "opencode.db");
    await makeSessionDb(dbPath, [SID, "ses_other_228b"]);
    const residue = await makeResidue(home);
    let cliCalls = 0;
    const runCommand: RunCommand = async () => {
      cliCalls += 1;
      if (cliCalls === 1) throw new Error("Error: database is locked (another process is using it)");
      if (cliCalls === 2) throw new Error("EBUSY: resource busy or locked");
      deleteSessionRow(dbPath, SID);
      return { stdout: "", stderr: "" };
    };
    const deps = baseDeps(home, runCommand);
    const { engine, paseoDeletedIds } = await makeEngine(home, deps);

    for (let attempt = 1; attempt <= 2; attempt++) {
      const receipt = await engine.cleanupArchived(recordFor(home));
      expect(receipt.status).toBe("failed");
      expect(receipt.providerDeleted).toBe(false);
      expect(receipt.paseoDeleted).toBe(false);
      expect(paseoDeletedIds).toEqual([]);
      expect(cliCalls).toBe(attempt);
      // Nothing was deleted on a failed attempt; the CLI failure is in the receipt.
      expect(await pathExists(residue.diff)).toBe(true);
      expect(await pathExists(residue.legacy)).toBe(true);
      expect(await pathExists(residue.messageDir)).toBe(true);
      expect(await pathExists(residue.partDir)).toBe(true);
      expect(await pathExists(residue.part2Dir)).toBe(true);
      expect(receipt.error).toMatch(/locked|EBUSY|busy/);
    }

    const third = await engine.cleanupArchived(recordFor(home));
    expect(cliCalls).toBe(3);
    expect(third.status).toBe("deleted");
    expect(third.providerDeleted).toBe(true);
    expect(third.paseoDeleted).toBe(true);
    expect(third.nativeClean).toBe(true);
    expect(third.error).toBeNull();
    expect(paseoDeletedIds).toEqual(["agent-opencode-228b"]);
    for (const p of [residue.diff, residue.legacy, residue.messageDir, residue.partDir, residue.part2Dir]) {
      expect(await pathExists(p)).toBe(false);
    }
    expect(await pathExists(residue.unrelated)).toBe(true);
    expect(await pathExists(residue.outsidePayload)).toBe(true);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps)).toEqual({ verdict: "clean" });
  });

  test("2. CLI says not found but the DB row survives: storage cleanup may run, yet fresh inspect stays present, purge reports no clean, and the Paseo record is retained", async () => {
    const home = await makeTemp("fix228b-row-survives");
    const dbPath = path.join(dataRoot(home), "opencode.db");
    await makeSessionDb(dbPath, [SID]);
    const residue = await makeResidue(home);
    let cliCalls = 0;
    const runCommand: RunCommand = async () => {
      cliCalls += 1;
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const deps = baseDeps(home, runCommand);

    const before = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps);
    expect(before.verdict).toBe("present");
    // Deletion-only purge swallows the CLI's "not found" claim as a claim and
    // cleans storage residue; it never returns a verdict.
    expect(await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), deps)).toEqual({});
    expect(cliCalls).toBe(1);
    expect(await pathExists(residue.diff)).toBe(false);
    expect(await pathExists(residue.messageDir)).toBe(false);
    expect(await pathExists(residue.partDir)).toBe(false);
    expect(await pathExists(residue.unrelated)).toBe(true);
    // The surviving DB row still blocks: fresh inspect is present, never clean.
    const after = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps);
    expect(after.verdict).toBe("present");
    expect(after.verdict === "present" ? after.residues : []).toEqual([
      { category: "opencode.db_row", location: "opencode data: opencode.db: session(id)" },
    ]);

    const { engine, paseoDeletedIds } = await makeEngine(home, deps);
    const receipt = await engine.cleanupArchived(recordFor(home));
    expect(cliCalls).toBe(2);
    expect(receipt.status).toBe("failed");
    expect(receipt.providerDeleted).toBe(false);
    expect(receipt.paseoDeleted).toBe(false);
    expect(receipt.nativeClean).toBe(false);
    expect(receipt.error).toMatch(/残留/);
    expect(receipt.residues).toEqual([
      { category: "opencode.db_row", location: "opencode data: opencode.db: session(id)" },
    ]);
    expect(paseoDeletedIds).toEqual([]);
  });

  test("3. CLI says not found, DB row is really gone and storage cleanup succeeds: purge returns {} only after removing all residue, inspect is clean, engine then deletes Paseo", async () => {
    const home = await makeTemp("fix228b-clean");
    await makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other_228b"]);
    const residue = await makeResidue(home);
    let cliCalls = 0;
    const runCommand: RunCommand = async () => {
      cliCalls += 1;
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const deps = baseDeps(home, runCommand);

    expect(await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), deps)).toEqual({});
    expect(cliCalls).toBe(1);
    for (const p of [residue.diff, residue.legacy, residue.messageDir, residue.partDir, residue.part2Dir]) {
      expect(await pathExists(p)).toBe(false);
    }
    expect(await pathExists(residue.unrelated)).toBe(true);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps)).toEqual({ verdict: "clean" });

    // Recreate the storage-only residue and drive the full archived flow.
    await makeResidue(home);
    const { engine, paseoDeletedIds } = await makeEngine(home, deps);
    const receipt = await engine.cleanupArchived(recordFor(home));
    expect(cliCalls).toBe(2);
    expect(receipt.status).toBe("deleted");
    expect(receipt.providerDeleted).toBe(true);
    expect(receipt.paseoDeleted).toBe(true);
    expect(receipt.nativeClean).toBe(true);
    expect(paseoDeletedIds).toEqual(["agent-opencode-228b"]);
    expect(await pathExists(residue.messageDir)).toBe(false);
    expect(await pathExists(residue.part2Dir)).toBe(false);
  });

  test("4. CLI says not found while the DB cannot be verified: terminal unknown, zero CLI calls, zero Paseo deletion", async () => {
    const home = await makeTemp("fix228b-unverified");
    await mkdir(dataRoot(home), { recursive: true });
    await writeFile(path.join(dataRoot(home), "opencode.db"), "this is not a sqlite file", "utf8");
    let cliCalls = 0;
    const runCommand: RunCommand = async () => {
      cliCalls += 1;
      throw new Error(`Error: Session not found: ${SID}`);
    };
    const deps = baseDeps(home, runCommand);
    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps);
    expect(inspected).toMatchObject({ verdict: "unknown", terminal: true });
    expect((inspected as { reason: string }).reason).toMatch(/无法只读|无法核实|损坏|not a database/);

    const { engine, paseoDeletedIds } = await makeEngine(home, deps);
    const receipt = await engine.cleanupArchived(recordFor(home));
    expect(cliCalls).toBe(0);
    expect(receipt.status).toBe("needs_attention");
    expect(receipt.providerDeleted).toBe(false);
    expect(receipt.paseoDeleted).toBe(false);
    expect(receipt.nativeClean).toBe(false);
    expect(paseoDeletedIds).toEqual([]);
    expect((await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps)).verdict).toBe("unknown");
  });

  test("5. a part/<msgId> symlink obstacle refuses with message/<sid> kept as the retry index; retry still refuses, and after the obstacle is cleared every part is removed before the index", async () => {
    const home = await makeTemp("fix228b-part-order");
    await makeSessionDb(path.join(dataRoot(home), "opencode.db"), ["ses_other_228b"]);
    const storage = storageRoot(home);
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
    const deps = baseDeps(home, runCommand);

    const inspected = await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps);
    expect(inspected.verdict).toBe("present");
    expect(inspected.verdict === "present" ? inspected.residues : []).toContainEqual({
      category: "opencode.part",
      location: "storage/part/msg_228b_2/（符号链接，拒绝清理）",
    });

    const first = await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), deps);
    expect(first.refused?.reason).toMatch(/msg_228b_2.*符号链接/);
    expect(cliCalls).toBe(1);
    expect(await pathExists(partDir)).toBe(true);
    expect(await pathExists(messageDir)).toBe(true);
    expect(await pathExists(outsidePayload)).toBe(true);

    const second = await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), deps);
    expect(second.refused?.reason).toMatch(/msg_228b_2.*符号链接/);
    expect(cliCalls).toBe(2);
    expect(await pathExists(messageDir)).toBe(true);

    await removeDirectoryLink(blockedPart);
    const third = await opencodeAdapter.purge(lifecycleTarget("opencode", SID, home), deps);
    expect(third).toEqual({});
    expect(cliCalls).toBe(3);
    expect(await pathExists(partDir)).toBe(false);
    expect(await pathExists(messageDir)).toBe(false);
    expect(await pathExists(outsidePayload)).toBe(true);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", SID), deps)).toEqual({ verdict: "clean" });
  });

  test("6. a thrown storage error whose text contains 'not found' is never re-typed: purge rejects, engine re-inspects and keeps the record failed, retry after clearing succeeds", async () => {
    const hostileHome = await mkdtemp(path.join(tmpdir(), "paseo-asc-opencode-not found-"));
    tempDirs.push(hostileHome);
    await makeSessionDb(path.join(dataRoot(hostileHome), "opencode.db"), ["ses_other_228b"]);
    const storage = storageRoot(hostileHome);
    const messageDir = path.join(storage, "message", SID);
    const partDir = path.join(storage, "part", "msg_228b_1");
    const precious = path.join(partDir, "precious-part.bin");
    await mkdir(messageDir, { recursive: true });
    await writeFile(path.join(messageDir, "msg_228b_1.json"), "{}");
    await mkdir(partDir, { recursive: true });
    await writeFile(precious, "precious synthetic payload");
    const runCommand: RunCommand = async () => ({ stdout: "", stderr: "" });
    const deps = baseDeps(hostileHome, runCommand);
    const hostileRecord = recordFor(hostileHome);

    // Error text includes the hostile home directory name "not found".
    rmFaults.set(
      path.resolve(partDir),
      Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${partDir}'`), { code: "EBUSY" }),
    );
    await expect(
      opencodeAdapter.purge(lifecycleTarget("opencode", SID, hostileHome), deps),
    ).rejects.toThrow(/not found/);
    expect(await pathExists(precious)).toBe(true);
    expect(await pathExists(messageDir)).toBe(true);

    const { engine, paseoDeletedIds } = await makeEngine(hostileHome, deps);
    const failed = await engine.cleanupArchived(hostileRecord);
    expect(failed.status).toBe("failed");
    expect(failed.providerDeleted).toBe(false);
    expect(failed.paseoDeleted).toBe(false);
    expect(failed.nativeClean).toBe(false);
    expect(failed.error).toMatch(/清理执行失败/);
    expect(failed.error).toMatch(/not found|EBUSY|busy|locked/);
    expect(paseoDeletedIds).toEqual([]);
    expect(await pathExists(precious)).toBe(true);
    expect(await pathExists(messageDir)).toBe(true);

    rmFaults.clear();
    const recovered = await engine.cleanupArchived(hostileRecord);
    expect(recovered.status).toBe("deleted");
    expect(recovered.providerDeleted).toBe(true);
    expect(recovered.paseoDeleted).toBe(true);
    expect(paseoDeletedIds).toEqual(["agent-opencode-228b"]);
    expect(await pathExists(partDir)).toBe(false);
    expect(await pathExists(messageDir)).toBe(false);
    expect((await stat(path.join(dataRoot(hostileHome), "opencode.db"))).isFile()).toBe(true);
  });
});
