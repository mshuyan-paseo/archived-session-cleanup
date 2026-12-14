import { stat } from "node:fs/promises";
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

async function openCodeDbAbsent(dependencies: AdapterDependencies): Promise<boolean> {
  const dbPath = path.join(
    dependencies.home ?? homedir(),
    ".local",
    "share",
    "opencode",
    "opencode.db",
  );
  try {
    await stat(dbPath);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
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