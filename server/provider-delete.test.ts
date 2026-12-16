import { mkdir, mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createOpenCodeVersionProbe } from "./adapters/opencode";
import { deleteProviderSession } from "./adapters/registry";
import type { RunCommand } from "./run-command";

describe("deleteProviderSession", () => {
  test("deletes Codex sessions through the Codex CLI", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      return { stdout: "", stderr: "" };
    };

    const result = await deleteProviderSession(
      {
        id: "agent-1",
        provider: "codex",
        cwd: "/workspace/project",
        archivedAt: "2026-10-22T00:00:00.000Z",
        persistence: {
          provider: "codex",
          sessionId: "thread-1",
          nativeHandle: "native-thread-1",
        },
      },
      { runCommand },
    );

    expect(result).toBe("deleted");
    expect(path.basename(calls[0]!.command)).toMatch(/^codex(\.cmd|\.exe)?$/);
    expect(calls[0]!.args).toEqual(["delete", "native-thread-1", "--force"]);
  });

  test("deletes OpenCode 2 sessions through the standalone OpenCode CLI", async () => {
    // RED LINE: the post-delete DB/storage verification must stay inside a
    // temp sandbox home — never the real user data root.
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      if (args[0] === "--version") return { stdout: "opencode v2.0.32", stderr: "" };
      return { stdout: "", stderr: "" };
    };

    try {
      const result = await deleteProviderSession(
        {
          id: "agent-1",
          provider: "opencode",
          cwd: "/workspace/project",
          archivedAt: "2026-10-22T00:00:00.000Z",
          persistence: {
            provider: "opencode",
            sessionId: "ses_123",
          },
        },
        { home, runCommand, openCodeVersion: createOpenCodeVersionProbe() },
      );

      expect(result).toBe("deleted");
      expect(path.basename(calls[0]!.command)).toMatch(/^opencode(\.cmd|\.exe)?$/);
      expect(calls[0]!.args).toEqual(["--version"]);
      expect(calls[1]!.args).toEqual(["session", "delete", "ses_123", "--standalone"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("deletes OpenCode 1 sessions through the legacy OpenCode CLI", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      if (args[0] === "--version") return { stdout: "1.19.3", stderr: "" };
      return { stdout: "", stderr: "" };
    };

    try {
      const result = await deleteProviderSession(
        {
          id: "agent-1",
          provider: "opencode",
          cwd: "/workspace/project",
          archivedAt: "2026-10-22T00:00:00.000Z",
          persistence: {
            provider: "opencode",
            sessionId: "ses_123",
          },
        },
        { home, runCommand, openCodeVersion: createOpenCodeVersionProbe() },
      );

      expect(result).toBe("deleted");
      expect(calls[1]!.args).toEqual(["session", "delete", "ses_123"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("deletes Claude transcript and sidechain data", async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), "paseo-plugin-claude-"));
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const projectDir = path.join(configDir, "projects", encoded);
    const transcriptPath = path.join(projectDir, "session-1.jsonl");
    const sessionDir = path.join(projectDir, "session-1");

    try {
      await mkdir(path.join(sessionDir, "subagents"), { recursive: true });
      await writeFile(transcriptPath, '{"type":"summary"}\n', "utf8");
      await writeFile(path.join(sessionDir, "subagents", "agent-1.jsonl"), "{}\n", "utf8");

      const result = await deleteProviderSession(
        {
          id: "agent-1",
          provider: "claude",
          cwd,
          archivedAt: "2026-10-22T00:00:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "session-1",
          },
        },
        { env: { CLAUDE_CONFIG_DIR: configDir } },
      );

      expect(result).toBe("deleted");
      await expect(access(transcriptPath)).rejects.toThrow();
      await expect(access(sessionDir)).rejects.toThrow();
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });

  test("opencode reports missing when the CLI is uninstalled and its database is already gone", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    try {
      const result = await deleteProviderSession(
        {
          id: "agent-1",
          provider: "opencode",
          cwd: "/workspace/project",
          archivedAt: "2026-10-22T00:00:00.000Z",
          persistence: { provider: "opencode", sessionId: "ses_123" },
        },
        {
          home,
          runCommand: async () => {
            throw new Error("spawn opencode ENOENT");
          },
        },
      );
      expect(result).toBe("missing");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("opencode keeps the launch error when its database still exists", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    try {
      const dbDir = path.join(home, ".local", "share", "opencode");
      await mkdir(dbDir, { recursive: true });
      await writeFile(path.join(dbDir, "opencode.db"), "", "utf8");
      await expect(
        deleteProviderSession(
          {
            id: "agent-1",
            provider: "opencode",
            cwd: "/workspace/project",
            archivedAt: "2026-10-22T00:00:00.000Z",
            persistence: { provider: "opencode", sessionId: "ses_123" },
          },
          {
            home,
            runCommand: async () => {
              throw new Error("spawn opencode ENOENT");
            },
          },
        ),
      ).rejects.toThrow("ENOENT");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  /**
   * A2-ASC-3: a "missing" verdict additionally requires the storage/ tree to
   * be absent or provably free of file/symlink residue. Fail-closed: any
   * residue keeps the Paseo record and surfaces the launch error.
   */
  const opencodeRecord = {
    id: "agent-1",
    provider: "opencode",
    cwd: "/workspace/project",
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: { provider: "opencode", sessionId: "ses_123" },
  };
  const spawnMissing = async () => {
    throw new Error("spawn opencode ENOENT");
  };

  test("opencode reports missing when the db is gone and storage/ holds only empty directories", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    try {
      const storage = path.join(home, ".local", "share", "opencode", "storage");
      await mkdir(path.join(storage, "session_diff"), { recursive: true });
      await mkdir(path.join(storage, "nested", "deeper"), { recursive: true });
      const result = await deleteProviderSession(opencodeRecord, { home, runCommand: spawnMissing });
      expect(result).toBe("missing");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("opencode keeps the launch error when storage/session_diff/ses_x.json survives the db", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    try {
      const sessionDiff = path.join(home, ".local", "share", "opencode", "storage", "session_diff");
      await mkdir(sessionDiff, { recursive: true });
      await writeFile(path.join(sessionDiff, "ses_x.json"), "{}", "utf8");
      await expect(
        deleteProviderSession(opencodeRecord, { home, runCommand: spawnMissing }),
      ).rejects.toThrow("ENOENT");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("opencode keeps the launch error for residue in a deeply nested storage subdirectory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    try {
      const deep = path.join(home, ".local", "share", "opencode", "storage", "a", "b", "c");
      await mkdir(deep, { recursive: true });
      await writeFile(path.join(deep, "ses_y.json"), "{}", "utf8");
      await expect(
        deleteProviderSession(opencodeRecord, { home, runCommand: spawnMissing }),
      ).rejects.toThrow("ENOENT");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("opencode keeps the launch error when storage/ itself is a regular file (fail-closed)", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-home-"));
    try {
      const openCodeRoot = path.join(home, ".local", "share", "opencode");
      await mkdir(openCodeRoot, { recursive: true });
      await writeFile(path.join(openCodeRoot, "storage"), "not a directory", "utf8");
      await expect(
        deleteProviderSession(opencodeRecord, { home, runCommand: spawnMissing }),
      ).rejects.toThrow("ENOENT");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("refuses unsafe session IDs before touching the CLI or filesystem", async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), "paseo-plugin-claude-"));
    const cwd = "/tmp/paseo-plugin-project";
    const projectDir = path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    const sibling = path.join(configDir, "projects", "keep.jsonl");
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      return { stdout: "", stderr: "" };
    };
    const record = (provider: string, sessionId: string, nativeHandle?: string) => ({
      id: "agent-1",
      provider,
      cwd,
      archivedAt: "2026-10-22T00:00:00.000Z",
      persistence: { provider, sessionId, ...(nativeHandle ? { nativeHandle } : {}) },
    });

    try {
      await mkdir(projectDir, { recursive: true });
      await writeFile(sibling, "{}\n", "utf8");

      await expect(
        deleteProviderSession(record("claude", "../keep"), { env: { CLAUDE_CONFIG_DIR: configDir } }),
      ).rejects.toThrow(/Refusing unsafe Claude session ID/);
      await expect(deleteProviderSession(record("codex", "ok", "--all"), { runCommand })).rejects.toThrow(
        /Refusing unsafe Codex thread ID/,
      );
      await expect(deleteProviderSession(record("opencode", "ses 1 & x"), { runCommand })).rejects.toThrow(
        /Refusing unsafe OpenCode session ID/,
      );

      expect(calls).toEqual([]);
      await expect(access(sibling)).resolves.toBeUndefined();
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });
});

/**
 * P1-A: a bounded-timeout failure from the provider CLI must travel up as a
 * classifiable failure (code TIMEOUT). No adapter may swallow it as "missing"
 * or "deleted", which would dequeue a residual that was never cleaned.
 */
describe("provider CLI timeout classification (P1-A)", () => {
  const timeoutError = () =>
    Object.assign(new Error("provider CLI timed out after 30000ms and was terminated"), {
      code: "TIMEOUT",
    });

  test.each(["codex", "opencode", "antigravity"])(
    "%s surfaces a TIMEOUT as a failure, never missing or deleted",
    async (provider) => {
      const sessionId =
        provider === "antigravity" ? "4f3c1a2e-9b7d-4c1e-8f00-123456789abc" : "ses_123";
      await expect(
        deleteProviderSession(
          {
            id: "agent-1",
            provider,
            cwd: "/workspace/project",
            archivedAt: "2026-10-22T00:00:00.000Z",
            persistence: { provider, sessionId },
          },
          {
            runCommand: async () => {
              throw timeoutError();
            },
          },
        ),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
    },
  );
});

describe("opencode --version probe cache (v0.6.0)", () => {
  const record = {
    id: "agent-1",
    provider: "opencode",
    cwd: "/workspace/project",
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: { provider: "opencode", sessionId: "ses_123" },
  };

  // RED LINE: every successful delete now verifies DB/storage state; keep it
  // inside a temp sandbox home.
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-probe-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  function versionCountingRunCommand(version: string | null) {
    let versionCalls = 0;
    const runCommand: RunCommand = async (_command, args) => {
      if (args[0] === "--version") {
        versionCalls += 1;
        if (version === null) throw new Error("spawn opencode ENOENT");
        return { stdout: version, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    return { runCommand, versionCalls: () => versionCalls };
  }

  test("one successful probe serves a whole batch: two deletes, one --version", async () => {
    const { runCommand, versionCalls } = versionCountingRunCommand("opencode v2.0.32");
    const probe = createOpenCodeVersionProbe();
    const dependencies = { home, runCommand, openCodeVersion: probe };
    expect(await deleteProviderSession(record, dependencies)).toBe("deleted");
    expect(await deleteProviderSession({ ...record, id: "agent-2" }, dependencies)).toBe("deleted");
    expect(versionCalls()).toBe(1);
  });

  test("a failed probe is never cached: the next delete retries --version", async () => {
    const { runCommand, versionCalls } = versionCountingRunCommand(null);
    const probe = createOpenCodeVersionProbe();
    const dependencies = { home, runCommand, openCodeVersion: probe };
    expect(await deleteProviderSession(record, dependencies)).toBe("deleted");
    expect(await deleteProviderSession({ ...record, id: "agent-2" }, dependencies)).toBe("deleted");
    expect(versionCalls()).toBe(2);
  });

  test("a cached answer expires after the TTL so a CLI upgrade is picked up", async () => {
    let clock = 1_000_000;
    const { runCommand, versionCalls } = versionCountingRunCommand("1.19.3");
    const probe = createOpenCodeVersionProbe({ ttlMs: 1_000, now: () => clock });
    const dependencies = { home, runCommand, openCodeVersion: probe };
    await deleteProviderSession(record, dependencies);
    clock += 500;
    await deleteProviderSession(record, dependencies);
    expect(versionCalls()).toBe(1);
    clock += 1_000;
    await deleteProviderSession(record, dependencies);
    expect(versionCalls()).toBe(2);
  });
});
