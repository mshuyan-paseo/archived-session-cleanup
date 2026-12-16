import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import type { RunCommand } from "../run-command";
import {
  opencodeAdapter,
  resolveOpenCodeDataRoot,
  resolveOpenCodeDbCandidates,
} from "./opencode";
import type { NativeTarget } from "./types";

/**
 * CL-F3/F6/F7 regression: OpenCode 1.19.6 data-root resolution (XDG_DATA_HOME,
 * OPENCODE_DB, channel DBs), independent read-only post-delete DB verification
 * (upstream remove is fail-open) and session-keyed storage residue cleanup.
 *
 * RED LINE: every fixture lives in a fresh mkdtemp home; the real user data
 * root is never read or written.
 */

const SID = "ses_fix2test";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-adapter-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function dataRoot(): string {
  return path.join(home, ".local", "share", "opencode");
}

function storageRoot(): string {
  return path.join(dataRoot(), "storage");
}

function target(sessionId = SID): NativeTarget {
  const record: ArchivedAgentRecord = {
    id: "agent-1",
    provider: "opencode",
    cwd: path.join(home, "project"),
    archivedAt: "2026-12-01T00:00:00.000Z",
    persistence: { provider: "opencode", sessionId },
  };
  return { record, nativeSessionId: sessionId };
}

/** CLI success without any --version spawn (probe injected). */
function successDeps(extra: Record<string, unknown> = {}) {
  const runCommand: RunCommand = async () => ({ stdout: "", stderr: "" });
  return {
    home,
    env: {},
    runCommand,
    openCodeVersion: { supportsStandalone: async () => false },
    ...extra,
  };
}

interface FixtureDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

async function makeSessionDb(dbPath: string, sessionIds: string[]): Promise<void> {
  await mkdir(path.dirname(dbPath), { recursive: true });
  const specifier: string = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as {
    DatabaseSync: new (path: string) => FixtureDb;
  };
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
  const insert = db.prepare("INSERT INTO session (id) VALUES (?)");
  for (const id of sessionIds) insert.run(id);
  db.close();
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("resolveOpenCodeDataRoot (CL-F7)", () => {
  test("defaults to <home>/.local/share/opencode inside the sandbox", () => {
    expect(resolveOpenCodeDataRoot({ home })).toBe(dataRoot());
    expect(resolveOpenCodeDataRoot({ home, env: {} })).toBe(dataRoot());
  });

  test("a non-empty XDG_DATA_HOME in the injected env wins", () => {
    const xdg = path.join(home, "xdg-data");
    expect(resolveOpenCodeDataRoot({ home, env: { XDG_DATA_HOME: xdg } })).toBe(
      path.join(xdg, "opencode"),
    );
    expect(resolveOpenCodeDataRoot({ env: { XDG_DATA_HOME: `  ${xdg}  ` } })).toBe(
      path.join(xdg, "opencode"),
    );
  });

  test("RED LINE: an explicit sandbox home + empty env never escapes to the host XDG", () => {
    vi.stubEnv("XDG_DATA_HOME", path.join(home, "host-xdg-sentinel"));
    expect(resolveOpenCodeDataRoot({ home, env: {} })).toBe(dataRoot());
  });
});

describe("resolveOpenCodeDbCandidates (CL-F7)", () => {
  test("collects the standard DB and every channel variant, ignoring unrelated files", async () => {
    await mkdir(dataRoot(), { recursive: true });
    await writeFile(path.join(dataRoot(), "opencode.db"), "");
    await writeFile(path.join(dataRoot(), "opencode-beta.db"), "");
    await writeFile(path.join(dataRoot(), "opencode-nightly.db"), "");
    await writeFile(path.join(dataRoot(), "unrelated.db"), "");
    const candidates = await resolveOpenCodeDbCandidates({ home, env: {} });
    expect(candidates.sort()).toEqual(
      [
        path.join(dataRoot(), "opencode-beta.db"),
        path.join(dataRoot(), "opencode-nightly.db"),
        path.join(dataRoot(), "opencode.db"),
      ].sort(),
    );
  });

  test("a non-empty OPENCODE_DB override joins the candidates; :memory: does not", async () => {
    const override = path.join(home, "custom", "my.db");
    const withOverride = await resolveOpenCodeDbCandidates({
      home,
      env: { OPENCODE_DB: override },
    });
    expect(withOverride).toContain(override);
    const memory = await resolveOpenCodeDbCandidates({ home, env: { OPENCODE_DB: ":memory:" } });
    expect(memory).not.toContain(":memory:");
    expect(memory).toEqual([path.join(dataRoot(), "opencode.db")]);
  });
});

describe("deleteNative post-delete DB verification (CL-F6)", () => {
  test("CLI success + row gone from the DB reports deleted", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode.db"), ["ses_other"]);
    expect(await opencodeAdapter.deleteNative(target(), successDeps())).toBe("deleted");
  });

  test("CLI success but the row SURVIVES fails closed (upstream fail-open)", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode.db"), [SID]);
    await expect(opencodeAdapter.deleteNative(target(), successDeps())).rejects.toThrow(
      /still present/,
    );
  });

  test("a surviving row in a CHANNEL DB is caught too", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode-beta.db"), [SID]);
    await expect(opencodeAdapter.deleteNative(target(), successDeps())).rejects.toThrow(
      /still present/,
    );
  });

  test("the OPENCODE_DB override DB is verified", async () => {
    const override = path.join(home, "custom", "my.db");
    await makeSessionDb(override, [SID]);
    await expect(
      opencodeAdapter.deleteNative(target(), successDeps({ env: { OPENCODE_DB: override } })),
    ).rejects.toThrow(/still present/);
  });

  test("an unopenable DB means UNVERIFIED, never a false deleted", async () => {
    await mkdir(dataRoot(), { recursive: true });
    await writeFile(path.join(dataRoot(), "opencode.db"), "this is not a sqlite file");
    await expect(opencodeAdapter.deleteNative(target(), successDeps())).rejects.toThrow(
      /unverified/,
    );
  });

  test("no DB at all: nothing to verify, deletion proceeds", async () => {
    expect(await opencodeAdapter.deleteNative(target(), successDeps())).toBe("deleted");
  });
});

describe("deleteNative storage residue cleanup (CL-F3)", () => {
  async function makeResidue(): Promise<{
    diff: string;
    legacy: string;
    messageDir: string;
    partDir: string;
    unrelated: string;
  }> {
    const storage = storageRoot();
    const diff = path.join(storage, "session_diff", `${SID}.json`);
    const legacy = path.join(storage, "session", "info", `${SID}.json`);
    const messageDir = path.join(storage, "message", SID);
    const partDir = path.join(storage, "part", "msg_1");
    const unrelated = path.join(storage, "session_diff", "ses_other.json");
    await mkdir(path.dirname(diff), { recursive: true });
    await mkdir(path.dirname(legacy), { recursive: true });
    await mkdir(messageDir, { recursive: true });
    await mkdir(partDir, { recursive: true });
    await writeFile(diff, "{}");
    await writeFile(legacy, "{}");
    await writeFile(path.join(messageDir, "msg_1.json"), "{}");
    await writeFile(path.join(messageDir, "msg_2.json"), "{}");
    await writeFile(path.join(partDir, "part_1.json"), "{}");
    await mkdir(path.join(storage, "part", "msg_2"), { recursive: true });
    await writeFile(path.join(storage, "part", "msg_2", "part_2.json"), "{}");
    await writeFile(unrelated, "{}");
    // A malformed message file name must never become a delete path.
    await writeFile(path.join(messageDir, "..evil.json"), "{}");
    return { diff, legacy, messageDir, partDir, unrelated };
  }

  test("cleans session_diff, legacy session layouts, message/<sid> and its part dirs; verifies on disk", async () => {
    const residue = await makeResidue();
    expect(await opencodeAdapter.deleteNative(target(), successDeps())).toBe("deleted");
    expect(await exists(residue.diff)).toBe(false);
    expect(await exists(residue.legacy)).toBe(false);
    expect(await exists(residue.messageDir)).toBe(false);
    expect(await exists(residue.partDir)).toBe(false);
    expect(await exists(path.join(storageRoot(), "part", "msg_2"))).toBe(false);
    // Other sessions' residue is untouched.
    expect(await exists(residue.unrelated)).toBe(true);
  });

  test("a symlinked message/<sid> directory is refused; the link target is untouched", async () => {
    const outside = path.join(home, "outside-messages");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "msg_1.json"), "precious");
    await mkdir(path.join(storageRoot(), "message"), { recursive: true });
    await symlink(
      outside,
      path.join(storageRoot(), "message", SID),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(opencodeAdapter.deleteNative(target(), successDeps())).rejects.toThrow(
      /symlink/,
    );
    expect(await exists(path.join(outside, "msg_1.json"))).toBe(true);
  });

  test("absent storage does not block the deletion", async () => {
    expect(await opencodeAdapter.deleteNative(target(), successDeps())).toBe("deleted");
  });
});

describe("deleteNative uninstall probe (CL-F7 fail-closed)", () => {
  const spawnMissing: RunCommand = async () => {
    throw new Error("spawn opencode ENOENT");
  };

  test("CLI missing + every candidate DB absent + empty storage reports missing", async () => {
    const result = await opencodeAdapter.deleteNative(target(), {
      home,
      env: {},
      runCommand: spawnMissing,
    });
    expect(result).toBe("missing");
  });

  test("CLI missing but a CHANNEL DB survives keeps the launch error (never missing)", async () => {
    await makeSessionDb(path.join(dataRoot(), "opencode-beta.db"), [SID]);
    await expect(
      opencodeAdapter.deleteNative(target(), { home, env: {}, runCommand: spawnMissing }),
    ).rejects.toThrow(/ENOENT/);
  });

  test("CLI missing but the OPENCODE_DB override file survives keeps the launch error", async () => {
    const override = path.join(home, "custom", "my.db");
    await makeSessionDb(override, []);
    await expect(
      opencodeAdapter.deleteNative(target(), {
        home,
        env: { OPENCODE_DB: override },
        runCommand: spawnMissing,
      }),
    ).rejects.toThrow(/ENOENT/);
  });

  test("XDG_DATA_HOME redirects the uninstall probe to the env data root", async () => {
    const xdg = path.join(home, "xdg-data");
    await makeSessionDb(path.join(xdg, "opencode", "opencode.db"), [SID]);
    await expect(
      opencodeAdapter.deleteNative(target(), {
        home,
        env: { XDG_DATA_HOME: xdg },
        runCommand: spawnMissing,
      }),
    ).rejects.toThrow(/ENOENT/);
  });
});