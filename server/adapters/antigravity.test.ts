import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import type { RunCommand } from "../run-command";
import { antigravityAdapter } from "./antigravity";
import { ownershipOfIds } from "./registry";
import type { NativeTarget } from "./types";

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
