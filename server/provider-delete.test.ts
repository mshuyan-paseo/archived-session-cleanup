import { mkdir, mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { deleteProviderSession, type RunCommand } from "./provider-delete";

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
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      if (args[0] === "--version") return { stdout: "opencode v2.0.32", stderr: "" };
      return { stdout: "", stderr: "" };
    };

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
      { runCommand },
    );

    expect(result).toBe("deleted");
    expect(path.basename(calls[0]!.command)).toMatch(/^opencode(\.cmd|\.exe)?$/);
    expect(calls[0]!.args).toEqual(["--version"]);
    expect(calls[1]!.args).toEqual(["session", "delete", "ses_123", "--standalone"]);
  });

  test("deletes OpenCode 1 sessions through the legacy OpenCode CLI", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      if (args[0] === "--version") return { stdout: "1.19.3", stderr: "" };
      return { stdout: "", stderr: "" };
    };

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
      { runCommand },
    );

    expect(result).toBe("deleted");
    expect(calls[1]!.args).toEqual(["session", "delete", "ses_123"]);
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
});
