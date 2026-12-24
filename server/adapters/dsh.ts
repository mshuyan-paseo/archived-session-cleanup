import type { Dirent } from "node:fs";
import { readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { redactAbsolutePaths } from "../../shared/sanitize";
import { extractNativeSessionId } from "./extract";
import type {
  AdapterDependencies,
  DshSessionsIndex,
  EphemeralScanContext,
  EphemeralScanResult,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { errorMessage } from "./util";

/**
 * DSH keeps native sessions under `<home>/.dsh`. Transcripts live in
 * `sessions/<project-slug>/<sessionDir>/session.vN.jsonl[.zstd|.zst]` (any
 * generation; plaintext when compression is "none") and per-session
 * projections in `storages/session_projcache/sessions/` (including
 * `<id>.json.bak.<stamp>` recovery copies). Project slugs are opaque
 * directory names on disk — never derived from a record's cwd.
 *
 * CL-F5: rc.3's optional SQLite session backend
 * (`sessions/.segments/sessions.sqlite`) is detected but NOT yet adapted:
 * while it exists, deleteNative refuses (fail-closed) and the ephemeral scan
 * is withheld with an explicit warning instead of guessing.
 *
 * Architecture convergence (task G, option A): the plugin no longer reads,
 * writes or locks DSH's private `storages/workspace.json`. Native soft-archive
 * state belongs to DSH itself; this adapter only deletes confirmed session
 * directories/projections and scans read-only for header-only orphan shells.
 */

/**
 * CL-F9: transcript names span generations and compression settings —
 * `session.vN.jsonl` (compression: "none") and `session.vN.jsonl.zstd|.zst`
 * (default zstd). Matching the whole family keeps future vN generations and
 * plaintext shells in scan scope instead of hardcoding one generation.
 */
const TRANSCRIPT_NAME_PATTERN = /^session\.v\d+\.jsonl(?:\.zstd|\.zst)?$/;
/** Header-only shells compress to well under this; real transcripts never do. */
const EPHEMERAL_SIZE_LIMIT_BYTES = 500;

/** CL-F5: rc.3's optional SQLite session backend lives under the sessions root. */
const DSH_SQLITE_BACKEND_REL = path.join(".segments", "sessions.sqlite");

/**
 * CL-F5: mirror upstream home-paths `expandHomePath` for DSH_HOME values:
 * a bare `~` or a `~/`/`~\` prefix expands to the user home. Anything else
 * is returned unchanged (already trimmed by the caller).
 */
function expandHomePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}

const UUID_CORE =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
// Real-world DSH session ids: plain UUIDs, prefixed UUIDs (session-,
// capability-probe-{backend,design,frontend}-, component-probe-...-), and
// orchestrator-/worker- plus 32 hex chars.
const DSH_SESSION_ID_SHAPE = new RegExp(
  `^(?:[a-z][a-z0-9-]*-)?${UUID_CORE}$|^(?:orchestrator|worker)-[0-9a-fA-F]{32}$`,
);

/**
 * node:zlib gained zstd in Node 23.8. The repo types against @types/node@^24
 * (which declares zstd), but the plugin may still run on older Node runtimes;
 * bind through a feature-detected cast so those degrade gracefully instead of
 * failing the module load with a missing named export.
 */
const zstdDecompressSync = (
  zlib as unknown as { zstdDecompressSync?: (data: NodeJS.ArrayBufferView) => Buffer }
).zstdDecompressSync;

/**
 * Single authoritative DSH native-session-id normalization: an on-disk
 * directory may carry an optional `session-` prefix over the bare UUID that
 * live Paseo records hold (and vice versa). Every protective sharing
 * comparison MUST go through this canonical form (via the registry's
 * `sameNativeSessionId`), never through raw string equality.
 */
export function normalizeDshSessionId(id: string): string {
  return id.replace(/^session-/, "");
}

export interface DshRootOptions {
  /** Test sandbox home; root becomes `<home>/.dsh` when env has no DSH_HOME. */
  home?: string;
  /**
   * Environment to search for DSH_HOME. When provided it is authoritative:
   * an explicit env (even empty) never falls back to the host process.env.
   */
  env?: NodeJS.ProcessEnv;
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
}

/**
 * Resolve the effective DSH root with the same rules as dsh-orchestrator's
 * `resolveDshHome`: a non-empty trimmed `DSH_HOME` wins (any casing on
 * Windows, where env keys are case-insensitive; exact key on POSIX).
 * Strict priority (test-sandbox escape red line):
 *   1. injected env with a non-empty DSH_HOME → that value;
 *   2. injected home → `<home>/.dsh` (NEVER the host's DSH_HOME — an
 *      explicit test sandbox must not escape to the real store);
 *   3. neither injected → process.env DSH_HOME, else `~/.dsh`.
 */
export function resolveDshRoot(options: DshRootOptions = {}): string {
  const { home, env, platform = process.platform } = options;
  const findDshHome = (source: NodeJS.ProcessEnv): string | undefined => {
    if (platform === "win32") {
      for (const [key, candidate] of Object.entries(source)) {
        if (key.toLowerCase() === "dsh_home" && typeof candidate === "string" && candidate.trim()) {
          return expandHomePath(candidate.trim());
        }
      }
      return undefined;
    }
    const value = source.DSH_HOME;
    return typeof value === "string" && value.trim() ? expandHomePath(value.trim()) : undefined;
  };
  if (env !== undefined) {
    const fromEnv = findDshHome(env);
    if (fromEnv) return fromEnv;
  }
  if (home !== undefined) return path.join(home, ".dsh");
  if (env === undefined) {
    const fromProcess = findDshHome(process.env);
    if (fromProcess) return fromProcess;
  }
  return path.join(homedir(), ".dsh");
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
 * CL-F5: probe the optional SQLite session backend. Returns the backend path
 * when it exists (any shape — fail-closed), null when provably absent
 * (ENOENT/ENOTDIR); any other probe error propagates so callers refuse to
 * guess. The rc.3 SQLite schema is not yet adapted: while the backend file
 * exists, native deletion is refused and the ephemeral scan is withheld
 * instead of silently reporting "missing" or deleting JSONL data whose
 * session row may still live in SQLite.
 */
async function dshSqliteBackendPath(sessionsRoot: string): Promise<string | null> {
  const dbPath = path.join(sessionsRoot, DSH_SQLITE_BACKEND_REL);
  try {
    await stat(dbPath);
    return dbPath;
  } catch (error) {
    if (isFileMissing(error)) return null;
    throw error;
  }
}

/**
 * Accept only the two on-disk DSH session id shapes: an optional `session-`
 * prefix over a standard UUID core, or `orchestrator-` plus 32 hex chars.
 * assertSafeId already rejects separators, dots and option-like prefixes; the
 * shape check additionally refuses unknown prefixes before any path is built.
 */
export function assertSafeDshSessionId(id: unknown): string {
  const safe = assertSafeId(id, "DSH session");
  if (!DSH_SESSION_ID_SHAPE.test(safe)) {
    throw new Error(`Refusing unsafe DSH session ID shape: ${JSON.stringify(safe).slice(0, 80)}`);
  }
  return safe;
}

/**
 * Remove session directories whose name exactly equals a candidate, scanning
 * the two on-disk levels (opaque project slug, then session dir). Slugs are
 * enumerated, never computed from cwd. CL-F10: symlinked slug/session entries
 * are followed only after realpath proves the target is a directory inside
 * the REAL sessions root; an unresolvable or outside-root link throws
 * (fail-closed) instead of silently reporting "missing". A verified session
 * symlink deletes the real in-root directory and then the link itself, with
 * post-delete disk verification.
 */
async function removeSessionDirectories(
  sessionsRoot: string,
  candidates: readonly string[],
  index?: DshSessionsIndex,
): Promise<boolean> {
  let slugs: Dirent[];
  if (index) {
    slugs = [...(await index.listSlugs(sessionsRoot))];
  } else {
    try {
      slugs = await readdir(sessionsRoot, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) return false;
      throw error;
    }
  }
  const resolvedRoot = path.resolve(sessionsRoot);
  let realRoot: string | null = null;
  const requireRealRoot = async (): Promise<string> => (realRoot ??= await realpath(sessionsRoot));
  let removed = false;
  for (const slug of slugs) {
    let slugDir: string;
    if (slug.isDirectory()) {
      slugDir = path.join(sessionsRoot, slug.name);
    } else if (slug.isSymbolicLink()) {
      const link = path.join(sessionsRoot, slug.name);
      let real: string;
      try {
        real = await realpath(link);
      } catch (error) {
        throw new Error(
          `DSH sessions slug "${slug.name}" is a symlink that could not be resolved (${errorMessage(error, "unknown error")}); refusing to report missing (fail-closed)`,
        );
      }
      const root = await requireRealRoot();
      let isDir = false;
      try {
        isDir = (await stat(real)).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir || !root || !real.startsWith(root + path.sep)) {
        throw new Error(
          `DSH sessions slug "${slug.name}" is a symlink whose target is not a directory inside the sessions root; refusing to report missing (fail-closed)`,
        );
      }
      slugDir = link;
    } else {
      continue;
    }
    let entries: Dirent[];
    if (index) {
      entries = [...(await index.listSessionEntries(slugDir))];
    } else {
      try {
        entries = await readdir(slugDir, { withFileTypes: true });
      } catch (error) {
        if (isFileMissing(error)) continue;
        throw error;
      }
    }
    for (const entry of entries) {
      if (!candidates.includes(entry.name)) continue;
      if (entry.isDirectory()) {
        const victim = path.resolve(slugDir, entry.name);
        // Defense in depth: refuse anything that resolved outside the root.
        if (!victim.startsWith(resolvedRoot + path.sep)) continue;
        await rm(victim, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        removed = true;
      } else if (entry.isSymbolicLink()) {
        const link = path.join(slugDir, entry.name);
        let real: string;
        try {
          real = await realpath(link);
        } catch (error) {
          throw new Error(
            `DSH session directory "${entry.name}" is a symlink that could not be resolved (${errorMessage(error, "unknown error")}); refusing to report missing (fail-closed)`,
          );
        }
        const root = await requireRealRoot();
        let isDir = false;
        try {
          isDir = (await stat(real)).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir || !real.startsWith(root + path.sep)) {
          throw new Error(
            `DSH session directory "${entry.name}" is a symlink whose target is not a directory inside the sessions root; refusing to report missing (fail-closed)`,
          );
        }
        // Delete the verified in-root real directory, then the link itself;
        // fs.rm never follows symlinks, so both steps are explicit.
        await rm(real, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        await rm(link, { force: true, maxRetries: 3, retryDelay: 50 });
        if ((await pathExists(real)) || (await pathExists(link))) {
          throw new Error(`DSH session ${entry.name} deletion did not take effect on disk`);
        }
        removed = true;
      }
    }
  }
  return removed;
}

/** Delete only projcache files whose name exactly matches a candidate. */
async function removeProjcacheEntries(
  projcacheDir: string,
  candidates: readonly string[],
  index?: DshSessionsIndex,
): Promise<boolean> {
  const names = new Set<string>();
  for (const candidate of candidates) {
    names.add(`${candidate}.json`);
    names.add(`.${candidate}.tmp`);
  }
  let entries: Dirent[];
  if (index) {
    entries = [...(await index.listProjcache(projcacheDir))];
  } else {
    try {
      entries = await readdir(projcacheDir, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) return false;
      throw error;
    }
  }
  let removed = false;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // CL-F9: invalidRecords recovery leaves `<id>.json.bak.<stamp>` copies —
    // strictly prefix-matched regular files for THIS session id only.
    const isBackup = candidates.some((candidate) => {
      const prefix = `${candidate}.json.bak.`;
      return entry.name.startsWith(prefix) && entry.name.length > prefix.length;
    });
    if (!names.has(entry.name) && !isBackup) continue;
    await rm(path.join(projcacheDir, entry.name), { force: true, maxRetries: 3, retryDelay: 50 });
    removed = true;
  }
  return removed;
}

/**
 * Fix-ASC-Speedup §4: per-batch read-only directory listing cache (mirrors
 * `createClaudeProjectsIndex`). Deleting many DSH sessions formerly re-read the
 * whole sessions slug level and projcache directory once PER item; the caller
 * creates ONE index per batch so each directory is listed once. The listings
 * are a snapshot — every candidate is still re-verified with a real
 * realpath/stat before deletion, so the CL-F10 symlink/root checks are unchanged.
 * A failed walk is not cached (the next lookup retries it).
 */
export function createDshSessionsIndex(): DshSessionsIndex {
  const cache = new Map<string, Promise<readonly Dirent[]>>();
  const cached = (key: string, build: () => Promise<readonly Dirent[]>): Promise<readonly Dirent[]> => {
    let pending = cache.get(key);
    if (!pending) {
      pending = build().catch((error: unknown) => {
        cache.delete(key);
        throw error;
      });
      cache.set(key, pending);
    }
    return pending;
  };
  const listDir = async (dir: string): Promise<readonly Dirent[]> => {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) return [];
      throw error;
    }
  };
  return {
    listSlugs: (sessionsRoot) => cached(`slugs:${sessionsRoot}`, () => listDir(sessionsRoot)),
    listSessionEntries: (slugDir) => cached(`entries:${slugDir}`, () => listDir(slugDir)),
    listProjcache: (projcacheDir) => cached(`projcache:${projcacheDir}`, () => listDir(projcacheDir)),
  };
}

/** DSH deletes transcripts and projcache only; workspace.json is never touched. */
export const dshAdapter: ProviderLifecycleAdapter = {
  id: "dsh",
  matches: (provider) => provider === "dsh" || provider === "dsh-managed",
  capabilities: { hardDelete: true, detectEphemeral: true },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return extractNativeSessionId(record);
  },
  normalizeNativeSessionId: normalizeDshSessionId,
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    try {
      const id = assertSafeDshSessionId(target.nativeSessionId);
      const root = resolveDshRoot({
        home: dependencies.home,
        env: dependencies.env,
        platform: dependencies.platform,
      });
      const sessionsRoot = path.join(root, "sessions");
      // CL-F5: while the optional SQLite session backend exists, JSONL +
      // projcache cleanup cannot prove the native session is gone. Refuse
      // loudly (fail-closed) instead of reporting deleted/missing.
      const sqliteBackend = await dshSqliteBackendPath(sessionsRoot);
      if (sqliteBackend) {
        throw new Error(
          // ASC-A2 (dispatch 140-B, all-paths since 144-M): this refusal text reaches
          // the cleanup result error / UI; redact every absolute path at the construction point.
          redactAbsolutePaths(
            `DSH SQLite session backend detected at ${sqliteBackend}; refusing native deletion until the backend is adapted (fail-closed: directory/projcache cleanup alone cannot prove the session row is gone)`,
          ),
        );
      }
      // Both on-disk spellings stay in scope (unchanged safe candidate set).
      const candidates = [...new Set([id, normalizeDshSessionId(id)])];
      const index = dependencies.dshSessions;
      let removed = await removeSessionDirectories(sessionsRoot, candidates, index);
      removed =
        (await removeProjcacheEntries(
          path.join(root, "storages", "session_projcache", "sessions"),
          candidates,
          index,
        )) || removed;
      return removed ? "deleted" : "missing";
    } catch (error) {
      // 228-B / ASC-1 sweep: DSH never delegates deletion to a provider CLI here;
      // every step is a local filesystem operation. A thrown error is a FAILURE
      // that keeps the Paseo record and stays retryable — never re-type it from
      // free error text as "missing" (which would strand surviving residue).
      throw error;
    }
  },
  async scanEphemeralOrphans(context: EphemeralScanContext): Promise<EphemeralScanResult> {
    const sessionsRoot = path.join(
      resolveDshRoot({ home: context.home, env: context.env, platform: context.platform }),
      "sessions",
    );
    let slugs: Dirent[];
    try {
      slugs = await readdir(sessionsRoot, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) return { items: [], warnings: [] };
      throw error;
    }
    const warnings: string[] = [];
    // CL-F5: the optional SQLite session backend is not adapted yet. Withhold
    // the JSONL-shell scan (its ownership/shell semantics cannot be verified
    // against the SQLite side) and surface an explicit warning; deleteNative
    // refuses while the backend exists, so nothing is silently lost.
    const sqliteBackend = await dshSqliteBackendPath(sessionsRoot);
    if (sqliteBackend) {
      return {
        items: [],
        warnings: [
          // ASC-A2 (dispatch 140-B, all-paths since 144-M): the warning is rendered
          // in the audit panel; redact every absolute path before it leaves the adapter.
          redactAbsolutePaths(
            `dsh: SQLite session backend detected at ${sqliteBackend}; the JSONL ephemeral-shell scan is withheld and native deletion is refused until the backend is adapted (fail-closed)`,
          ),
        ],
      };
    }
    const realRoot = await realpath(sessionsRoot);
    // Symmetric exclusion: the ownership index is already canonical for the
    // DSH family, so a `session-<uuid>` disk directory owned by a bare-`<uuid>`
    // live handle (and the reverse) is never reported as an orphan.
    const normalizedActiveIds = context.activeNativeSessionIds.forFamily("dsh");
    const items: EphemeralScanResult["items"] = [];
    for (const slug of slugs) {
      // CL-F10: follow a symlinked slug only into a verified in-root directory.
      let slugDir: string;
      if (slug.isDirectory()) {
        slugDir = path.join(sessionsRoot, slug.name);
      } else if (slug.isSymbolicLink()) {
        const link = path.join(sessionsRoot, slug.name);
        try {
          const real = await realpath(link);
          if (!(await stat(real)).isDirectory() || !real.startsWith(realRoot + path.sep)) {
            warnings.push(
              `dsh ephemeral scan: sessions slug "${slug.name}" is a symlink whose target is not a directory inside the sessions root; its sessions were not scanned`,
            );
            continue;
          }
          slugDir = link;
        } catch (error) {
          warnings.push(
            redactAbsolutePaths(
              `dsh ephemeral scan: sessions slug "${slug.name}" is a symlink that could not be resolved (${errorMessage(error, "unknown error")}); its sessions were not scanned`,
            ),
          );
          continue;
        }
      } else {
        continue;
      }
      let entries: Dirent[];
      try {
        entries = await readdir(slugDir, { withFileTypes: true });
      } catch (error) {
        if (isFileMissing(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        const dirName = entry.name;
        // Only well-formed DSH session directories can be orphan shells.
        if (!DSH_SESSION_ID_SHAPE.test(dirName)) continue;
        let sessionDir: string;
        if (entry.isDirectory()) {
          sessionDir = path.join(slugDir, dirName);
        } else if (entry.isSymbolicLink()) {
          const link = path.join(slugDir, dirName);
          try {
            const real = await realpath(link);
            if (!(await stat(real)).isDirectory() || !real.startsWith(realRoot + path.sep)) {
              warnings.push(
                `dsh ephemeral scan: session directory "${dirName}" is a symlink whose target is not a directory inside the sessions root; it was not scanned`,
              );
              continue;
            }
            sessionDir = link;
          } catch (error) {
            warnings.push(
              redactAbsolutePaths(
                `dsh ephemeral scan: session directory "${dirName}" is a symlink that could not be resolved (${errorMessage(error, "unknown error")}); it was not scanned`,
              ),
            );
            continue;
          }
        } else {
          continue;
        }
        if (normalizedActiveIds.has(normalizeDshSessionId(dirName))) {
          continue;
        }
        // CL-F9: enumerate every session.vN.jsonl[.zstd|.zst] transcript in
        // the directory (plaintext `compression: none` shells and future vN
        // generations included). A directory is a header-only shell only when
        // ALL its transcripts are single-line session headers under the size
        // limit — a real session keeps content-bearing older generations.
        let transcriptEntries: Dirent[];
        try {
          transcriptEntries = await readdir(sessionDir, { withFileTypes: true });
        } catch (error) {
          if (isFileMissing(error)) continue;
          throw error;
        }
        const transcripts = transcriptEntries.filter(
          (candidate) => candidate.isFile() && TRANSCRIPT_NAME_PATTERN.test(candidate.name),
        );
        if (transcripts.length === 0) continue;
        let shell = true;
        let degraded = false;
        let maxSize = 0;
        for (const transcript of transcripts) {
          const transcriptPath = path.join(sessionDir, transcript.name);
          let size: number;
          try {
            const info = await stat(transcriptPath);
            if (!info.isFile()) {
              shell = false;
              break;
            }
            size = info.size;
          } catch {
            shell = false;
            break;
          }
          if (size >= EPHEMERAL_SIZE_LIMIT_BYTES) {
            shell = false;
            break;
          }
          if (size > maxSize) maxSize = size;
          const compressed = /\.zstd?$/.test(transcript.name);
          let text: string;
          try {
            const raw = await readFile(transcriptPath);
            if (compressed) {
              if (typeof zstdDecompressSync !== "function") {
                // Explicit degradation: compressed shells cannot be inspected
                // on this runtime; plaintext shells stay scannable.
                degraded = true;
                shell = false;
                break;
              }
              text = zstdDecompressSync(raw).toString("utf8");
            } else {
              text = raw.toString("utf8");
            }
          } catch {
            shell = false;
            break;
          }
          const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
          // A header-only shell holds exactly one JSON line.
          if (lines.length !== 1) {
            shell = false;
            break;
          }
          let header: unknown;
          try {
            header = JSON.parse(lines[0]);
          } catch {
            shell = false;
            break;
          }
          if (!(header && typeof header === "object" && (header as { type?: unknown }).type === "session")) {
            shell = false;
            break;
          }
        }
        if (degraded) {
          warnings.push(
            "dsh ephemeral scan: this Node runtime has no zlib.zstdDecompressSync (requires Node >= 23.8); compressed header-only shells cannot be inspected",
          );
          continue;
        }
        if (!shell) continue;
        items.push({
          provider: "dsh",
          nativeSessionId: dirName,
          reason: "header_only_session",
          detail:
            transcripts.length === 1
              ? `${maxSize} bytes ${/\.zstd?$/.test(transcripts[0]!.name) ? "compressed" : "plaintext"}`
              : `${transcripts.length} transcripts, max ${maxSize} bytes`,
        });
      }
    }
    return { items, warnings: [...new Set(warnings)] };
  },
};
