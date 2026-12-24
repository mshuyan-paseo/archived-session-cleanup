import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { antigravityAdapter } from "./antigravity";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { dshAdapter } from "./dsh";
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

/**
 * Dispatch 232-A fault injection: only `lstat`, `stat`, `readdir` and `rm` are
 * wrapped so tests can deterministically raise real errno-shaped failures.
 * Every other fs function and all non-faulted calls go straight to the real
 * implementation; all fixtures are fresh mkdtemp directories with synthetic
 * data.
 */
const faults = vi.hoisted(() => ({
  lstat: new Map<string, Error>(),
  stat: new Map<string, Error>(),
  readdir: new Map<string, Error>(),
  rm: new Map<string, Error>(),
  noopRm: new Set<string>(),
  afterRm: new Map<string, () => Promise<void>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrap = (name: "lstat" | "stat" | "readdir" | "rm") => {
    return async (...args: any[]): Promise<any> => {
      const key = String(args[0]);
      const injected = faults[name].get(key);
      if (injected) throw injected;
      if (name === "rm" && faults.noopRm.has(key)) return undefined;
      const result = await (actual[name] as any)(...args);
      if (name === "rm") {
        const hook = faults.afterRm.get(key);
        if (hook) {
          faults.afterRm.delete(key);
          await hook();
        }
      }
      return result;
    };
  };
  return {
    ...actual,
    lstat: wrap("lstat"),
    stat: wrap("stat"),
    readdir: wrap("readdir"),
    rm: wrap("rm"),
  };
});

const temps: string[] = [];
async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  for (const map of [faults.lstat, faults.stat, faults.readdir, faults.rm, faults.afterRm]) {
    map.clear();
  }
  faults.noopRm.clear();
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

function fsError(code: string, message?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message ?? `${code}: injected synthetic filesystem fault`), { code });
}

describe("232-A inspect read errors: transient contention is retryable unknown, plain read failures are terminal unknown", () => {
  it("claude: EBUSY reading projects/ is retryable (terminal:false); EACCES is terminal (terminal:true)", async () => {
    const configDir = await temp("fault-claude");
    const projectsRoot = path.join(configDir, "projects");
    await mkdir(path.join(projectsRoot, "project-one"), { recursive: true });
    const deps = { env: { CLAUDE_CONFIG_DIR: configDir } };
    const key = path.resolve(projectsRoot);

    faults.readdir.set(key, fsError("EBUSY", "EBUSY: resource busy or locked, scandir projects"));
    const busy = await claudeAdapter.inspect(lifecycleTarget("claude", "session-fault"), deps);
    expect(isRetryableUnknown(busy)).toBe(true);
    expect((busy as { reason: string }).reason).toMatch(/可重试|临时占用/);

    faults.readdir.set(key, fsError("EACCES"));
    const denied = await claudeAdapter.inspect(lifecycleTarget("claude", "session-fault"), deps);
    expect(isTerminalUnknown(denied)).toBe(true);
  });

  it("opencode: EBUSY enumerating the data root is retryable; EACCES is terminal", async () => {
    const home = await temp("fault-opencode");
    const root = path.join(home, ".local", "share", "opencode");
    await mkdir(root, { recursive: true });
    const key = path.resolve(root);

    faults.readdir.set(key, fsError("EBUSY"));
    const busy = await opencodeAdapter.inspect(lifecycleTarget("opencode", "ses_fault"), { home, env: {} });
    expect(isRetryableUnknown(busy)).toBe(true);

    faults.readdir.set(key, fsError("EACCES"));
    const denied = await opencodeAdapter.inspect(lifecycleTarget("opencode", "ses_fault"), { home, env: {} });
    expect(isTerminalUnknown(denied)).toBe(true);
  });

  it("dsh: EBUSY reading sessions/ is retryable; EACCES is terminal", async () => {
    const home = await temp("fault-dsh");
    const sessionsRoot = path.join(home, ".dsh", "sessions");
    await mkdir(sessionsRoot, { recursive: true });
    const target = lifecycleTarget("dsh", "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    const key = path.resolve(sessionsRoot);

    faults.readdir.set(key, fsError("EBUSY"));
    const busy = await dshAdapter.inspect(target, { home, env: {} });
    expect(isRetryableUnknown(busy)).toBe(true);

    faults.readdir.set(key, fsError("EACCES"));
    const denied = await dshAdapter.inspect(target, { home, env: {} });
    expect(isTerminalUnknown(denied)).toBe(true);
  });

  it("antigravity: EBUSY on the data root is retryable; EACCES is terminal", async () => {
    const home = await temp("fault-antigravity");
    const root = path.join(home, "antigravity-cli");
    await mkdir(path.join(root, "conversations"), { recursive: true });
    const target = lifecycleTarget("antigravity", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    const deps = { env: { ANTIGRAVITY_HOME: root } };
    const key = path.resolve(root);

    faults.lstat.set(key, fsError("EBUSY"));
    const busy = await antigravityAdapter.inspect(target, deps);
    expect(isRetryableUnknown(busy)).toBe(true);

    faults.lstat.set(key, fsError("EACCES"));
    const denied = await antigravityAdapter.inspect(target, deps);
    expect(isTerminalUnknown(denied)).toBe(true);
  });

  it("codex: EBUSY reading the codex root is retryable; EACCES is terminal", async () => {
    const home = await temp("fault-codex");
    const root = path.join(home, ".codex");
    await mkdir(root, { recursive: true });
    const target = lifecycleTarget("codex", "ffffffff-ffff-4fff-8fff-ffffffffffff");
    const key = path.resolve(root);

    faults.readdir.set(key, fsError("EBUSY"));
    const busy = await codexAdapter.inspect(target, { home, env: {} });
    expect(isRetryableUnknown(busy)).toBe(true);

    faults.readdir.set(key, fsError("EACCES"));
    const denied = await codexAdapter.inspect(target, { home, env: {} });
    expect(isTerminalUnknown(denied)).toBe(true);
  });
});

describe("232-A purge reports success but residue remains (concurrent late residue)", () => {
  it("claude: a residue recreated right after the transcript rm is not hidden — purge returns {} yet fresh inspect reports it", async () => {
    const configDir = await temp("race-claude");
    const sid = "session-race-232";
    const transcript = path.join(configDir, "projects", "project-one", `${sid}.jsonl`);
    await writeSynthetic(transcript, '{"type":"summary"}\n');
    const deps = { env: { CLAUDE_CONFIG_DIR: configDir } };

    faults.afterRm.set(path.resolve(transcript), async () => {
      await writeSynthetic(path.join(configDir, "file-history", sid, "late.json"), "{}\n");
    });
    const report = await claudeAdapter.purge(lifecycleTarget("claude", sid), deps);
    expect(report).toEqual({});
    expect(report.refused).toBeUndefined();
    const after = await claudeAdapter.inspect(lifecycleTarget("claude", sid), deps);
    expect(after.verdict).toBe("present");
    expect(residuesOf(after)).toEqual([{ category: "claude.file_history", location: `file-history/${sid}/` }]);
  });

  it("dsh: a projcache backup recreated right after the planned file rm is not hidden — purge returns {} yet fresh inspect reports it", async () => {
    const home = await temp("race-dsh");
    const uuid = "99999999-9999-4999-8999-999999999999";
    const projcacheDir = path.join(home, ".dsh", "storages", "session_projcache", "sessions");
    const planned = path.join(projcacheDir, `${uuid}.json`);
    await writeSynthetic(planned);
    const deps = { home, env: {} };

    faults.afterRm.set(path.resolve(planned), async () => {
      await writeSynthetic(path.join(projcacheDir, `${uuid}.json.bak.late`), "{}");
    });
    const report = await dshAdapter.purge(lifecycleTarget("dsh", uuid), deps);
    expect(report).toEqual({});
    expect(report.refused).toBeUndefined();
    const after = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), deps);
    expect(after.verdict).toBe("present");
    expect(residuesOf(after)).toEqual([
      {
        category: "dsh.projcache",
        location: `storages/session_projcache/sessions/${uuid}.json.bak.late`,
      },
    ]);
  });
});

describe("232-A purge deletion verification: a silent rm no-op throws (never a success report) and keeps the retry anchor", () => {
  it("claude: silent no-op transcript rm rejects with 'did not take effect' and keeps the transcript; retry cleans", async () => {
    const configDir = await temp("noop-claude");
    const sid = "session-noop-232";
    const transcript = path.join(configDir, "projects", "project-one", `${sid}.jsonl`);
    await writeSynthetic(transcript, '{"type":"summary"}\n');
    const deps = { env: { CLAUDE_CONFIG_DIR: configDir } };

    faults.noopRm.add(path.resolve(transcript));
    await expect(claudeAdapter.purge(lifecycleTarget("claude", sid), deps)).rejects.toThrow(
      /did not take effect on disk/,
    );
    faults.noopRm.clear();
    expect(await pathExists(transcript)).toBe(true);
    expect(await claudeAdapter.inspect(lifecycleTarget("claude", sid), deps)).toEqual({
      verdict: "present",
      residues: [{ category: "claude.transcript", location: `projects/project-one/${sid}.jsonl` }],
    });
    expect(await claudeAdapter.purge(lifecycleTarget("claude", sid), deps)).toEqual({});
    expect(await claudeAdapter.inspect(lifecycleTarget("claude", sid), deps)).toEqual({ verdict: "clean" });
  });

  it("opencode: silent no-op part/<msgId> rm throws, keeps both the part and the message/<sid> index for retry; retry removes part then index", async () => {
    const home = await temp("noop-opencode");
    const root = path.join(home, ".local", "share", "opencode");
    await mkdir(root, { recursive: true });
    const db = new DatabaseSync(path.join(root, "opencode.db"));
    try {
      db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO session (id) VALUES (?)").run("ses_other_noop");
    } finally {
      db.close();
    }
    const sid = "ses_noop_232";
    const storage = path.join(root, "storage");
    const messageDir = path.join(storage, "message", sid);
    const partDir = path.join(storage, "part", "msg_noop_1");
    await writeSynthetic(path.join(messageDir, "msg_noop_1.json"));
    await writeSynthetic(path.join(partDir, "part.json"));
    const deps = {
      home,
      env: {},
      runCommand: async () => ({ stdout: "", stderr: "" }),
      openCodeVersion: { supportsStandalone: async () => false },
    };

    faults.noopRm.add(path.resolve(partDir));
    await expect(opencodeAdapter.purge(lifecycleTarget("opencode", sid, home), deps)).rejects.toThrow(
      /did not take effect on disk/,
    );
    faults.noopRm.clear();
    expect(await pathExists(partDir)).toBe(true);
    expect(await pathExists(messageDir)).toBe(true);
    expect((await opencodeAdapter.inspect(lifecycleTarget("opencode", sid), deps)).verdict).toBe("present");

    expect(await opencodeAdapter.purge(lifecycleTarget("opencode", sid, home), deps)).toEqual({});
    expect(await pathExists(partDir)).toBe(false);
    expect(await pathExists(messageDir)).toBe(false);
    expect(await opencodeAdapter.inspect(lifecycleTarget("opencode", sid), deps)).toEqual({ verdict: "clean" });
  });

  it("dsh: silent no-op projcache rm throws and keeps the file; retry cleans and inspect reaches clean", async () => {
    const home = await temp("noop-dsh");
    const uuid = "12121212-3434-4565-8787-909090909090";
    const cache = path.join(home, ".dsh", "storages", "session_projcache", "sessions", `${uuid}.json`);
    await writeSynthetic(cache);
    const deps = { home, env: {} };

    faults.noopRm.add(path.resolve(cache));
    await expect(dshAdapter.purge(lifecycleTarget("dsh", uuid), deps)).rejects.toThrow(
      /did not take effect on disk/,
    );
    faults.noopRm.clear();
    expect(await pathExists(cache)).toBe(true);
    expect((await dshAdapter.inspect(lifecycleTarget("dsh", uuid), deps)).verdict).toBe("present");
    expect(await dshAdapter.purge(lifecycleTarget("dsh", uuid), deps)).toEqual({});
    expect(await dshAdapter.inspect(lifecycleTarget("dsh", uuid), deps)).toEqual({ verdict: "clean" });
  });
});
