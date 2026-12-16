import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";

import { deleteProviderSession } from "./adapters/registry";
import { providerCommandCwd } from "./adapters/util";
import type { RunCommand } from "./run-command";
import { runCommandWithDefault } from "./run-command";

const execute = promisify(execFile);

describe("provider cleanup after a workspace is moved or removed", () => {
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
      const result = await deleteProviderSession({
        id: "isolated-fixture-agent", provider, cwd: removedCwd,
        archivedAt: "2026-10-30T00:00:00Z",
        persistence: { provider, sessionId: "isolated-fixture-session" },
      }, { runCommand, home: fixture });
      expect(result).toBe("deleted");
      expect(calls.every(call => call.cwd === homedir())).toBe(true);
      if (provider === "codex") {
        expect(calls.at(-1)?.args).toEqual(["delete", "isolated-fixture-session", "--force"]);
      } else {
        expect(calls.at(-1)?.args.slice(0, 3)).toEqual(["session", "delete", "isolated-fixture-session"]);
      }
      await expect(access(removedCwd)).rejects.toThrow();
    } finally { await rm(fixture, { recursive: true, force: true }); }
  });

  test("preserves an existing project directory", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-existing-"));
    try {
      await deleteProviderSession({
        id: "fixture", provider: "codex", cwd, archivedAt: "2026-10-30",
        persistence: { provider: "codex", sessionId: "fixture" },
      }, { runCommand: async (_command, _args, options) => {
        expect(options?.cwd).toBe(cwd); return { stdout: "", stderr: "" };
      } });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  test("does not pass a file as the process working directory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-file-cwd-"));
    const file = path.join(dir, "file"); await writeFile(file, "fixture");
    try {
      await deleteProviderSession({
        id: "fixture", provider: "codex", cwd: file, archivedAt: "2026-10-30",
        persistence: { provider: "codex", sessionId: "fixture" },
      }, { runCommand: async (_command, _args, options) => {
        expect(options?.cwd).toBe(homedir()); return { stdout: "", stderr: "" };
      } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("keeps launch failures as errors rather than reporting a deleted or missing session", async () => {
    await expect(deleteProviderSession({
      id: "fixture", provider: "codex", cwd: homedir(), archivedAt: "2026-10-30",
      persistence: { provider: "codex", sessionId: "fixture" },
    }, { runCommand: async () => { throw new Error("spawn missing-executable ENOENT"); } }))
      .rejects.toThrow("ENOENT");
  });

  test.skipIf(process.platform !== "win32")("starts the actual Windows shell from a removed project path", async () => {
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-shell-"));
    try {
      await deleteProviderSession({
        id: "fixture", provider: "codex", cwd: path.join(fixture, "removed"), archivedAt: "2026-10-30",
        persistence: { provider: "codex", sessionId: "fixture" },
      }, { runCommand: async (_command, _args, options) => {
        const result = await runCommandWithDefault(undefined,
          process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", ["/d", "/c", "ver"], options);
        expect(result.stdout).toContain("Microsoft Windows");
        return result;
      } });
    } finally { await rm(fixture, { recursive: true, force: true }); }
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
