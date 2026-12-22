import { existsSync, type Dirent } from "node:fs";
import { lstat, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { redactAbsolutePaths } from "../../shared/sanitize";
import { extractNativeSessionId } from "./extract";
import { allRows, openReadOnlySqlite } from "./sqlite";
import type {
  AdapterDependencies,
  EphemeralScanContext,
  EphemeralScanResult,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import {
  errorMessage,
  isMissingSessionError,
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

/** Fix-ASC-Speedup §1: max ids per `agy conversations clean --yes <id...>` call. */
export const ANTIGRAVITY_CLI_BATCH_SIZE = 25;

/** Fix-ASC-Speedup §2: bounded concurrency for independent brain orphan deletes. */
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
export const antigravityAdapter: ProviderLifecycleAdapter = {
  id: "antigravity",
  matches: (provider) => (ANTIGRAVITY_PROVIDER_IDS as readonly string[]).includes(provider),
  capabilities: { hardDelete: true, detectEphemeral: true },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return extractNativeSessionId(record);
  },
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    const record = target.record;
    // Validate before touching the CLI: safe identifier first, then UUID shape.
    const id = assertSafeId(target.nativeSessionId, "Antigravity conversation");
    if (!UUID_PATTERN.test(id)) {
      throw new Error(
        `Refusing non-UUID Antigravity conversation ID: ${JSON.stringify(id).slice(0, 80)}`,
      );
    }

    // CL-F4: brain/jetbox orphans have NO conversation_summaries row, so
    // `agy conversations clean` would answer "not found" and never remove
    // them. The manual repair flow marks them through record.metadata; route
    // them to the guarded root-contained rm path, which RE-VERIFIES the full
    // orphan signature before deleting anything. This marker is only ever set
    // by the consistency repair's confirmed manual flow — never by an
    // automatic sweep.
    const orphanReason = (record.metadata as Record<string, unknown> | null | undefined)
      ?.cleanupOrphanReason;
    if (orphanReason === "brain_orphan") {
      return deleteBrainOrphan(id, dependencies);
    }
    if (orphanReason === "jetbox_tmp_orphan") {
      return deleteJetboxTmpOrphan(id, dependencies);
    }

    const maxAttempts = LOCK_RETRY_DELAYS_MS.length + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const result = await runProviderCommand(
          dependencies,
          ANTIGRAVITY_PROVIDER_IDS,
          "agy",
          ["conversations", "clean", "--yes", id],
          record.cwd,
        );
        const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
        return output.includes("not found") ? "missing" : "deleted";
      } catch (error) {
        if (isMissingSessionError(error)) return "missing";
        const isLastAttempt = attempt === maxAttempts - 1;
        if (!isRetryableLockError(error) || isLastAttempt) throw error;
        await sleep(LOCK_RETRY_DELAYS_MS[attempt]!);
      }
    }
    // Unreachable: the final attempt always returns or throws above.
    throw new Error("Antigravity deletion retry loop exhausted");
  },
  /**
   * Fix-ASC-Speedup §1: batch CLI deletion for regular / zero-step sessions.
   * Verified CLI behavior (read-only probe with two absent UUIDs): the command
   * accepts `[id...]` but FAILS FAST at the first absent id (exit 1, stderr
   * `Error: conversation "<id>" not found`, empty stdout). Therefore this:
   *  - isolates manual-only brain/jetbox orphans to the guarded per-item path
   *    (they NEVER enter the CLI batch);
   *  - validates every id (assertSafeId + UUID shape) and slices into <=25;
   *  - pre-checks existence with ONE read-only query (absent ids -> "missing");
   *  - issues ONE batch CLI call for the existing ids;
   *  - post-verifies every id with ONE read-only query (store + disk); only
   *    confirmed-gone ids are "deleted";
   *  - leaves every target the batch could not confirm-gone UNSETTLED on any
   *    batch error, residual, or unverifiable result — never a false "deleted".
   * M2 (dispatch 137-A, audit-136-z1): the adapter NEVER physically deletes in
   * an internal fallback. Unsettled targets return to the caller's single-source
   * authoritative live re-check (service.ts recheckLiveBeforeDelete /
   * reconciler.ts deleteAndAudit → verifyLiveBeforeHardDelete), which runs
   * IMMEDIATELY before the per-item deleteNative (with the lock backoff). A
   * sharer claiming a native id during the batch window is refused there.
   */
  async deleteNativeBatch(
    targets: NativeTarget[],
    dependencies: AdapterDependencies = {},
  ): Promise<Map<string, "deleted" | "missing" | "unsupported">> {
    const out = new Map<string, "deleted" | "missing" | "unsupported">();
    const perItem = (target: NativeTarget, deps?: AdapterDependencies) =>
      this.deleteNative(target, deps);
    const regular: NativeTarget[] = [];
    for (const target of targets) {
      const reason = (target.record.metadata as Record<string, unknown> | null | undefined)
        ?.cleanupOrphanReason;
      if (reason === "brain_orphan" || reason === "jetbox_tmp_orphan") {
        await settleAntigravityBatchItem(out, target, dependencies, perItem);
        continue;
      }
      regular.push(target);
    }
    for (let start = 0; start < regular.length; start += ANTIGRAVITY_CLI_BATCH_SIZE) {
      const slice = regular.slice(start, start + ANTIGRAVITY_CLI_BATCH_SIZE);
      const valid: Array<{ target: NativeTarget; id: string }> = [];
      for (const target of slice) {
        let id: string;
        try {
          id = assertSafeId(target.nativeSessionId, "Antigravity conversation");
          if (!UUID_PATTERN.test(id)) throw new Error("non-UUID Antigravity conversation ID");
        } catch {
          await settleAntigravityBatchItem(out, target, dependencies, perItem);
          continue;
        }
        valid.push({ target, id });
      }
      if (valid.length === 0) continue;
      let existing: Set<string> | null = null;
      try {
        existing = await probeAntigravityExisting(valid.map((entry) => entry.id), dependencies);
      } catch {
        existing = null;
      }
      const toClean: Array<{ target: NativeTarget; id: string }> = [];
      for (const entry of valid) {
        if (existing && !existing.has(entry.id)) out.set(entry.id, "missing");
        else toClean.push(entry);
      }
      if (toClean.length === 0) continue;
      let batchOk = true;
      try {
        await runProviderCommand(
          dependencies,
          ANTIGRAVITY_PROVIDER_IDS,
          "agy",
          ["conversations", "clean", "--yes", ...toClean.map((entry) => entry.id)],
          toClean[0]!.target.record.cwd,
        );
      } catch {
        batchOk = false;
      }
      let residual: Set<string> | null = null;
      try {
        residual = await probeAntigravityExisting(toClean.map((entry) => entry.id), dependencies);
      } catch {
        residual = null;
      }
      for (const entry of toClean) {
        if (batchOk && residual !== null && !residual.has(entry.id)) {
          out.set(entry.id, "deleted");
          continue;
        }
        // M2 (dispatch 137-A): do NOT delete + settle here. The batch CLI failed,
        // left a residual, or is unverifiable: leave the target UNSETTLED so the
        // caller's live re-check runs immediately before the fallback delete.
        // The old internal per-item fallback bypassed that re-check and could
        // physically delete a native session a late sharer had just claimed.
      }
    }
    return out;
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
async function deleteJetboxTmpOrphan(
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
 * Fix-ASC-Speedup §1: read-only existence probe for a batch of conversation ids.
 * An id EXISTS when it has a conversation_summaries row OR a conversations/<id>
 * .db|.pb file. Opens the SQLite store read-only ONCE per call; a missing /
 * locked / unreadable store throws so the caller falls back instead of guessing.
 */
async function probeAntigravityExisting(
  ids: readonly string[],
  dependencies: AdapterDependencies,
): Promise<Set<string>> {
  const baseDir = resolveAntigravityRoot({ home: dependencies.home, env: dependencies.env, platform: dependencies.platform });
  const conversationsDir = path.join(baseDir, "conversations");
  const existing = new Set<string>();
  for (const id of ids) {
    if (
      existsSync(path.join(conversationsDir, `${id}.db`)) ||
      existsSync(path.join(conversationsDir, `${id}.pb`))
    ) {
      existing.add(id);
    }
  }
  const db = await openReadOnlySqlite(path.join(baseDir, "conversation_summaries.db"));
  try {
    const summaryIds = new Set<string>();
    for (const row of allRows(db.prepare("SELECT conversation_id FROM conversation_summaries"))) {
      if (typeof row.conversation_id === "string") summaryIds.add(row.conversation_id);
    }
    for (const id of ids) if (summaryIds.has(id)) existing.add(id);
  } finally {
    try {
      db.close();
    } catch {
      // Best-effort close.
    }
  }
  return existing;
}

/** Settle one batch target through per-item deleteNative; omit on hard error. */
async function settleAntigravityBatchItem(
  out: Map<string, "deleted" | "missing" | "unsupported">,
  target: NativeTarget,
  dependencies: AdapterDependencies,
  perItem: (target: NativeTarget, deps?: AdapterDependencies) => Promise<"deleted" | "missing" | "unsupported">,
): Promise<void> {
  const id = target.nativeSessionId;
  if (id == null) return;
  try {
    out.set(id, await perItem(target, dependencies));
  } catch (error) {
    if (isMissingSessionError(error)) out.set(id, "missing");
    // Otherwise omit: the caller falls back to per-item deleteNative and
    // surfaces the real error (never a fabricated outcome).
  }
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
