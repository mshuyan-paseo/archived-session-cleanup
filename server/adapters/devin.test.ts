import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import type { RunCommand } from "../run-command";
import {
  DEVIN_TITLE_GENERATION_PREFIX,
  devinAdapter,
  isDevinEphemeralCandidate,
} from "./devin";
import { ownershipOfIds } from "./registry";
import type { NativeTarget } from "./types";

const SLUG = "private-parsnip";

let root: string;
let cwd: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "paseo-devin-"));
  cwd = path.join(root, "project");
  await mkdir(cwd, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function recordWith(sessionId: string, nativeHandle?: string): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider: "devin",
    cwd,
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: {
      provider: "devin",
      sessionId,
      ...(nativeHandle !== undefined ? { nativeHandle } : {}),
    },
  };
}

function targetFor(record: ArchivedAgentRecord): NativeTarget {
  return { record, nativeSessionId: devinAdapter.extractNativeSessionId(record) };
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

describe("devinAdapter", () => {
  test("matches devin only and prefers nativeHandle when extracting", () => {
    expect(devinAdapter.matches("devin")).toBe(true);
    expect(devinAdapter.matches("codex")).toBe(false);
    expect(devinAdapter.extractNativeSessionId(recordWith("session-slug", "handle-slug"))).toBe(
      "handle-slug",
    );
    expect(devinAdapter.extractNativeSessionId(recordWith("session-slug"))).toBe("session-slug");
  });

  test("deletes through devin rm with --force", async () => {
    const { calls, runCommand } = recordingRunCommand({ stdout: "Removed session", stderr: "" });
    const result = await devinAdapter.deleteNative(targetFor(recordWith(SLUG)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("deleted");
    expect(calls).toHaveLength(1);
    expect(path.basename(calls[0]!.command)).toMatch(/^devin(\.cmd|\.exe)?$/);
    expect(calls[0]!.args).toEqual(["rm", SLUG, "--force"]);
  });

  test("treats 'not found' output as missing", async () => {
    const { runCommand } = recordingRunCommand({ stdout: "Session not found", stderr: "" });
    const result = await devinAdapter.deleteNative(targetFor(recordWith(SLUG)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("missing");
  });

  test("treats a missing-session error as missing", async () => {
    const { runCommand } = recordingRunCommand(new Error("Session not found"));
    const result = await devinAdapter.deleteNative(targetFor(recordWith(SLUG)), {
      runCommand,
      env: {},
    });
    expect(result).toBe("missing");
  });

  test.each(["../x", "a b"])("refuses unsafe id %s before calling the CLI", async (badId) => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      return { stdout: "", stderr: "" };
    };
    await expect(
      devinAdapter.deleteNative(targetFor(recordWith(badId)), { runCommand, env: {} }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("isDevinEphemeralCandidate", () => {
  const now = 1_000_000;
  const active = ownershipOfIds(["owned-slug"]);
  const isOwned = (id: string) => active.has("devin", id);
  const title = `${DEVIN_TITLE_GENERATION_PREFIX} a cool feature`;

  test("matches an idle title-generation session (121s > 120s)", () => {
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title, lastActivityAt: now - 121 }, isOwned, now),
    ).toBe(true);
  });

  test("rejects a session idle only 119s (below the default 120s)", () => {
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title, lastActivityAt: now - 119 }, isOwned, now),
    ).toBe(false);
  });

  test("rejects exactly at the 120s boundary (strictly greater)", () => {
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title, lastActivityAt: now - 120 }, isOwned, now),
    ).toBe(false);
  });

  test("rejects a non-matching title", () => {
    expect(
      isDevinEphemeralCandidate(
        { id: SLUG, title: "Regular work session", lastActivityAt: now - 300 },
        isOwned,
        now,
      ),
    ).toBe(false);
  });

  test("rejects an active/owned session", () => {
    expect(
      isDevinEphemeralCandidate({ id: "owned-slug", title, lastActivityAt: now - 300 }, isOwned, now),
    ).toBe(false);
  });

  test("rejects a non-finite lastActivityAt", () => {
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title, lastActivityAt: Number.NaN }, isOwned, now),
    ).toBe(false);
  });

  test("rejects a null title", () => {
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title: null, lastActivityAt: now - 300 }, isOwned, now),
    ).toBe(false);
  });

  test("honors a custom idleSeconds threshold", () => {
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title, lastActivityAt: now - 121 }, isOwned, now, 200),
    ).toBe(false);
    expect(
      isDevinEphemeralCandidate({ id: SLUG, title, lastActivityAt: now - 201 }, isOwned, now, 200),
    ).toBe(true);
  });
});

describe("devinAdapter.scanEphemeralOrphans", () => {
  test("reports idle title-generation sessions and respects filters", async () => {
    const appdata = path.join(root, "AppData", "Roaming");
    const dbDir = path.join(appdata, "devin", "cli");
    await mkdir(dbDir, { recursive: true });
    const db = await openFixtureDb(path.join(dbDir, "sessions.db"));
    db.exec("CREATE TABLE sessions (id TEXT, title TEXT, last_activity_at INTEGER)");
    const insert = db.prepare("INSERT INTO sessions (id, title, last_activity_at) VALUES (?, ?, ?)");
    const now = Math.floor(Date.now() / 1000);
    const longTitle = `${DEVIN_TITLE_GENERATION_PREFIX} ${"feature-".repeat(20)}`;
    insert.run("idle-orphan", longTitle, now - 300); // hit
    insert.run("fresh-gen", longTitle, now - 30); // too fresh
    insert.run("normal-title", "Regular work", now - 300); // not title-generation
    insert.run("owned-gen", longTitle, now - 300); // active/owned
    db.close();

    const result = await devinAdapter.scanEphemeralOrphans!({
      home: root,
      env: { APPDATA: appdata },
      activeNativeSessionIds: ownershipOfIds(["owned-gen"]),
    });
    expect(result.warnings).toEqual([]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.provider).toBe("devin");
    expect(result.items[0]!.nativeSessionId).toBe("idle-orphan");
    expect(result.items[0]!.reason).toBe("title_generation_session");
    expect(result.items[0]!.detail).toBe(longTitle.slice(0, 80));
    expect(result.items[0]!.detail).toHaveLength(80);
  });

  test("returns a clean empty result when the database is missing", async () => {
    const result = await devinAdapter.scanEphemeralOrphans!({
      home: root,
      env: { APPDATA: path.join(root, "AppData", "Roaming") },
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result).toEqual({ items: [], warnings: [] });
  });

  test("non-Windows without an explicit APPDATA has nothing to scan", async () => {
    const result = await devinAdapter.scanEphemeralOrphans!({
      home: root,
      env: {},
      platform: "linux",
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result).toEqual({ items: [], warnings: [] });
  });

  test("an existing but corrupt database surfaces a warning instead of silence", async () => {
    const appdata = path.join(root, "AppData", "Roaming");
    const dbDir = path.join(appdata, "devin", "cli");
    await mkdir(dbDir, { recursive: true });
    await writeFile(path.join(dbDir, "sessions.db"), "this is not a sqlite file");
    const result = await devinAdapter.scanEphemeralOrphans!({
      home: root,
      env: { APPDATA: appdata },
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("devin session scan failed");
  });

  test("an existing database with a changed schema surfaces a warning", async () => {
    const appdata = path.join(root, "AppData", "Roaming");
    const dbDir = path.join(appdata, "devin", "cli");
    await mkdir(dbDir, { recursive: true });
    const db = await openFixtureDb(path.join(dbDir, "sessions.db"));
    db.exec("CREATE TABLE unrelated_table (x TEXT)");
    db.close();
    const result = await devinAdapter.scanEphemeralOrphans!({
      home: root,
      env: { APPDATA: appdata },
      activeNativeSessionIds: ownershipOfIds([]),
    });
    expect(result.items).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("devin session scan failed");
  });
});
