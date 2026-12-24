import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { ArchivedAgentRecord } from "../cleanup";
import { resolveCommand } from "../command-resolution";
import { readEnvValue } from "../env";
import { assertSafeId } from "../safe-id";
import { unwrapNativeSessionId } from "./extract";
import { openReadOnlySqlite } from "./sqlite";
import type {
  AdapterDependencies,
  NativeTarget,
  OpenCodeVersionProbe,
  ProviderLifecycleAdapter,
} from "./types";
import { errorMessage, isMissingSessionError, runProviderCommand } from "./util";

/**
 * OpenCode v2 needs `--standalone`; v1 deletes through the project server.
 *
 * CL-F6/F7 (1.19.6): upstream `Session.remove` swallows internal errors and
 * the CLI still prints success, so a CLI exit 0 is NOT proof of deletion.
 * After the CLI succeeds, every existing candidate DB (OPENCODE_DB override,
 * standard `opencode.db`, channel `opencode-*.db`) is re-opened READ-ONLY and
 * the session row must be gone; a still-present row or an unverifiable DB
 * fails closed and keeps the Paseo record.
 *
 * CL-F3: the CLI does not remove session-keyed storage JSON. After the DB
 * verification, `storage/session_diff/<sid>.json`, `storage/session/<layout>/<sid>.json`,
 * `storage/message/<sid>/` and the `storage/part/<msgId>/` directories keyed
 * by that session's message ids are cleaned with root containment and
 * post-delete disk verification.
 *
 * 228-B / ASC-1 (fail-closed retry): a CLI "session not found" answer is NOT
 * proof that everything is gone. OpenCode removes the DB row first and the
 * session-keyed storage afterwards, so a retry after a partial storage failure
 * legitimately makes the CLI answer "not found" while residue still exists.
 * Both the CLI-success and CLI-missing paths therefore run the SAME read-only
 * DB row proof followed by storage cleanup; only when the row is proven gone
 * AND storage cleanup finished may the adapter report "missing"/"deleted".
 * Any surviving row, unverifiable DB or failed storage cleanup throws, keeping
 * the Paseo record and the residual cleanup queue retryable.
 */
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
    const sessionId = assertSafeId(persistence.sessionId, "OpenCode session");
    let cliOutcome: "deleted" | "missing" = "deleted";
    try {
      const args = ["session", "delete", sessionId];
      if (await openCodeSupportsStandalone(dependencies, record.cwd)) args.push("--standalone");
      await runProviderCommand(dependencies, ["opencode"], "opencode", args, record.cwd);
    } catch (error) {
      if (isMissingSessionError(error)) {
        // The CLI says the session no longer exists. That is a CLAIM to verify,
        // never permission to skip the DB proof or the residue cleanup below.
        cliOutcome = "missing";
      } else if (isCliSpawnMissing(error) && await openCodeDbAbsent(dependencies)) {
        // The CLI may be uninstalled while its database was already removed:
        // openCodeDbAbsent proves every candidate DB is absent AND the storage
        // tree is empty, so there is nothing left to delete.
        return "missing";
      } else {
        throw error;
      }
    }
    // CL-F6: independent read-only proof that the row is really gone from every
    // existing candidate DB. A surviving row on either path, or an unverifiable
    // DB, throws → provider_failed keeps the Paseo record; "missing" is never
    // reported for a session that still exists.
    await verifyOpenCodeSessionRowGone(dependencies, sessionId, cliOutcome);
    // CL-F3: session-keyed storage residue the CLI never removes. Runs on the
    // CLI-success AND the CLI-not-found retry path; a failure here keeps
    // throwing so the record and its residual queue stay retryable.
    await cleanupOpenCodeSessionStorage(dependencies, sessionId);
    return cliOutcome;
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
  const pathValue = dependencies.env
    ? readEnvValue(dependencies.env, "PATH") ?? ""
    : readEnvValue(process.env, "PATH") ?? "";
  return `${command}|${pathValue}`;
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

function isFileMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** True when the path exists; ENOENT/ENOTDIR is false, any other error throws. */
async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
}

/**
 * CL-F7: the ONE OpenCode data-root resolution (shared by the uninstall
 * probe, the post-delete DB verification and the storage cleanup). Mirrors
 * upstream: a non-empty `XDG_DATA_HOME` wins, else `<home>/.local/share`.
 * Test-sandbox red line (same priority as resolveDshRoot): an injected env is
 * authoritative (even empty — never the host process.env), an injected home
 * sandboxes the default root, and only with neither injected does the real
 * environment/home apply.
 */
export function resolveOpenCodeDataRoot(dependencies: AdapterDependencies): string {
  const findXdg = (source: NodeJS.ProcessEnv): string | undefined => {
    const value = readEnvValue(source, "XDG_DATA_HOME");
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const { home, env } = dependencies;
  if (env !== undefined) {
    const xdg = findXdg(env);
    if (xdg) return path.join(xdg, "opencode");
  }
  if (home !== undefined) return path.join(home, ".local", "share", "opencode");
  if (env === undefined) {
    const xdg = findXdg(process.env);
    if (xdg) return path.join(xdg, "opencode");
  }
  return path.join(homedir(), ".local", "share", "opencode");
}

/**
 * CL-F7: every DB the runtime could have used — the `OPENCODE_DB` override
 * (unless `:memory:`), the standard `opencode.db` and any channel variant
 * `opencode-<channel>.db` in the data root. Verification checks ALL existing
 * candidates so a channel DB can never hide a surviving row.
 */
export async function resolveOpenCodeDbCandidates(dependencies: AdapterDependencies): Promise<string[]> {
  const env = dependencies.env ?? process.env;
  const dataRoot = resolveOpenCodeDataRoot(dependencies);
  const candidates: string[] = [];
  const rawOverride = readEnvValue(env, "OPENCODE_DB");
  const override = typeof rawOverride === "string" ? rawOverride.trim() : "";
  if (override && override !== ":memory:") candidates.push(override);
  candidates.push(path.join(dataRoot, "opencode.db"));
  let entries: string[] = [];
  try {
    entries = await readdir(dataRoot);
  } catch (error) {
    if (!isFileMissing(error)) throw error;
  }
  for (const name of entries) {
    if (/^opencode-.+\.db$/.test(name)) candidates.push(path.join(dataRoot, name));
  }
  return [...new Set(candidates)];
}

/**
 * A2-ASC-3: the database file alone is NOT proof of a clean uninstall —
 * OpenCode also persists session data under `storage/` (e.g.
 * `storage/session_diff/ses_*.json`). A "missing" verdict requires BOTH the
 * db to be absent AND the storage tree to be absent or provably free of any
 * file/symlink residue. Fail-closed: any residue, or any scan error other
 * than ENOENT/ENOTDIR, keeps the Paseo record and surfaces the launch error.
 * CL-F7: "the db" now means EVERY candidate DB (override + standard +
 * channel variants) under the env-resolved data root — never just the
 * hardcoded default path.
 */
async function openCodeDbAbsent(dependencies: AdapterDependencies): Promise<boolean> {
  let candidates: string[];
  try {
    candidates = await resolveOpenCodeDbCandidates(dependencies);
  } catch {
    return false; // cannot enumerate: fail closed
  }
  for (const dbPath of candidates) {
    try {
      await stat(dbPath);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
    }
  }
  return openCodeStorageAbsent(path.join(resolveOpenCodeDataRoot(dependencies), "storage"));
}

/**
 * CL-F6: read-only proof that the session row is gone from EVERY existing
 * candidate DB. A still-present row means the upstream fail-open remove lied;
 * an unopenable/unqueryable DB (locked, corrupt, missing node:sqlite, schema
 * drift) means the deletion is UNVERIFIED. Both throw so the caller keeps the
 * Paseo record — never a false "deleted".
 */
async function verifyOpenCodeSessionRowGone(
  dependencies: AdapterDependencies,
  sessionId: string,
  cliOutcome: "deleted" | "missing" = "deleted",
): Promise<void> {
  const candidates = await resolveOpenCodeDbCandidates(dependencies);
  for (const dbPath of candidates) {
    try {
      await stat(dbPath);
    } catch (error) {
      if (isFileMissing(error)) continue;
      throw error;
    }
    let db: DatabaseSync;
    try {
      db = await openReadOnlySqlite(dbPath);
    } catch (error) {
      throw new Error(
        `OpenCode session ${sessionId} deletion unverified: cannot open ${dbPath} read-only (${errorMessage(error, "unknown error")}); keeping the Paseo record (fail-closed)`,
      );
    }
    try {
      let rows: unknown[];
      try {
        rows = db.prepare("SELECT id FROM session WHERE id = ?").all(sessionId);
      } catch (error) {
        throw new Error(
          `OpenCode session ${sessionId} deletion unverified: cannot query ${dbPath} (${errorMessage(error, "unknown error")}); keeping the Paseo record (fail-closed)`,
        );
      }
      if (rows.length > 0) {
        throw new Error(
          cliOutcome === "missing"
            ? `OpenCode CLI claimed the session was missing but session ${sessionId} is still present in ${dbPath}; refusing to report missing and keeping the Paseo record (fail-closed)`
            : `OpenCode CLI reported success but session ${sessionId} is still present in ${dbPath} (upstream remove swallows errors); keeping the Paseo record`,
        );
      }
    } finally {
      try {
        db.close();
      } catch {
        // Best-effort close; never mask the verification result.
      }
    }
  }
}

/** Containment guard: every storage victim must stay inside the storage root. */
function assertInsideStorageRoot(filePath: string, storageRoot: string): void {
  if (!path.resolve(filePath).startsWith(path.resolve(storageRoot) + path.sep)) {
    throw new Error(`Refusing OpenCode storage cleanup outside the storage root: ${filePath}`);
  }
}

/** Delete one residue entry if present; verify it is really gone afterwards. */
async function removeStorageEntryIfExists(filePath: string, storageRoot: string): Promise<void> {
  assertInsideStorageRoot(filePath, storageRoot);
  let info: Stats;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (isFileMissing(error)) return;
    throw error;
  }
  // fs.rm never follows symlinks: a link entry is unlinked, its target kept.
  await rm(filePath, { force: true, recursive: info.isDirectory(), maxRetries: 3, retryDelay: 50 });
  if (await pathExists(filePath)) {
    throw new Error(`OpenCode storage cleanup of ${filePath} did not take effect on disk`);
  }
}

/** Delete one residue DIRECTORY if present; never through a symlink. */
async function removeStorageDirectoryIfExists(dirPath: string, storageRoot: string): Promise<void> {
  assertInsideStorageRoot(dirPath, storageRoot);
  let info: Stats;
  try {
    info = await lstat(dirPath);
  } catch (error) {
    if (isFileMissing(error)) return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing OpenCode storage cleanup: ${dirPath} is a symlink`);
  }
  await rm(dirPath, { force: true, recursive: true, maxRetries: 3, retryDelay: 50 });
  if (await pathExists(dirPath)) {
    throw new Error(`OpenCode storage cleanup of ${dirPath} did not take effect on disk`);
  }
}

/**
 * CL-F3: clean the session-keyed storage residue the CLI leaves behind:
 * `session_diff/<sid>.json`, `session/<layout>/<sid>.json` (legacy layouts),
 * `message/<sid>/` and the `part/<msgId>/` directories keyed by the message
 * ids enumerated READ-ONLY from `message/<sid>/` before it is removed.
 * Only entries clearly belonging to this session id are touched, every path
 * is contained in the storage root, and every deletion is disk-verified.
 */
async function cleanupOpenCodeSessionStorage(
  dependencies: AdapterDependencies,
  sessionId: string,
): Promise<void> {
  const sid = assertSafeId(sessionId, "OpenCode session");
  const storageRoot = path.join(resolveOpenCodeDataRoot(dependencies), "storage");

  await removeStorageEntryIfExists(path.join(storageRoot, "session_diff", `${sid}.json`), storageRoot);

  const sessionDir = path.join(storageRoot, "session");
  let layoutDirs: Dirent[] = [];
  try {
    layoutDirs = await readdir(sessionDir, { withFileTypes: true });
  } catch (error) {
    if (!isFileMissing(error)) throw error;
  }
  for (const entry of layoutDirs) {
    if (!entry.isDirectory()) continue; // never follow symlinked layout dirs
    await removeStorageEntryIfExists(path.join(sessionDir, entry.name, `${sid}.json`), storageRoot);
  }

  const messageDir = path.join(storageRoot, "message", sid);
  let messageEntries: Dirent[] | null = null;
  try {
    messageEntries = await readdir(messageDir, { withFileTypes: true });
  } catch (error) {
    if (!isFileMissing(error)) throw error;
  }
  if (messageEntries) {
    const info = await lstat(messageDir);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing OpenCode storage cleanup: ${messageDir} is a symlink`);
    }
    // Read-only enumeration FIRST: part records are keyed by message id.
    const msgIds: string[] = [];
    for (const entry of messageEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const msgId = entry.name.slice(0, -".json".length);
      try {
        msgIds.push(assertSafeId(msgId, "OpenCode message"));
      } catch {
        // Malformed message file name: never build a delete path from it.
      }
    }
    // 228-B / ASC-1: delete the message-keyed part directories FIRST and the
    // `message/<sid>/` directory LAST. It is the only index that maps this
    // session to its part ids: if any part deletion fails (lock, permission,
    // refused symlink), the message directory survives so the next retry can
    // enumerate the same ids again instead of stranding orphan part residue.
    for (const msgId of msgIds) {
      await removeStorageDirectoryIfExists(path.join(storageRoot, "part", msgId), storageRoot);
    }
    await removeStorageDirectoryIfExists(messageDir, storageRoot);
  }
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
