import { stat } from "node:fs/promises";
import { homedir } from "node:os";

import { resolveCommand } from "../command-resolution";
import { runCommandWithDefault, type CommandResult } from "../run-command";
import type { AdapterDependencies } from "./types";

/**
 * Run a provider CLI command with the same safety rules the original
 * provider-delete implementation used: resolve the executable through PATH,
 * never spawn inside a moved/removed project directory, fall back to the user
 * home without recreating anything.
 */
export async function runProviderCommand(
  dependencies: AdapterDependencies,
  command: string,
  args: string[],
  cwd: string,
): Promise<CommandResult> {
  return runCommandWithDefault(
    dependencies.runCommand,
    resolveCommand(command, dependencies.env),
    args,
    {
      cwd: await providerCommandCwd(cwd),
      env: dependencies.env,
    },
  );
}

export async function providerCommandCwd(cwd: string): Promise<string> {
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

export function isMissingSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  // Refuse to treat CLI flag-parsing errors (e.g. `conversation "--yes" not found`)
  // as missing sessions, or silent arg-order bugs will look like successful cleanup.
  if (/["']--?[a-z0-9]/.test(message)) return false;
  return [
    "not found",
    "no rollout",
    "does not exist",
    "unknown thread",
    "session not found",
    "no session",
  ].some((needle) => message.includes(needle));
}

/** True when a CLI failure looks like a transient process/file lock. */
export function isRetryableLockError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return [
    "lock",
    "locked",
    "busy",
    "in use",
    "being used",
    "another process",
    "ebusy",
    "eperm",
    "eacces",
  ].some((needle) => message.includes(needle));
}

export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}