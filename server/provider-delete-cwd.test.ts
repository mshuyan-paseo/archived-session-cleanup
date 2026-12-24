import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";

import { codexAdapter } from "./adapters/codex";
import { opencodeAdapter } from "./adapters/opencode";
import { providerCommandCwd } from "./adapters/util";
import type { RunCommand } from "./run-command";
import { runCommandWithDefault } from "./run-command";

const execute = promisify(execFile);
const CODEX_ID = "71063716-25f1-4f21-b7d6-a23e58722f65";

/**
 * Migrated from the retired tri-state facade to the frozen 229-5 lifecycle
 * `purge` (232 final): the same runProviderCommand -> providerCommandCwd
 * safety boundary must still protect a moved/removed project directory.
 */
async function makeCodexHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-codex-home-"));
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(path.join(home, ".codex", "state_5.sqlite"), "");
  return home;
}

describe("provider cleanup after a workspace is moved or removed (lifecycle purge)", () => {
  test.each(["codex", "opencode"])("%s starts a real harmless child when its saved cwd is gone", async (provider) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-cwd-"));
    const removedCwd = path.join(fixture, "moved-away");
    const calls: Array<{ args: string[]; cwd?: string }> = [];
    const runCommand: RunCommand = async (_command, args, options) => {
      calls.push({ args, cwd: options?.cwd });
      // Never execute the real provider delete command. Exercise actual OS spawning only.
      const child = await execute(process.execPath, ["-p", "process.cwd()"], { cwd: options?.cwd });
      expect(child.stdout.trim().toLowerCase()).toBe(homedir().toLowerCase());
      return { stdout: args[0] === "--version" ? "opencode v2.0.32" : "", stderr: "" };
    };
    try {
      const deps = { runCommand, home: fixture, env: {} };
      if (provider === "codex") {
        await mkdir(path.join(fixture, ".codex"), { recursive: true });
        await writeFile(path.join(fixture, ".codex", "state_5.sqlite"), "");
        await expect(
          codexAdapter.purge({ provider, nativeSessionId: CODEX_ID, cwd: removedCwd }, deps),
        ).resolves.toEqual({});
        expect(calls.at(-1)?.args).toEqual(["delete", CODEX_ID, "--force"]);
      } else {
        await expect(
          opencodeAdapter.purge({ provider, nativeSessionId: "isolated-fixture-session", cwd: removedCwd }, deps),
        ).resolves.toEqual({});
        expect(calls.at(-1)?.args.slice(0, 3)).toEqual(["session", "delete", "isolated-fixture-session"]);
      }
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every(call => call.cwd === homedir())).toBe(true);
      await expect(access(removedCwd)).rejects.toThrow();
    } finally { await rm(fixture, { recursive: true, force: true }); }
  });

  test("preserves an existing project directory", async () => {
    const home = await makeCodexHome();
    const cwd = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-existing-"));
    try {
      await expect(codexAdapter.purge({ provider: "codex", nativeSessionId: CODEX_ID, cwd }, {
        home,
        env: {},
        runCommand: async (_command, _args, options) => {
          expect(options?.cwd).toBe(cwd);
          return { stdout: "", stderr: "" };
        },
      })).resolves.toEqual({});
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  test("does not pass a file as the process working directory", async () => {
    const home = await makeCodexHome();
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-file-cwd-"));
    const file = path.join(dir, "file");
    await writeFile(file, "fixture");
    try {
      await expect(codexAdapter.purge({ provider: "codex", nativeSessionId: CODEX_ID, cwd: file }, {
        home,
        env: {},
        runCommand: async (_command, _args, options) => {
          expect(options?.cwd).toBe(homedir());
          return { stdout: "", stderr: "" };
        },
      })).resolves.toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  test("keeps launch failures as errors rather than reporting a deleted or missing session", async () => {
    const home = await makeCodexHome();
    try {
      await expect(codexAdapter.purge({ provider: "codex", nativeSessionId: CODEX_ID, cwd: homedir() }, {
        home,
        env: {},
        runCommand: async () => { throw new Error("spawn missing-executable ENOENT"); },
      })).rejects.toThrow("ENOENT");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("starts the actual Windows shell from a removed project path", async () => {
    const home = await makeCodexHome();
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-shell-"));
    try {
      await expect(codexAdapter.purge(
        { provider: "codex", nativeSessionId: CODEX_ID, cwd: path.join(fixture, "removed") },
        {
          home,
          env: {},
          runCommand: async (_command, _args, options) => {
            const result = await runCommandWithDefault(undefined,
              process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", ["/d", "/c", "ver"], options);
            expect(result.stdout).toContain("Microsoft Windows");
            return result;
          },
        },
      )).resolves.toEqual({});
    } finally {
      await rm(fixture, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("falls back to the user directory when the saved cwd cannot be accessed (EACCES)", async () => {
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-locked-"));
    const locked = path.join(fixture, "locked");
    await mkdir(path.join(locked, "project"), { recursive: true });
    await chmod(locked, 0o000);
    try {
      expect(await providerCommandCwd(path.join(locked, "project"))).toBe(homedir());
    } finally {
      await chmod(locked, 0o700);
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
