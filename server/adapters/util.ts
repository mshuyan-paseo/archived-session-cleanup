import { stat } from "node:fs/promises";
import { homedir } from "node:os";

import { resolveCommand } from "../command-resolution";
import { runCommandWithDefault, type CommandResult } from "../run-command";
import type { AdapterDependencies } from "./types";

/**
 * Run a provider CLI command with the same safety rules the original
 * provider-delete implementation used: never spawn inside a moved/removed
 * project directory, fall back to the user home without recreating anything.
 *
 * Task K: executable resolution has ONE authority — the Paseo daemon config.
 * When a `launchResolver` is injected (production always injects one), the
 * program resolves through `provider-launch.ts` (config replace/append/default,
 * provider env overlay, fail-closed on config failures). Without a resolver
 * (legacy unit fixtures) the former bare-name PATH search is kept.
 */
export async function runProviderCommand(
  dependencies: AdapterDependencies,
  providerIds: readonly string[],
  program: string,
  args: string[],
  cwd: string,
): Promise<CommandResult> {
  const safeCwd = await providerCommandCwd(cwd);
  if (dependencies.launchResolver) {
    const launch = await dependencies.launchResolver.resolve(providerIds, program);
    return runCommandWithDefault(
      dependencies.runCommand,
      launch.argv[0]!,
      [...launch.argv.slice(1), ...args],
      {
        cwd: safeCwd,
        env: launch.env,
      },
    );
  }
  return runCommandWithDefault(
    dependencies.runCommand,
    resolveCommand(program, dependencies.env),
    args,
    {
      cwd: safeCwd,
      env: dependencies.env,
    },
  );
}

/**
 * stat() failures meaning "this recorded cwd cannot be used here": missing, not a directory, no
 * permission (EPERM/EACCES, e.g. a locked or foreign-OS path), malformed (EINVAL), too long or a
 * symlink loop. All of them fall back to the user directory; other errors (EIO, ...) still throw.
 */
const UNUSABLE_CWD_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EPERM", "EACCES", "EINVAL", "ENAMETOOLONG", "ELOOP"]);

export async function providerCommandCwd(cwd: string): Promise<string> {
  try {
    if ((await stat(cwd)).isDirectory()) return cwd;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!UNUSABLE_CWD_CODES.has(code ?? "")) throw error;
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