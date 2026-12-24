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
import {
  cleanUnknown,
  invalidIdInspection,
  invalidIdRefusal,
  isBusySqliteError,
  isPlainSessionId,
  retryableUnknown,
  textOf,
  unknownFromError,
} from "./lifecycle";
import { openReadOnlySqlite } from "./sqlite";
import type {
  AdapterDependencies,
  LifecycleAdapter,
  LifecycleNativeTarget,
  NativeInspection,
  OpenCodeVersionProbe,
  PurgeReport,
  ResidueView,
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
export const opencodeAdapter: LifecycleAdapter = {
  id: "opencode",
  matches: (provider) => provider === "opencode",
  capabilities: { hardDelete: true, detectEphemeral: false },
  hardDelete: true,
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return unwrapNativeSessionId(record.persistence?.sessionId);
  },
  async inspect(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<NativeInspection> {
    return inspectOpenCodeSession(target.nativeSessionId, dependencies);
  },
  async purge(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<PurgeReport> {
    const sessionId = target.nativeSessionId;
    if (!isPlainSessionId(sessionId)) return invalidIdRefusal("OpenCode");
    try {
      const args = ["session", "delete", sessionId];
      if (await openCodeSupportsStandalone(dependencies, target.cwd)) args.push("--standalone");
      await runProviderCommand(dependencies, ["opencode"], "opencode", args, target.cwd);
    } catch (error) {
      if (isMissingSessionError(error)) {
        // A CLI "not found" answer is only a claim. Deletion may continue to
        // the storage cleanup below; whether the session is clean is decided
        // exclusively by a fresh read-only `inspect` in the engine.
      } else {
        // Launch errors (including spawn ENOENT / TIMEOUT) and other failures
        // are real failures; never re-type free error text into a verdict.
        throw error;
      }
    }
    const cleanup = await purgeOpenCodeStorage(sessionId, dependencies);
    return cleanup.refused ? { refused: { reason: cleanup.refused } } : {};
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

// ── 229-5 lifecycle inspect/purge (dispatch 232-A, keeps 228-B protections) ──

/**
 * Read-only inspection of every OpenCode residue class for one session:
 *   - every existing candidate DB (`OPENCODE_DB`, `opencode.db`, channel DBs)
 *     queried read-only for `session.id = sid` (unopenable/unqueryable is
 *     unknown; busy/locked is retryable, corrupt/schema drift is terminal);
 *   - `storage/session_diff/<sid>.json`;
 *   - `storage/session/<layout>/<sid>.json` for every real layout directory;
 *   - `storage/message/<sid>/` and the `storage/part/<msgId>/` directories
 *     enumerated read-only from that message index.
 * No write connection, no inventory is persisted. A missing data root / empty
 * wrong directory (no candidate DB and no storage) is terminal unknown.
 */
async function inspectOpenCodeSession(
  sessionIdInput: unknown,
  dependencies: AdapterDependencies,
): Promise<NativeInspection> {
  if (!isPlainSessionId(sessionIdInput)) {
    return invalidIdInspection("OpenCode", "opencode.invalid_id", "sessionId");
  }
  const sessionId = sessionIdInput;
  const dataLocs: ResidueView[] = [{ category: "opencode.data_root", location: "opencode data root" }];
  let candidates: string[];
  try {
    candidates = await resolveOpenCodeDbCandidates(dependencies);
  } catch (error) {
    return unknownFromError("OpenCode 数据库候选枚举失败", error, dataLocs);
  }

  const blockers: ResidueView[] = [];
  let anyDb = false;
  for (const dbPath of candidates) {
    try {
      await lstat(dbPath);
    } catch (error) {
      if (isFileMissing(error)) continue;
      return unknownFromError("OpenCode 候选数据库状态读取失败", error, dataLocs);
    }
    anyDb = true;
    const dbLoc = `opencode data: ${path.basename(dbPath)}`;
    let db: DatabaseSync;
    try {
      db = await openReadOnlySqlite(dbPath);
    } catch (error) {
      const loc: ResidueView[] = [{ category: "opencode.db", location: dbLoc }];
      if (isBusySqliteError(error)) {
        return retryableUnknown(`OpenCode 数据库暂被占用（可重试）: ${textOf(error)}`, loc);
      }
      return cleanUnknown(`OpenCode 数据库无法只读打开，无法核实会话行: ${textOf(error)}`, loc);
    }
    try {
      let rows: unknown[];
      try {
        rows = db.prepare("SELECT id FROM session WHERE id = ?").all(sessionId);
      } catch (error) {
        const loc: ResidueView[] = [{ category: "opencode.db_schema", location: dbLoc }];
        if (isBusySqliteError(error)) {
          return retryableUnknown(`OpenCode 会话表查询暂被占用（可重试）: ${textOf(error)}`, loc);
        }
        return cleanUnknown(
          `OpenCode 数据库无法只读查询 session.id（结构不认识或文件损坏）: ${textOf(error)}`,
          loc,
        );
      }
      if (rows.length > 0) {
        blockers.push({ category: "opencode.db_row", location: `${dbLoc}: session(id)` });
      }
    } finally {
      try {
        db.close();
      } catch {
        // Best-effort close; never mask the verification result.
      }
    }
  }

  const dataRoot = resolveOpenCodeDataRoot(dependencies);
  const storageRoot = path.join(dataRoot, "storage");
  const storageLoc: ResidueView = { category: "opencode.storage", location: "storage/" };
  let storageInfo: Stats | null = null;
  try {
    storageInfo = await lstat(storageRoot);
  } catch (error) {
    if (!isFileMissing(error)) {
      return unknownFromError("OpenCode storage 状态读取失败", error, [storageLoc]);
    }
  }
  const storageExists = storageInfo !== null;
  if (!anyDb && !storageExists) {
    return cleanUnknown(
      "OpenCode 数据根缺少候选数据库与 storage（目录缺失或不是 OpenCode 数据目录），无法核实清净",
      dataLocs,
    );
  }
  if (!storageInfo) return blockers.length > 0 ? { verdict: "present", residues: blockers } : { verdict: "clean" };
  if (storageInfo.isSymbolicLink() || !storageInfo.isDirectory()) {
    blockers.push({ category: "opencode.storage", location: "storage/（非常规目录，拒绝清理）" });
    return { verdict: "present", residues: blockers };
  }

  // Structural parents: never follow symlinks or unexpected file shapes.
  const parentStates = new Map<string, "dir" | "absent" | "anomaly">();
  for (const name of ["session_diff", "session", "message", "part"] as const) {
    const parent = path.join(storageRoot, name);
    let info: Stats;
    try {
      info = await lstat(parent);
    } catch (error) {
      if (isFileMissing(error)) {
        parentStates.set(name, "absent");
        continue;
      }
      return unknownFromError(`OpenCode storage/${name} 状态读取失败`, error, [
        { category: "opencode.storage_structure", location: `storage/${name}/` },
      ]);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      parentStates.set(name, "anomaly");
      blockers.push({
        category: "opencode.storage_structure",
        location: `storage/${name}/（非常规目录，拒绝清理）`,
      });
    } else {
      parentStates.set(name, "dir");
    }
  }

  if (parentStates.get("session_diff") === "dir") {
    const victim = path.join(storageRoot, "session_diff", `${sessionId}.json`);
    let info: Stats | null = null;
    try {
      info = await lstat(victim);
    } catch (error) {
      if (!isFileMissing(error)) {
        return unknownFromError("OpenCode session_diff 残留检查失败", error, [
          { category: "opencode.session_diff", location: `storage/session_diff/${sessionId}.json` },
        ]);
      }
    }
    if (info) {
      blockers.push({
        category: "opencode.session_diff",
        location: info.isSymbolicLink()
          ? `storage/session_diff/${sessionId}.json（符号链接条目）`
          : `storage/session_diff/${sessionId}.json`,
      });
    }
  }

  if (parentStates.get("session") === "dir") {
    const sessionDir = path.join(storageRoot, "session");
    let layouts: Dirent[];
    try {
      layouts = await readdir(sessionDir, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) {
        layouts = [];
      } else {
        return unknownFromError("OpenCode storage/session 枚举报错", error, [
          { category: "opencode.session_layout", location: "storage/session/" },
        ]);
      }
    }
    for (const entry of layouts) {
      if (!entry.isDirectory()) {
        blockers.push({
          category: "opencode.session_structure",
          location: "storage/session/（含非常规布局条目，拒绝清理）",
        });
        continue;
      }
      const victim = path.join(sessionDir, entry.name, `${sessionId}.json`);
      let info: Stats | null = null;
      try {
        info = await lstat(victim);
      } catch (error) {
        if (!isFileMissing(error)) {
          return unknownFromError("OpenCode session 布局残留检查失败", error, [
            {
              category: "opencode.session_layout",
              location: `storage/session/${entry.name}/${sessionId}.json`,
            },
          ]);
        }
      }
      if (info) {
        blockers.push({
          category: "opencode.session_layout",
          location: `storage/session/${entry.name}/${sessionId}.json`,
        });
      }
    }
  }

  if (parentStates.get("message") === "dir") {
    const messageDir = path.join(storageRoot, "message", sessionId);
    let minfo: Stats | null = null;
    try {
      minfo = await lstat(messageDir);
    } catch (error) {
      if (!isFileMissing(error)) {
        return unknownFromError("OpenCode message 索引状态读取失败", error, [
          { category: "opencode.message_index", location: `storage/message/${sessionId}/` },
        ]);
      }
    }
    if (minfo) {
      if (minfo.isSymbolicLink()) {
        blockers.push({
          category: "opencode.message_index",
          location: `storage/message/${sessionId}/（符号链接，拒绝清理）`,
        });
      } else if (!minfo.isDirectory()) {
        blockers.push({
          category: "opencode.message_index",
          location: `storage/message/${sessionId}/（非常规条目，拒绝清理）`,
        });
      } else {
        blockers.push({
          category: "opencode.message_index",
          location: `storage/message/${sessionId}/`,
        });
        let entries: Dirent[];
        try {
          entries = await readdir(messageDir, { withFileTypes: true });
        } catch (error) {
          if (isFileMissing(error)) {
            entries = [];
          } else {
            return unknownFromError("OpenCode message 索引枚举失败", error, [
              { category: "opencode.message_index", location: `storage/message/${sessionId}/` },
            ]);
          }
        }
        const msgIds: string[] = [];
        let anomaly = false;
        for (const entry of entries) {
          const msgId = entry.name.endsWith(".json") ? entry.name.slice(0, -".json".length) : "";
          if (entry.isFile() && entry.name.endsWith(".json") && isPlainSessionId(msgId)) {
            msgIds.push(msgId);
          } else {
            anomaly = true;
          }
        }
        if (anomaly) {
          blockers.push({
            category: "opencode.message_entry",
            location: `storage/message/${sessionId}/（无法归属的异常条目，拒绝清理）`,
          });
        }
        if (parentStates.get("part") === "dir") {
          for (const msgId of msgIds) {
            const partDir = path.join(storageRoot, "part", msgId);
            let pinfo: Stats | null = null;
            try {
              pinfo = await lstat(partDir);
            } catch (error) {
              if (!isFileMissing(error)) {
                return unknownFromError("OpenCode part 残留检查失败", error, [
                  { category: "opencode.part", location: `storage/part/${msgId}/` },
                ]);
              }
            }
            if (!pinfo) continue;
            let location = `storage/part/${msgId}/`;
            if (pinfo.isSymbolicLink()) location += "（符号链接，拒绝清理）";
            else if (!pinfo.isDirectory()) location += "（非常规条目，拒绝清理）";
            blockers.push({ category: "opencode.part", location });
          }
        }
      }
    }
  }

  return blockers.length > 0
    ? { verdict: "present", residues: blockers }
    : { verdict: "clean" };
}

/**
 * Deletion half of the OpenCode lifecycle: removes ONLY storage residue that
 * belongs to this session id, with `part/<msgId>/` directories first and the
 * `message/<sid>/` index LAST (228-B). It never decides cleanliness; the
 * caller re-runs the read-only `inspect`. Structural anomalies refuse before
 * deleting anything (so the message index stays as the retry index).
 */
async function purgeOpenCodeStorage(
  sessionId: string,
  dependencies: AdapterDependencies,
): Promise<{ refused?: string }> {
  const storageRoot = path.join(resolveOpenCodeDataRoot(dependencies), "storage");
  let storageInfo: Stats;
  try {
    storageInfo = await lstat(storageRoot);
  } catch (error) {
    if (isFileMissing(error)) return {};
    throw error;
  }
  if (storageInfo.isSymbolicLink() || !storageInfo.isDirectory()) {
    return { refused: "OpenCode storage 不是常规目录（符号链接/非常规条目），拒绝清理" };
  }

  const states = new Map<string, "dir" | "absent" | "anomaly">();
  for (const name of ["session_diff", "session", "message", "part"] as const) {
    const parent = path.join(storageRoot, name);
    let info: Stats;
    try {
      info = await lstat(parent);
    } catch (error) {
      if (isFileMissing(error)) {
        states.set(name, "absent");
        continue;
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      states.set(name, "anomaly");
      return { refused: `OpenCode storage/${name} 不是常规目录（符号链接/非常规条目），拒绝清理` };
    }
    states.set(name, "dir");
  }

  // Preflight legacy layouts: every entry must be a real directory.
  const layoutNames: string[] = [];
  if (states.get("session") === "dir") {
    let entries: Dirent[];
    try {
      entries = await readdir(path.join(storageRoot, "session"), { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) {
        entries = [];
      } else {
        throw error;
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        return {
          refused: "OpenCode storage/session 含非常规布局条目（符号链接/非目录），拒绝清理",
        };
      }
      layoutNames.push(entry.name);
    }
  }

  // Preflight the message index and its part directories before any deletion.
  let messagePlan: { messageDir: string; msgIds: string[] } | null = null;
  if (states.get("message") === "dir") {
    const messageDir = path.join(storageRoot, "message", sessionId);
    let minfo: Stats | null = null;
    try {
      minfo = await lstat(messageDir);
    } catch (error) {
      if (!isFileMissing(error)) throw error;
    }
    if (minfo) {
      if (minfo.isSymbolicLink() || !minfo.isDirectory()) {
        return {
          refused: `OpenCode storage/message/${sessionId} 是符号链接或非常规条目，拒绝清理`,
        };
      }
      let entries: Dirent[];
      try {
        entries = await readdir(messageDir, { withFileTypes: true });
      } catch (error) {
        if (isFileMissing(error)) {
          entries = [];
        } else {
          throw error;
        }
      }
      const msgIds: string[] = [];
      for (const entry of entries) {
        const msgId = entry.name.endsWith(".json") ? entry.name.slice(0, -".json".length) : "";
        if (!entry.isFile() || !entry.name.endsWith(".json") || !isPlainSessionId(msgId)) {
          return {
            refused: `OpenCode storage/message/${sessionId} 含无法归属的异常条目，拒绝清理`,
          };
        }
        msgIds.push(msgId);
      }
      for (const msgId of msgIds) {
        const partDir = path.join(storageRoot, "part", msgId);
        let pinfo: Stats | null = null;
        try {
          pinfo = await lstat(partDir);
        } catch (error) {
          if (!isFileMissing(error)) throw error;
        }
        if (!pinfo) continue;
        if (pinfo.isSymbolicLink() || !pinfo.isDirectory()) {
          return {
            refused: `OpenCode storage/part/${msgId} 是符号链接或非常规条目，拒绝清理`,
          };
        }
      }
      messagePlan = { messageDir, msgIds };
    }
  }

  if (states.get("session_diff") === "dir") {
    await removeStorageEntryIfExists(
      path.join(storageRoot, "session_diff", `${sessionId}.json`),
      storageRoot,
    );
  }
  for (const layoutName of layoutNames) {
    await removeStorageEntryIfExists(
      path.join(storageRoot, "session", layoutName, `${sessionId}.json`),
      storageRoot,
    );
  }
  if (messagePlan) {
    // 228-B / ASC-1: parts FIRST, the message index LAST.
    for (const msgId of messagePlan.msgIds) {
      await removeStorageDirectoryIfExists(path.join(storageRoot, "part", msgId), storageRoot);
    }
    await removeStorageDirectoryIfExists(messagePlan.messageDir, storageRoot);
  }
  return {};
}
