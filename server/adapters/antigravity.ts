import { existsSync, type Dirent } from "node:fs";
import { lstat, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { redactAbsolutePaths } from "../../shared/sanitize";
import { extractNativeSessionId } from "./extract";
import {
  cleanUnknown,
  invalidIdInspection,
  invalidIdRefusal,
  isAbsentError,
  isBusySqliteError,
  isValidUuid,
  retryableUnknown,
  textOf,
  unknownFromError,
} from "./lifecycle";
import { allRows, openReadOnlySqlite } from "./sqlite";
import type {
  AdapterDependencies,
  EphemeralScanContext,
  EphemeralScanResult,
  LifecycleAdapter,
  LifecycleNativeTarget,
  NativeInspection,
  PurgeReport,
  ResidueView,
} from "./types";
import {
  errorMessage,
  isRetryableLockError,
  runProviderCommand,
  sleep,
} from "./util";

// Antigravity conversation ids are plain UUID text. Validate the shape before
// any CLI call so a corrupted record can never reach `agy conversations clean`.
const UUID_CORE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_PATTERN = new RegExp(`^${UUID_CORE}$`, "i");

/**
 * CL-F4: root-level `jetbox_summaries_proto.pb.<uuid>.tmp` orphans. The uuid
 * group is the conversation id; only regular files (never symlinks) qualify.
 */
const JETBOX_TMP_PATTERN = new RegExp(`^jetbox_summaries_proto\\.pb\\.(${UUID_CORE})\\.tmp$`, "i");

/** CL-F4: an orphan must be recursively stale for MORE than 7 days. */
const ORPHAN_STALE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * CL-F4: recursive staleness probe for a brain orphan candidate. Returns the
 * MAX mtimeMs over the directory itself and every descendant (any recent file
 * disqualifies the orphan), plus file/byte aggregates for the audit detail.
 * Symlinks are never followed (their own lstat mtime/size counts), so cycles
 * and out-of-root traversal are impossible. Read-only: no content is read.
 *
 * Fix-ASC-Timeout: when `staleCutoffMs` (= Date.now() - ORPHAN_STALE_MS) is
 * supplied, the FIRST entry whose mtimeMs exceeds the cutoff disqualifies the
 * candidate and short-circuits the remaining walk — a brain directory with a
 * recent file no longer costs a full recursive lstat of thousands of files.
 * A qualifying (fully stale) directory is still walked completely so `files`,
 * `bytes` and `maxMs` stay exact. Without the cutoff the behavior is unchanged.
 *
 * Fix-ASC-Speedup §2: sibling entries are lstat'd in bounded concurrent chunks
 * (16 per `Promise.all`) instead of one-by-one, so a large stale directory is
 * scanned quickly while the first recent entry still short-circuits the rest.
 */
const STALENESS_SCAN_CHUNK = 16;

export async function directoryStaleness(
  dir: string,
  staleCutoffMs?: number,
): Promise<{ maxMs: number; files: number; bytes: number }> {
  const self = await lstat(dir);
  let maxMs = self.mtimeMs;
  let files = 0;
  let bytes = 0;
  let disqualified = staleCutoffMs !== undefined && self.mtimeMs > staleCutoffMs;
  async function walk(current: string): Promise<void> {
    if (disqualified) return;
    const entries = await readdir(current, { withFileTypes: true });
    for (let start = 0; start < entries.length; start += STALENESS_SCAN_CHUNK) {
      if (disqualified) return;
      const chunk = entries.slice(start, start + STALENESS_SCAN_CHUNK);
      await Promise.all(
        chunk.map(async (entry) => {
          if (disqualified) return;
          const childPath = path.join(current, entry.name);
          const info = await lstat(childPath);
          if (info.mtimeMs > maxMs) maxMs = info.mtimeMs;
          if (staleCutoffMs !== undefined && info.mtimeMs > staleCutoffMs) {
            disqualified = true;
            return;
          }
          if (entry.isDirectory()) {
            await walk(childPath);
          } else {
            files += 1;
            bytes += info.size;
          }
        }),
      );
    }
  }
  await walk(dir);
  return { maxMs, files, bytes };
}

function isFileMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * S8 (dispatch 137-A, audit-136-z1): resolve the brain root fail-closed.
 * <root>/brain must be a regular directory (never a symlink/junction) whose
 * realpath stays strictly inside the data root's realpath. Returns null when
 * the brain root is absent; throws on any link/out-of-root shape so neither
 * the orphan scan nor the confirmed manual repair can follow an escaping root
 * and rm -rf an external directory. Error text carries no filesystem paths.
 */
async function resolveContainedBrainRoot(baseDir: string): Promise<string | null> {
  const brainDir = path.join(baseDir, "brain");
  let info;
  try {
    info = await lstat(brainDir);
  } catch (error) {
    if (isFileMissing(error)) return null;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      "Refusing Antigravity brain root: brain is not a regular directory (symlink/junction escape guard)",
    );
  }
  const realBaseDir = await realpath(baseDir);
  const realBrainDir = await realpath(brainDir);
  if (!realBrainDir.startsWith(realBaseDir + path.sep)) {
    throw new Error(
      "Refusing Antigravity brain root: brain resolves outside the data root (symlink/junction escape guard)",
    );
  }
  return realBrainDir;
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
 * Provider ids this adapter owns. v0.6.0: the legacy `antigravity-forms` alias
 * was retired after a full paginated scan of every online host confirmed zero
 * archived sessions under it; the daemon config may still key the executable by
 * that alias, so provider-launch keeps accepting it for resolution only.
 */
export const ANTIGRAVITY_PROVIDER_IDS = ["antigravity"] as const;

// Short backoff while the CLI's database lock is held by another process.
// Three retries after the initial attempt -> at most four CLI invocations.
const LOCK_RETRY_DELAYS_MS = [100, 300, 900];

/**
 * Bounded concurrency for the exported multi-id brain orphan batch helper.
 * R86: the production engine currently calls that helper with one id per guarded
 * target, so this concurrency applies only to direct multi-id callers.
 */
export const BRAIN_DELETE_CONCURRENCY = 4;

export interface AntigravityRootOptions {
  /** Test sandbox home; root becomes `<home>/.gemini/antigravity-cli` when env has no override. */
  home?: string;
  /**
   * Environment to search for ANTIGRAVITY_HOME. When provided it is
   * authoritative: an explicit env (even empty) never falls back to the host
   * process.env.
   */
  env?: NodeJS.ProcessEnv;
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
}

/**
 * Dispatch 100-A G1-03: resolve the effective Antigravity data root with the
 * same strict priority as dsh.ts resolveDshRoot (test-sandbox escape red line):
 *   1. injected env with a non-empty ANTIGRAVITY_HOME → that value AS-IS.
 *      Upstream's builtin usage source treats the override as the data root
 *      itself (`env.ANTIGRAVITY_HOME ?? path.join(env.HOME ?? homedir(),
 *      ".gemini", "antigravity-cli")`) — no tilde expansion, unlike DSH.
 *   2. injected home → `<home>/.gemini/antigravity-cli` (NEVER the host's
 *      ANTIGRAVITY_HOME — an explicit test sandbox must not escape to the real
 *      store);
 *   3. neither injected → process.env ANTIGRAVITY_HOME, else the default root.
 * Env keys match case-insensitively on Windows (exact key on POSIX), mirroring
 * resolveDshRoot. Every scan / probe / brain / jetbox / batch-verify root in
 * this adapter resolves through here so a daemon-level ANTIGRAVITY_HOME can
 * never split the disk probes from the CLI's real data root.
 */
export function resolveAntigravityRoot(options: AntigravityRootOptions = {}): string {
  const { home, env, platform = process.platform } = options;
  const findAntigravityHome = (source: NodeJS.ProcessEnv): string | undefined => {
    if (platform === "win32") {
      for (const [key, candidate] of Object.entries(source)) {
        if (key.toLowerCase() === "antigravity_home" && typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
      return undefined;
    }
    const value = source.ANTIGRAVITY_HOME;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  if (env !== undefined) {
    const fromEnv = findAntigravityHome(env);
    if (fromEnv) return fromEnv;
  }
  if (home !== undefined) return path.join(home, ".gemini", "antigravity-cli");
  if (env === undefined) {
    const fromProcess = findAntigravityHome(process.env);
    if (fromProcess) return fromProcess;
  }
  return path.join(homedir(), ".gemini", "antigravity-cli");
}

/**
 * Antigravity keeps conversations in a local SQLite store. No native
 * soft-archive sync: archiving keeps the underlying data; hard delete goes
 * through `agy conversations clean --yes <id>`.
 */
export const antigravityAdapter: LifecycleAdapter = {
  id: "antigravity",
  matches: (provider) => (ANTIGRAVITY_PROVIDER_IDS as readonly string[]).includes(provider),
  capabilities: { hardDelete: true, detectEphemeral: true },
  hardDelete: true,
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return extractNativeSessionId(record);
  },
  async inspect(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<NativeInspection> {
    const root = resolveAntigravityRoot({
      home: dependencies.home,
      env: dependencies.env,
      platform: dependencies.platform,
    });
    return inspectAntigravitySession(target.nativeSessionId, root);
  },
  async purge(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<PurgeReport> {
    const root = resolveAntigravityRoot({
      home: dependencies.home,
      env: dependencies.env,
      platform: dependencies.platform,
    });
    return purgeAntigravitySession(target.nativeSessionId, root, (uuid) =>
      runOfficialAntigravityClean(uuid, dependencies, target.cwd),
    );
  },
  async scanEphemeralOrphans(context: EphemeralScanContext): Promise<EphemeralScanResult> {
    const baseDir = resolveAntigravityRoot({ home: context.home, env: context.env, platform: context.platform });
    const dbPath = path.join(baseDir, "conversation_summaries.db");
    const conversationsDir = path.join(baseDir, "conversations");

    // Existence probe first: a missing database means Antigravity is not
    // installed (or has no data yet) on this machine — a clean empty scan.
    try {
      await stat(dbPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { items: [], warnings: [] };
      // The store may exist but be unreadable; never hide that from the audit.
      return {
        items: [],
        warnings: [
          // ASC-A2 (dispatch 140-B, all-paths since 144-M): the warning is rendered
          // in the audit panel; redact every absolute path before it leaves the adapter.
          redactAbsolutePaths(
            `antigravity conversation scan failed: cannot access ${dbPath}: ${errorMessage(error, "unknown error")}`,
          ),
        ],
      };
    }

    // Only filter out SQLite tombstones when the conversations storage exists.
    const verifyOnDisk = existsSync(conversationsDir);
    let db: DatabaseSync | null = null;
    try {
      db = await openReadOnlySqlite(dbPath);
      const rows = allRows(
        db.prepare("SELECT conversation_id FROM conversation_summaries WHERE step_count = 0"),
      );
      const items: EphemeralScanResult["items"] = [];
      const warnings: string[] = [];
      for (const row of rows) {
        const id = row.conversation_id;
        // Strict signature: a well-formed UUID with zero steps, not owned by
        // any Paseo record. Malformed rows are never reported.
        if (typeof id !== "string" || !UUID_PATTERN.test(id)) continue;
        if (context.activeNativeSessionIds.has("antigravity", id)) continue;
        if (
          verifyOnDisk &&
          !existsSync(path.join(conversationsDir, `${id}.db`)) &&
          !existsSync(path.join(conversationsDir, `${id}.pb`))
        ) {
          continue;
        }
        items.push({
          provider: "antigravity",
          nativeSessionId: id,
          reason: "zero_step_conversation",
          detail: null,
        });
      }

      // CL-F4: brain orphans — UUID directories under brain/ with NO summary
      // row, NO conversations/<id>.db|.pb, not owned by any Paseo record, and
      // recursively stale for more than 7 days (ANY recent file disqualifies).
      // Reported for the MANUAL "audit → click repair" flow only; the repair
      // re-verifies every signature element and the UI warns that brain
      // directories may contain `.user_uploaded/` / `scratch/` user files.
      const summaryIds = new Set<string>();
      for (const row of allRows(db.prepare("SELECT conversation_id FROM conversation_summaries"))) {
        if (typeof row.conversation_id === "string") summaryIds.add(row.conversation_id);
      }
      const brainDir = path.join(baseDir, "brain");
      let brainEntries: Dirent[] = [];
      let realBrainDir: string | null = null;
      // S8: lstat the brain root BEFORE following it — a symlink/junction at
      // <root>/brain must never redirect enumeration outside the data root.
      try {
        realBrainDir = await resolveContainedBrainRoot(baseDir);
      } catch (error) {
        warnings.push(
          redactAbsolutePaths(
            `antigravity brain orphan scan refused: ${errorMessage(error, "unknown error")}`,
          ),
        );
      }
      if (realBrainDir !== null) {
        try {
          brainEntries = await readdir(brainDir, { withFileTypes: true });
        } catch (error) {
          if (!isFileMissing(error)) throw error;
        }
      }
      for (const entry of brainEntries) {
        const id = entry.name;
        // Dirent.isDirectory() is false for symlinks; lstat re-checks below.
        if (!entry.isDirectory() || !UUID_PATTERN.test(id)) continue;
        if (summaryIds.has(id)) continue;
        if (context.activeNativeSessionIds.has("antigravity", id)) continue;
        if (
          existsSync(path.join(conversationsDir, `${id}.db`)) ||
          existsSync(path.join(conversationsDir, `${id}.pb`))
        ) {
          continue;
        }
        const dirPath = path.join(brainDir, id);
        try {
          const info = await lstat(dirPath);
          if (info.isSymbolicLink() || !info.isDirectory()) continue;
          const real = await realpath(dirPath);
          if (!realBrainDir || !real.startsWith(realBrainDir + path.sep)) continue;
          const stale = await directoryStaleness(dirPath, Date.now() - ORPHAN_STALE_MS);
          if (Date.now() - stale.maxMs <= ORPHAN_STALE_MS) continue;
          items.push({
            provider: "antigravity",
            nativeSessionId: id,
            reason: "brain_orphan",
            detail: `${stale.files} files, ${stale.bytes} bytes, no summary row, stale > 7 days`,
          });
        } catch (error) {
          warnings.push(
            redactAbsolutePaths(
              `antigravity brain orphan scan: cannot verify ${id}: ${errorMessage(error, "unknown error")}`,
            ),
          );
        }
      }

      // CL-F4: stale root-level jetbox_summaries_proto.pb.<uuid>.tmp orphans
      // (regular files only, mtime > 7 days). Same manual-only repair flow.
      let rootEntries: Dirent[] = [];
      try {
        rootEntries = await readdir(baseDir, { withFileTypes: true });
      } catch (error) {
        if (!isFileMissing(error)) throw error;
      }
      const seenJetboxIds = new Set<string>();
      for (const entry of rootEntries) {
        const match = JETBOX_TMP_PATTERN.exec(entry.name);
        if (!match || !entry.isFile()) continue;
        const id = match[1]!;
        if (seenJetboxIds.has(id)) continue;
        if (context.activeNativeSessionIds.has("antigravity", id)) continue;
        const filePath = path.join(baseDir, entry.name);
        try {
          const info = await lstat(filePath);
          if (!info.isFile()) continue;
          if (Date.now() - info.mtimeMs <= ORPHAN_STALE_MS) continue;
          seenJetboxIds.add(id);
          items.push({
            provider: "antigravity",
            nativeSessionId: id,
            reason: "jetbox_tmp_orphan",
            detail: `${entry.name}, ${info.size} bytes, stale > 7 days`,
          });
        } catch (error) {
          warnings.push(
            redactAbsolutePaths(
              `antigravity jetbox tmp scan: cannot verify ${entry.name}: ${errorMessage(error, "unknown error")}`,
            ),
          );
        }
      }
      return { items, warnings };
    } catch (error) {
      // The database exists but the scan failed (module unavailable, locked,
      // permission denied, corrupt, schema change): surface the exact error.
      return {
        items: [],
        warnings: [
          redactAbsolutePaths(
            `antigravity conversation scan failed: ${errorMessage(error, "unknown error")}`,
          ),
        ],
      };
    } finally {
      try {
        db?.close();
      } catch {
        // Best-effort close; never let cleanup mask the scan result.
      }
    }
  },
};

/**
 * R86 blocking-2: read-only zero-step signature probe for the derived
 * `zero_step_conversation` ephemeral target. The formal lifecycle inspect/purge
 * treats any existing summary row + conversation files as present and invokes
 * the official `agy conversations clean --yes <uuid>` CLI; this helper enforces
 * the extra ephemeral boundary that the row is STILL a zero-step conversation.
 * A missing row, a non-zero step_count, an unreadable/corrupt store or a busy
 * lock is never treated as permission to delete a normal multi-step session.
 */
export type AntigravityZeroStepProbe =
  | { state: "zero_step" }
  | { state: "not_zero_step" }
  | { state: "absent" }
  | { state: "unknown"; terminal: boolean; reason: string };

export async function probeAntigravityZeroStepConversation(
  uuidInput: unknown,
  dependencies: AdapterDependencies = {},
): Promise<AntigravityZeroStepProbe> {
  if (!isValidUuid(uuidInput)) {
    return { state: "unknown", terminal: true, reason: "Antigravity zero-step 空壳 ID 非法" };
  }
  const uuid = uuidInput;
  let root: string;
  try {
    root = resolveAntigravityRoot({
      home: dependencies.home,
      env: dependencies.env,
      platform: dependencies.platform,
    });
  } catch (error) {
    return {
      state: "unknown",
      terminal: true,
      reason: redactAbsolutePaths(`无法解析 Antigravity 根目录: ${errorMessage(error, "unknown error")}`),
    };
  }
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    return {
      state: "unknown",
      terminal: true,
      reason: isAbsentError(error)
        ? "Antigravity 数据根目录不存在，无法核实 zero-step 签名"
        : redactAbsolutePaths(`Antigravity 数据根不可读: ${errorMessage(error, "unknown error")}`),
    };
  }
  if (!rootInfo.isDirectory()) {
    return { state: "unknown", terminal: true, reason: "Antigravity 数据根路径不是常规目录，无法核实 zero-step 签名" };
  }
  let db: DatabaseSync | null = null;
  try {
    db = await openReadOnlySqlite(path.join(root, "conversation_summaries.db"));
    const row = db
      .prepare("SELECT step_count FROM conversation_summaries WHERE conversation_id = ?")
      .get(uuid) as { step_count?: unknown } | undefined;
    if (!row) return { state: "absent" };
    return typeof row.step_count === "number" && row.step_count === 0
      ? { state: "zero_step" }
      : { state: "not_zero_step" };
  } catch (error) {
    if (isBusySqliteError(error)) {
      return {
        state: "unknown",
        terminal: false,
        reason: redactAbsolutePaths(`Antigravity zero-step 摘要库暂被占用（可重试）: ${errorMessage(error, "unknown error")}`),
      };
    }
    return {
      state: "unknown",
      terminal: true,
      reason: redactAbsolutePaths(`Antigravity zero-step 摘要签名无法只读核实: ${errorMessage(error, "unknown error")}`),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort close; the probe never changes disk state
    }
  }
}

/**
 * CL-F4: guarded manual repair of a brain orphan. Re-verifies the FULL scan
 * signature at delete time (regular non-symlink UUID directory, realpath
 * inside brain/, no summary row, no conversations/<id>.db|.pb, recursively
 * stale > 7 days), then removes it root-contained and verifies the deletion
 * on disk. Any signature element that no longer holds throws (fail-closed);
 * an already-gone directory reports "missing". NEVER calls the agy CLI.
 */
async function deleteBrainOrphan(
  id: string,
  dependencies: AdapterDependencies,
  options: { summaryVerified?: boolean } = {},
): Promise<"deleted" | "missing"> {
  const baseDir = resolveAntigravityRoot({ home: dependencies.home, env: dependencies.env, platform: dependencies.platform });
  const brainDir = path.join(baseDir, "brain");
  const dirPath = path.join(brainDir, id);
  let info;
  try {
    info = await lstat(dirPath);
  } catch (error) {
    if (isFileMissing(error)) return "missing";
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Refusing Antigravity brain orphan delete: ${id} is not a regular directory`,
    );
  }
  // S8: the brain root itself must be a regular directory strictly inside the
  // data root; a symlink/junction at <root>/brain must never let the rm escape.
  const realBrainDir = await resolveContainedBrainRoot(baseDir);
  if (realBrainDir === null) {
    throw new Error(
      `Refusing Antigravity brain orphan delete: brain root is missing for ${id} (fail-closed)`,
    );
  }
  const realDir = await realpath(dirPath);
  if (!realDir.startsWith(realBrainDir + path.sep)) {
    throw new Error(
      `Refusing Antigravity brain orphan delete: ${id} resolves outside the brain root`,
    );
  }
  if (
    existsSync(path.join(baseDir, "conversations", `${id}.db`)) ||
    existsSync(path.join(baseDir, "conversations", `${id}.pb`))
  ) {
    throw new Error(
      `Refusing Antigravity brain orphan delete: conversation files reappeared for ${id} (fail-closed)`,
    );
  }
  // Fix-ASC-Speedup §2: a batch may have already verified summary absence with
  // ONE shared read-only SQLite open; skip only that reopen, never the other
  // signature checks. Without the shared verification this stays self-contained.
  if (!options.summaryVerified) {
    const dbPath = path.join(baseDir, "conversation_summaries.db");
    try {
      await stat(dbPath);
    } catch (error) {
      if (isFileMissing(error)) {
        throw new Error(
          `Refusing Antigravity brain orphan delete: conversation_summaries.db is unavailable, cannot re-verify the no-summary-row signature for ${id} (fail-closed)`,
        );
      }
      throw error;
    }
    let db: DatabaseSync;
    try {
      db = await openReadOnlySqlite(dbPath);
    } catch (error) {
      throw new Error(
        `Refusing Antigravity brain orphan delete: cannot open conversation_summaries.db read-only (${errorMessage(error, "unknown error")}); fail-closed`,
      );
    }
    try {
      const rows = db
        .prepare("SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?")
        .all(id);
      if (rows.length > 0) {
        throw new Error(
          `Refusing Antigravity brain orphan delete: a summary row reappeared for ${id} (fail-closed)`,
        );
      }
    } finally {
      try {
        db.close();
      } catch {
        // Best-effort close.
      }
    }
  }
  const stale = await directoryStaleness(dirPath, Date.now() - ORPHAN_STALE_MS);
  if (Date.now() - stale.maxMs <= ORPHAN_STALE_MS) {
    throw new Error(
      `Refusing Antigravity brain orphan delete: recent activity detected in ${id} (fail-closed)`,
    );
  }
  // fs.rm never follows symlinks: contained entries are unlinked, not chased.
  // Fix-ASC-Timeout: bounded retries absorb transient Windows file-handle
  // holds (antivirus / indexer) so one locked entry does not fail the whole
  // directory delete. The full signature re-verification above and the
  // post-delete disk existence check below are unchanged.
  await rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  if (await pathExists(dirPath)) {
    throw new Error(`Antigravity brain orphan ${id} deletion did not take effect on disk`);
  }
  return "deleted";
}

/**
 * CL-F4: guarded manual repair of a stale jetbox tmp orphan. Re-verifies the
 * regular-file + staleness signature, removes the exact root-level file and
 * verifies it is gone. NEVER calls the agy CLI.
 */
export async function deleteJetboxTmpOrphan(
  id: string,
  dependencies: AdapterDependencies,
): Promise<"deleted" | "missing"> {
  const baseDir = resolveAntigravityRoot({ home: dependencies.home, env: dependencies.env, platform: dependencies.platform });
  const filePath = path.join(baseDir, `jetbox_summaries_proto.pb.${id}.tmp`);
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (isFileMissing(error)) return "missing";
    throw error;
  }
  if (!info.isFile()) {
    throw new Error(
      `Refusing Antigravity jetbox tmp delete: ${filePath} is not a regular file`,
    );
  }
  if (Date.now() - info.mtimeMs <= ORPHAN_STALE_MS) {
    throw new Error(
      `Refusing Antigravity jetbox tmp delete: recent activity detected for ${id} (fail-closed)`,
    );
  }
  await rm(filePath, { force: true, maxRetries: 3, retryDelay: 50 });
  if (await pathExists(filePath)) {
    throw new Error(`Antigravity jetbox tmp orphan ${id} deletion did not take effect on disk`);
  }
  return "deleted";
}



/**
 * Fix-ASC-Speedup §2: ONE shared read-only SQLite verification for a whole
 * brain_orphan batch. Fail-closed: a missing / locked / unreadable store, or
 * any id whose summary row reappeared, refuses the ENTIRE batch.
 */
export async function verifyBrainOrphanBatchSummary(
  ids: readonly string[],
  dependencies: AdapterDependencies,
): Promise<void> {
  const baseDir = resolveAntigravityRoot({ home: dependencies.home, env: dependencies.env, platform: dependencies.platform });
  let db: DatabaseSync;
  try {
    db = await openReadOnlySqlite(path.join(baseDir, "conversation_summaries.db"));
  } catch (error) {
    throw new Error(
      `Refusing Antigravity brain orphan batch: cannot open conversation_summaries.db read-only (${errorMessage(error, "unknown error")}); fail-closed`,
    );
  }
  try {
    const summaryIds = new Set<string>();
    for (const row of allRows(db.prepare("SELECT conversation_id FROM conversation_summaries"))) {
      if (typeof row.conversation_id === "string") summaryIds.add(row.conversation_id);
    }
    for (const id of ids) {
      if (summaryIds.has(id)) {
        throw new Error(
          `Refusing Antigravity brain orphan batch: a summary row reappeared for ${id} (fail-closed)`,
        );
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      // Best-effort close.
    }
  }
}

export interface BrainBatchItemResult {
  id: string;
  status: "deleted" | "missing" | "failed";
  error: string | null;
}

/**
 * Fix-ASC-Speedup §2: bounded-concurrency brain_orphan batch deletion. Opens
 * the shared read-only SQLite ONCE (fail-closed), then deletes independent
 * directories with at most BRAIN_DELETE_CONCURRENCY workers. Each item keeps
 * the FULL deleteBrainOrphan signature re-verification (realpath root, no
 * conversation files, staleness, rm retries, post-delete disk check); only the
 * summary-row reopen is shared. Every settled item is reported immediately via
 * `onResult` (the caller writes its audit line + progress); the signal is
 * checked before dispatching each next item, already-dispatched items finish.
 *
 * R86 production note: the cleanup engine invokes this export as
 * `deleteBrainOrphanBatch([id], deps, hooks)` once per guarded ephemeral target.
 * The shared-SQLite/concurrency optimization therefore benefits direct
 * multi-id callers only; production currently performs one summary verification
 * per target and does not coalesce provider CLI invocations across targets.
 */
export async function deleteBrainOrphanBatch(
  ids: readonly string[],
  dependencies: AdapterDependencies,
  hooks: {
    signal?: AbortSignal;
    onResult: (result: BrainBatchItemResult) => Promise<void> | void;
  },
): Promise<void> {
  await verifyBrainOrphanBatchSummary(ids, dependencies);
  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      if (hooks.signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= ids.length) return;
      const id = ids[index]!;
      let result: BrainBatchItemResult;
      try {
        const outcome = await deleteBrainOrphan(id, dependencies, { summaryVerified: true });
        result = { id, status: outcome, error: null };
      } catch (error) {
        result = { id, status: "failed", error: errorMessage(error, "Deletion failed") };
      }
      await hooks.onResult(result);
    }
  }
  const workerCount = Math.min(BRAIN_DELETE_CONCURRENCY, ids.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

// ── 229-5 lifecycle inspect/purge (dispatch 232-A, r2-1/r2-4 + r3-1/r3-2) ────

export interface AntigravityAdapterOptions {
  /** Fixed data root override. When omitted, resolve from dependencies/env per call. */
  root?: string;
  /** Injected official `agy conversations clean --yes <UUID>` execution. */
  runOfficialClean?: (uuid: string) => Promise<void>;
}

export type AntigravityLifecycleAdapter = Pick<
  LifecycleAdapter,
  "id" | "matches" | "hardDelete" | "inspect" | "purge"
>;

const ANTIGRAVITY_BLOCKING_FILE_SUFFIXES: ReadonlyArray<{ suffix: string; category: string }> = [
  { suffix: ".db", category: "antigravity.conversations.db" },
  { suffix: ".pb", category: "antigravity.conversations.pb" },
  { suffix: ".db-wal", category: "antigravity.conversations.db-wal" },
  { suffix: ".db-shm", category: "antigravity.conversations.db-shm" },
];

const ANTIGRAVITY_ANCILLARY_SPECS: ReadonlyArray<{
  category: string;
  rel: (uuid: string) => string;
  directory?: boolean;
}> = [
  { category: "antigravity.brain", rel: (uuid) => `brain/${uuid}/`, directory: true },
  { category: "antigravity.annotations", rel: (uuid) => `annotations/${uuid}.pbtxt` },
  { category: "antigravity.implicit", rel: (uuid) => `implicit/${uuid}.pb` },
  { category: "antigravity.presence", rel: (uuid) => `presence/${uuid}.lock` },
  { category: "antigravity.jetbox_tmp", rel: (uuid) => `jetbox_summaries_proto.pb.${uuid}.tmp` },
];

async function antigravityEntryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isAbsentError(error)) return false;
    throw error;
  }
}

async function probeAntigravitySummaryRow(
  dbPath: string,
  uuid: string,
): Promise<{ present: boolean; inspection?: NativeInspection }> {
  let db: DatabaseSync | null = null;
  const loc: ResidueView[] = [
    { category: "antigravity.summary_row", location: "conversation_summaries.db (conversation_id)" },
  ];
  try {
    db = await openReadOnlySqlite(dbPath);
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'")
      .get();
    if (!table) {
      return {
        present: false,
        inspection: cleanUnknown("Antigravity 汇总库结构不认识：缺少 conversation_summaries 表", [
          { category: "antigravity.summary_schema", location: "conversation_summaries.db" },
        ]),
      };
    }
    const columns = db.prepare('PRAGMA table_info("conversation_summaries")').all();
    if (!columns.some((column) => (column as { name?: unknown }).name === "conversation_id")) {
      return {
        present: false,
        inspection: cleanUnknown("Antigravity 汇总库结构不认识：缺少 conversation_id 列", [
          { category: "antigravity.summary_schema", location: "conversation_summaries.db" },
        ]),
      };
    }
    const row = db
      .prepare("SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?")
      .get(uuid);
    return { present: Boolean(row) };
  } catch (error) {
    if (isBusySqliteError(error)) {
      return {
        present: false,
        inspection: retryableUnknown(
          `Antigravity 汇总库暂被占用（可重试）: ${textOf(error)}`,
          loc,
        ),
      };
    }
    return {
      present: false,
      inspection: cleanUnknown(`Antigravity 汇总库无法只读核实: ${textOf(error)}`, loc),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort close
    }
  }
}

/**
 * Read-only Antigravity inspection (r2-1 blocking/ancillary split):
 *  - BLOCKING: `conversation_summaries` row for the UUID, plus
 *    `conversations/<UUID>.db/.pb/.db-wal/.db-shm`.
 *  - ANCILLARY (reported, never blocking, never auto-deleted):
 *    `brain/<UUID>/`, `annotations/<UUID>.pbtxt`, `implicit/<UUID>.pb`,
 *    `presence/<UUID>.lock`, root `jetbox_summaries_proto.pb.<UUID>.tmp`.
 *  - `crashes/*<UUID>*.log` are diagnostic logs and deliberately not probed.
 * r3-1/r3-2: invalid id, missing/unreadable root, or a root that has neither
 * the summary DB nor `conversations/` is terminal unknown — never clean.
 */
async function inspectAntigravitySession(
  uuidInput: unknown,
  root: string,
): Promise<NativeInspection> {
  if (!isValidUuid(uuidInput)) {
    return invalidIdInspection("Antigravity", "antigravity.invalid_id", "conversation_id");
  }
  const uuid = uuidInput;
  const rootLoc: ResidueView = { category: "antigravity.root", location: "antigravity-cli data root" };
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (isAbsentError(error)) {
      return cleanUnknown(
        "Antigravity 数据根目录不存在（目录缺失或路径不对），无法核实清净",
        [rootLoc],
      );
    }
    return unknownFromError("Antigravity 数据根目录不可读", error, [rootLoc]);
  }
  if (!rootInfo.isDirectory()) {
    return cleanUnknown("Antigravity 数据根路径不是常规目录，无法核实清净", [rootLoc]);
  }

  const dbPath = path.join(root, "conversation_summaries.db");
  const conversationsDir = path.join(root, "conversations");
  let dbExists: boolean;
  let conversationsExists: boolean;
  try {
    dbExists = await antigravityEntryExists(dbPath);
    conversationsExists = await antigravityEntryExists(conversationsDir);
  } catch (error) {
    return unknownFromError("Antigravity 数据根不可读", error, [
      { category: "antigravity.root", location: "conversation_summaries.db / conversations/" },
    ]);
  }
  if (!dbExists && !conversationsExists) {
    return cleanUnknown(
      "Antigravity 数据根缺少 conversation_summaries.db 与 conversations/（结构不认识或路径不对），无法核实清净",
      [rootLoc],
    );
  }
  if (conversationsExists) {
    let conversationsInfo;
    try {
      conversationsInfo = await lstat(conversationsDir);
    } catch (error) {
      return unknownFromError("Antigravity conversations 路径不可读", error, [
        { category: "antigravity.conversations", location: "conversations/" },
      ]);
    }
    if (conversationsInfo.isSymbolicLink() || !conversationsInfo.isDirectory()) {
      return cleanUnknown(
        "Antigravity conversations 路径不是常规目录（符号链接/非目录），无法核实清净",
        [{ category: "antigravity.conversations", location: "conversations/" }],
      );
    }
  }

  const blockers: ResidueView[] = [];
  if (dbExists) {
    const summary = await probeAntigravitySummaryRow(dbPath, uuid);
    if (summary.inspection) return summary.inspection;
    if (summary.present) {
      blockers.push({
        category: "antigravity.summary_row",
        location: "conversation_summaries.db (conversation_id)",
      });
    }
  }
  try {
    for (const spec of ANTIGRAVITY_BLOCKING_FILE_SUFFIXES) {
      const name = `${uuid}${spec.suffix}`;
      if (await antigravityEntryExists(path.join(conversationsDir, name))) {
        blockers.push({ category: spec.category, location: `conversations/${name}` });
      }
    }
  } catch (error) {
    return unknownFromError("Antigravity conversations 残留检查失败", error, [
      { category: "antigravity.conversations", location: "conversations/" },
    ]);
  }

  const ancillary: ResidueView[] = [];
  try {
    for (const spec of ANTIGRAVITY_ANCILLARY_SPECS) {
      const rel = spec.rel(uuid);
      const diskPath = spec.directory ? rel.slice(0, -1) : rel;
      if (await antigravityEntryExists(path.join(root, ...diskPath.split("/")))) {
        ancillary.push({ category: spec.category, location: rel });
      }
    }
  } catch (error) {
    return unknownFromError("Antigravity 附属数据检查失败", error, [
      { category: "antigravity.ancillary", location: "antigravity-cli data root" },
    ]);
  }

  if (blockers.length > 0) {
    return ancillary.length > 0
      ? { verdict: "present", residues: blockers, ancillary }
      : { verdict: "present", residues: blockers };
  }
  return ancillary.length > 0 ? { verdict: "clean", ancillary } : { verdict: "clean" };
}

/** Official CLI deletion with the historical lock backoff; output text is never a verdict. */
async function runOfficialAntigravityClean(
  uuid: string,
  dependencies: AdapterDependencies,
  cwd: string,
): Promise<void> {
  const maxAttempts = LOCK_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await runProviderCommand(
        dependencies,
        ANTIGRAVITY_PROVIDER_IDS,
        "agy",
        ["conversations", "clean", "--yes", uuid],
        cwd,
      );
      return;
    } catch (error) {
      const isLastAttempt = attempt === maxAttempts - 1;
      if (!isRetryableLockError(error) || isLastAttempt) throw error;
      await sleep(LOCK_RETRY_DELAYS_MS[attempt]!);
    }
  }
  throw new Error("Antigravity deletion retry loop exhausted");
}

/**
 * Delete ONLY the official conversation through `agy conversations clean`.
 * Never interprets stdout/stderr/exit code as clean or missing, and never
 * touches ancillary data. The engine always follows with a fresh `inspect`.
 */
async function purgeAntigravitySession(
  uuidInput: unknown,
  root: string,
  runner: ((uuid: string) => Promise<void>) | undefined,
): Promise<PurgeReport> {
  if (!isValidUuid(uuidInput)) return invalidIdRefusal("Antigravity");
  if (!runner) return { refused: { reason: "未配置官方 agy 清理执行器" } };
  const uuid = uuidInput;
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    return {
      refused: {
        reason: isAbsentError(error)
          ? "Antigravity 数据根目录不存在，拒绝执行 CLI 清理"
          : redactAbsolutePaths(`Antigravity 数据根目录不可读（${textOf(error)}），拒绝执行 CLI 清理`),
      },
    };
  }
  if (!rootInfo.isDirectory()) {
    return { refused: { reason: "Antigravity 数据根路径不是常规目录，拒绝执行 CLI 清理" } };
  }
  let dbExists: boolean;
  let conversationsExists: boolean;
  try {
    dbExists = await antigravityEntryExists(path.join(root, "conversation_summaries.db"));
    conversationsExists = await antigravityEntryExists(path.join(root, "conversations"));
  } catch {
    return { refused: { reason: "Antigravity 数据根不可读，拒绝执行 CLI 清理" } };
  }
  if (!dbExists && !conversationsExists) {
    return { refused: { reason: "Antigravity 数据根缺少 conversation_summaries.db 与 conversations/，拒绝执行 CLI 清理" } };
  }
  await runner(uuid);
  return {};
}

/**
 * Factory used by the core tests and by composition roots that need a fixed
 * data root or an injected official clean runner. It shares the exact same
 * implementation as the singleton `antigravityAdapter`.
 */
export function createAntigravityAdapter(
  options: AntigravityAdapterOptions = {},
): AntigravityLifecycleAdapter {
  const fixedRoot = options.root;
  const injectedRunner = options.runOfficialClean;
  const rootFor = (dependencies: AdapterDependencies): string =>
    fixedRoot ??
    resolveAntigravityRoot({
      home: dependencies.home,
      env: dependencies.env,
      platform: dependencies.platform,
    });
  return {
    id: "antigravity",
    matches: (provider) => (ANTIGRAVITY_PROVIDER_IDS as readonly string[]).includes(provider),
    hardDelete: true,
    async inspect(
      target: LifecycleNativeTarget,
      dependencies: AdapterDependencies = {},
    ): Promise<NativeInspection> {
      return inspectAntigravitySession(target.nativeSessionId, rootFor(dependencies));
    },
    async purge(
      target: LifecycleNativeTarget,
      dependencies: AdapterDependencies = {},
    ): Promise<PurgeReport> {
      return purgeAntigravitySession(
        target.nativeSessionId,
        rootFor(dependencies),
        injectedRunner ? (uuid) => injectedRunner(uuid) : undefined,
      );
    },
  };
}
