import { realpathSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "./cleanup";
import { resolveCommand } from "./command-resolution";
import { runCommandWithDefault, type CommandResult, type RunCommand } from "./run-command";
import { assertSafeId } from "./safe-id";

export type { RunCommand } from "./run-command";

export interface ProviderDeleteDependencies {
  runCommand?: RunCommand;
  env?: NodeJS.ProcessEnv;
}

export async function deleteProviderSession(
  record: ArchivedAgentRecord,
  dependencies: ProviderDeleteDependencies = {},
): Promise<"deleted" | "missing" | "unsupported"> {
  const persistence = record.persistence ?? null;
  if (!persistence) return "unsupported";

  try {
    switch (record.provider) {
      case "codex": {
        const threadId = assertSafeId(persistence.nativeHandle ?? persistence.sessionId, "Codex thread");
        await runCommand(
          dependencies,
          "codex",
          ["delete", threadId, "--force"],
          record.cwd,
        );
        return "deleted";
      }
      case "opencode": {
        const args = ["session", "delete", assertSafeId(persistence.sessionId, "OpenCode session")];
        if (await openCodeSupportsStandalone(dependencies, record.cwd))
          args.push("--standalone");
        await runCommand(
          dependencies,
          "opencode",
          args,
          record.cwd,
        );
        return "deleted";
      }
      case "claude":
        await deleteClaudeSession(
          record,
          assertSafeId(persistence.sessionId, "Claude session"),
          dependencies.env ?? process.env,
        );
        return "deleted";
      default:
        return "unsupported";
    }
  } catch (error) {
    if (isMissingSessionError(error)) return "missing";
    throw error;
  }
}

async function openCodeSupportsStandalone(
  dependencies: ProviderDeleteDependencies,
  cwd: string,
): Promise<boolean> {
  try {
    const result = await runCommand(dependencies, "opencode", ["--version"], cwd);
    const version = result.stdout.match(/(\d+)\.(\d+)\.(\d+)/);
    return version ? Number(version[1]) >= 2 : false;
  } catch {
    return false;
  }
}

async function deleteClaudeSession(
  record: ArchivedAgentRecord,
  sessionId: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const transcriptPath = claudeTranscriptPathSync({
    cwd: record.cwd,
    sessionId,
    configDir: env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"),
  });
  await rm(transcriptPath, { force: true });
  await rm(path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl")), {
    recursive: true,
    force: true,
  });
}

async function runCommand(
  dependencies: ProviderDeleteDependencies,
  command: string,
  args: string[],
  cwd: string,
): Promise<CommandResult> {
  return runCommandWithDefault(dependencies.runCommand, resolveCommand(command, dependencies.env), args, {
    cwd: await providerCommandCwd(cwd),
    env: dependencies.env,
  });
}

async function providerCommandCwd(cwd: string): Promise<string> {
  try {
    if ((await stat(cwd)).isDirectory()) return cwd;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  // These CLI operations address global sessions by ID. A moved project must
  // not prevent spawning, and must not be recreated or used as a delete target.
  const fallback = homedir();
  if (!(await stat(fallback)).isDirectory()) {
    throw new Error("Cannot use the user directory for provider session cleanup");
  }
  return fallback;
}

function isMissingSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return [
    "not found",
    "no rollout",
    "does not exist",
    "unknown thread",
    "session not found",
    "no session",
  ].some((needle) => message.includes(needle));
}

const PROJECT_DIR_LENGTH_CAP = 200;

function claudeTranscriptPathSync(input: {
  cwd: string;
  sessionId: string;
  configDir: string;
}): string {
  return path.join(input.configDir, "projects", encodeClaudeProjectDir(input.cwd), `${input.sessionId}.jsonl`);
}

function encodeClaudeProjectDir(cwd: string): string {
  let canonical = cwd;
  try {
    canonical = realpathSync.native(cwd);
  } catch {
    // Keep the original path when the project directory is unavailable.
  }
  if (process.platform === "darwin") {
    canonical = canonical.normalize("NFC");
  }
  const replaced = canonical.replace(/[^a-zA-Z0-9]/g, "-");
  if (replaced.length <= PROJECT_DIR_LENGTH_CAP) return replaced;
  return `${replaced.slice(0, PROJECT_DIR_LENGTH_CAP)}-${hashSuffix(canonical)}`;
}

function hashSuffix(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}
