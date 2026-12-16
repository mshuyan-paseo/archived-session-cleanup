import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { resolveCommand } from "../command-resolution";
import { assertSafeId } from "../safe-id";
import { unwrapNativeSessionId } from "./extract";
import type {
  AdapterDependencies,
  NativeTarget,
  OpenCodeVersionProbe,
  ProviderLifecycleAdapter,
} from "./types";
import { isMissingSessionError, runProviderCommand } from "./util";

/** OpenCode v2 needs `--standalone`; v1 deletes through the project server. */
export const opencodeAdapter: ProviderLifecycleAdapter = {
  id: "opencode",
  matches: (provider) => provider === "opencode",
  capabilities: { hardDelete: true, detectEphemeral: false },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return unwrapNativeSessionId(record.persistence?.sessionId);
  },
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    const record = target.record;
    const persistence = record.persistence ?? null;
    if (!persistence) return "unsupported";
    try {
      const args = ["session", "delete", assertSafeId(persistence.sessionId, "OpenCode session")];
      if (await openCodeSupportsStandalone(dependencies, record.cwd)) args.push("--standalone");
      await runProviderCommand(dependencies, ["opencode"], "opencode", args, record.cwd);
      return "deleted";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
      // The CLI may be uninstalled while its database was already removed:
      // there is nothing left to delete, so report missing instead of failing.
      if (isCliSpawnMissing(error) && await openCodeDbAbsent(dependencies)) return "missing";
      throw error;
    }
  },
};

/**
 * v0.6.0: `opencode --version` is probed once per process window instead of
 * once per deleted session (a 200-item batch no longer spawns 200 extra
 * subprocesses). Only a SUCCESSFUL probe is cached, for a bounded TTL, so an
 * upgraded CLI (v1 -> v2) is picked up within minutes and a transient failure
 * is retried on the very next delete instead of being frozen for the process.
 */
export const OPENCODE_VERSION_CACHE_TTL_MS = 10 * 60_000;

export function createOpenCodeVersionProbe(
  options: { ttlMs?: number; now?: () => number } = {},
): OpenCodeVersionProbe {
  const ttlMs = options.ttlMs ?? OPENCODE_VERSION_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  let cached: { key: string; value: boolean; expiresAt: number } | null = null;
  return {
    async supportsStandalone(dependencies, cwd) {
      const key = probeKey(dependencies);
      if (cached && cached.key === key && now() < cached.expiresAt) return cached.value;
      const probed = await probeOpenCodeVersion(dependencies, cwd);
      // Only a SUCCESSFUL probe is cached (a genuine v1 answer too); a failed
      // spawn/timeout is retried on the very next delete instead of being
      // frozen for the whole process.
      if (probed.ok) cached = { key, value: probed.supports, expiresAt: now() + ttlMs };
      else if (cached?.key === key) cached = null;
      return probed.ok ? probed.supports : false;
    },
  };
}

/** Process-level default probe shared by every batch that injects none. */
const defaultVersionProbe = createOpenCodeVersionProbe();

/** The probe identity: the resolved executable plus the PATH it resolves on. */
function probeKey(dependencies: AdapterDependencies): string {
  const command = dependencies.launchResolver
    ? "config:opencode"
    : resolveCommand("opencode", dependencies.env);
  return `${command}|${dependencies.env?.PATH ?? process.env.PATH ?? ""}`;
}

async function openCodeSupportsStandalone(
  dependencies: AdapterDependencies,
  cwd: string,
): Promise<boolean> {
  const probe = dependencies.openCodeVersion ?? defaultVersionProbe;
  return probe.supportsStandalone(dependencies, cwd);
}

function isCliSpawnMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("enoent");
}

/**
 * A2-ASC-3: the database file alone is NOT proof of a clean uninstall —
 * OpenCode also persists session data under `storage/` (e.g.
 * `storage/session_diff/ses_*.json`). A "missing" verdict requires BOTH the
 * db to be absent AND the storage tree to be absent or provably free of any
 * file/symlink residue. Fail-closed: any residue, or any scan error other
 * than ENOENT/ENOTDIR, keeps the Paseo record and surfaces the launch error.
 */
async function openCodeDbAbsent(dependencies: AdapterDependencies): Promise<boolean> {
  const openCodeRoot = path.join(
    dependencies.home ?? homedir(),
    ".local",
    "share",
    "opencode",
  );
  try {
    await stat(path.join(openCodeRoot, "opencode.db"));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return false;
  }
  return openCodeStorageAbsent(path.join(openCodeRoot, "storage"));
}

/**
 * Recursive emptiness probe for OpenCode's `storage/` tree. Absent
 * (ENOENT/ENOTDIR) or containing ONLY empty directories counts as absent;
 * any regular file, symlink or other non-directory entry is residue, and any
 * unexpected scan error fails closed (returns false). Symlinks are never
 * followed: a symlink entry itself is residue, which also avoids cycles.
 */
async function openCodeStorageAbsent(storagePath: string): Promise<boolean> {
  let storageStat: Stats;
  try {
    storageStat = await lstat(storagePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  // A file (or symlink) named `storage` is itself residue, not absence.
  if (!storageStat.isDirectory()) return false;
  let entries: Dirent[];
  try {
    entries = await readdir(storagePath, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  for (const entry of entries) {
    // Anything that is not a real directory (file, symlink, fifo, ...) is
    // residue; empty directories recurse.
    if (!entry.isDirectory()) return false;
    if (!(await openCodeStorageAbsent(path.join(storagePath, entry.name)))) return false;
  }
  return true;
}

/** One `opencode --version` subprocess; `ok: false` when the CLI could not run. */
async function probeOpenCodeVersion(
  dependencies: AdapterDependencies,
  cwd: string,
): Promise<{ ok: true; supports: boolean } | { ok: false }> {
  try {
    const result = await runProviderCommand(dependencies, ["opencode"], "opencode", ["--version"], cwd);
    const version = result.stdout.match(/(\d+)\.(\d+)\.(\d+)/);
    return { ok: true, supports: version ? Number(version[1]) >= 2 : false };
  } catch {
    return { ok: false };
  }
}
