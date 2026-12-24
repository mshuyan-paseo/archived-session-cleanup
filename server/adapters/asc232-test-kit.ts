import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { LifecycleNativeTarget } from "./types";

/**
 * Shared helpers for the dispatch 232-A adapter tests. Every fixture is a
 * freshly created `mkdtemp` directory with synthetic data only; real provider
 * homes/sessions are never read or written.
 */
export function lifecycleTarget(
  provider: string,
  nativeSessionId: unknown,
  cwd = "",
): LifecycleNativeTarget {
  return { provider, nativeSessionId: nativeSessionId as string, cwd };
}

export async function makeAsc232Temp(label: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), `asc232-a-${label}-`));
}

export async function removeTemp(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

export async function writeSynthetic(target: string, content = "{}"): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

/** True only for a terminal `unknown` inspection. */
export function isTerminalUnknown(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { verdict?: unknown }).verdict === "unknown" &&
    (result as { terminal?: unknown }).terminal === true
  );
}

/** True only for a retryable `unknown` inspection. */
export function isRetryableUnknown(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { verdict?: unknown }).verdict === "unknown" &&
    (result as { terminal?: unknown }).terminal === false
  );
}

export function residuesOf(result: unknown): Array<{ category: string; location: string }> {
  if (
    typeof result === "object" &&
    result !== null &&
    (result as { verdict?: unknown }).verdict === "present"
  ) {
    return (result as { residues: Array<{ category: string; location: string }> }).residues;
  }
  return [];
}

export function ancillaryOf(result: unknown): Array<{ category: string; location: string }> {
  if (typeof result === "object" && result !== null) {
    return (result as { ancillary?: Array<{ category: string; location: string }> }).ancillary ?? [];
  }
  return [];
}
