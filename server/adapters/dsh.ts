import type { Dirent, Stats } from "node:fs";
import { lstat, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { redactAbsolutePaths } from "../../shared/sanitize";
import { extractNativeSessionId } from "./extract";
import {
  cleanUnknown,
  invalidIdInspection,
  invalidIdRefusal,
  isTransientIoError,
  unknownFromError,
} from "./lifecycle";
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
 * while it exists, purge refuses (fail-closed) and the ephemeral scan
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




/** DSH deletes transcripts and projcache only; workspace.json is never touched. */
export const dshAdapter: LifecycleAdapter = {
  id: "dsh",
  matches: (provider) => provider === "dsh" || provider === "dsh-managed",
  capabilities: { hardDelete: true, detectEphemeral: true },
  hardDelete: true,
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return extractNativeSessionId(record);
  },
  normalizeNativeSessionId: normalizeDshSessionId,
  async inspect(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<NativeInspection> {
    return inspectDshSession(target.nativeSessionId, dependencies);
  },
  async purge(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<PurgeReport> {
    return purgeDshSession(target.nativeSessionId, dependencies);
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
    // against the SQLite side) and surface an explicit warning; purge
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

// ── 229-5 lifecycle inspect/purge (dispatch 232-A, keeps 228-B throw rules) ──

interface DshSessionDirectoryResidue {
  path: string;
  location: string;
  kind: "dir" | "symlink";
  /** Real in-root directory target for a verified session symlink. */
  real?: string;
}

interface DshProjcacheFileResidue {
  path: string;
  location: string;
}

interface DshPlan {
  sessionDirs: DshSessionDirectoryResidue[];
  projcacheFiles: DshProjcacheFileResidue[];
  blockers: ResidueView[];
}

type DshProbeResult =
  | { ok: true; plan: DshPlan }
  | { ok: false; inspection: Extract<NativeInspection, { verdict: "unknown" }> };

function dshCacheMatches(name: string, candidates: readonly string[]): boolean {
  for (const candidate of candidates) {
    if (name === `${candidate}.json` || name === `.${candidate}.tmp`) return true;
    const backupPrefix = `${candidate}.json.bak.`;
    if (name.startsWith(backupPrefix) && name.length > backupPrefix.length) return true;
  }
  return false;
}

/**
 * Read-only enumeration of ALL DSH session residue for one id:
 *   - every project slug under `sessions/`, both on-disk id spellings;
 *   - `storages/session_projcache/sessions/` exact `<id>.json`, `.<id>.tmp`
 *     and `<id>.json.bak.<stamp>` regular files;
 *   - symlinked slug/session entries only when realpath proves an in-root
 *     directory; unresolvable/escaping links, non-ordinary matching entries
 *     and an existing SQLite backend are terminal unknown.
 * `workspace.json` is never read, written or deleted.
 */
async function probeDsh(sessionIdInput: unknown, dependencies: AdapterDependencies): Promise<DshProbeResult> {
  let id: string;
  try {
    id = assertSafeDshSessionId(sessionIdInput);
  } catch {
    return { ok: false, inspection: invalidIdInspection("DSH", "dsh.invalid_id", "sessionId") };
  }
  const root = resolveDshRoot({
    home: dependencies.home,
    env: dependencies.env,
    platform: dependencies.platform,
  });
  const rootLoc: ResidueView = { category: "dsh.root", location: "DSH data root (~/.dsh)" };
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (isFileMissing(error)) {
      return {
        ok: false,
        inspection: cleanUnknown("DSH 数据根目录不存在（目录缺失或路径不对），无法核实清净", [rootLoc]),
      };
    }
    return { ok: false, inspection: unknownFromError("DSH 数据根目录不可读", error, [rootLoc]) };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { ok: false, inspection: cleanUnknown("DSH 数据根路径不是常规目录，无法核实清净", [rootLoc]) };
  }

  const sessionsRoot = path.join(root, "sessions");
  const projcacheDir = path.join(root, "storages", "session_projcache", "sessions");
  const sessionsLoc: ResidueView = { category: "dsh.sessions_root", location: "sessions/" };
  const projcacheLoc: ResidueView = { category: "dsh.projcache_root", location: "storages/session_projcache/sessions/" };

  // CL-F5: the optional SQLite session backend is NOT adapted. Its presence is
  // terminal unknown and purge must refuse without deleting JSONL/projcache.
  let sqliteBackend: string | null;
  try {
    sqliteBackend = await dshSqliteBackendPath(sessionsRoot);
  } catch (error) {
    return { ok: false, inspection: unknownFromError("DSH SQLite backend 探针失败", error, [sessionsLoc]) };
  }
  if (sqliteBackend) {
    return {
      ok: false,
      inspection: cleanUnknown(
        redactAbsolutePaths(
          `DSH SQLite session backend detected at ${sqliteBackend}; refusing to judge/clean until the backend is adapted (fail-closed: JSONL/projcache probes cannot prove the SQLite session row is gone)`,
        ),
        [{ category: "dsh.sqlite_backend", location: "sessions/.segments/sessions.sqlite" }],
      ),
    };
  }

  const candidates = [...new Set([id, normalizeDshSessionId(id)])];
  const sessionDirs: DshSessionDirectoryResidue[] = [];
  const projcacheFiles: DshProjcacheFileResidue[] = [];
  const blockers: ResidueView[] = [];

  let sessionsInfo: Stats | null = null;
  try {
    sessionsInfo = await lstat(sessionsRoot);
  } catch (error) {
    if (!isFileMissing(error)) {
      return { ok: false, inspection: unknownFromError("DSH sessions 根状态读取失败", error, [sessionsLoc]) };
    }
  }
  if (sessionsInfo) {
    if (sessionsInfo.isSymbolicLink() || !sessionsInfo.isDirectory()) {
      return { ok: false, inspection: cleanUnknown("DSH sessions 根不是常规目录，无法核实清净", [sessionsLoc]) };
    }
    let realSessionsRoot: string;
    let slugs: Dirent[];
    try {
      realSessionsRoot = await realpath(sessionsRoot);
      slugs = await readdir(sessionsRoot, { withFileTypes: true });
    } catch (error) {
      return { ok: false, inspection: unknownFromError("DSH sessions 根读取失败", error, [sessionsLoc]) };
    }
    for (const slug of slugs) {
      let slugDir: string;
      if (slug.isDirectory()) {
        slugDir = path.join(sessionsRoot, slug.name);
      } else if (slug.isSymbolicLink()) {
        const link = path.join(sessionsRoot, slug.name);
        try {
          const real = await realpath(link);
          const dir = await stat(real);
          if (!dir.isDirectory() || !real.startsWith(realSessionsRoot + path.sep)) {
            return {
              ok: false,
              inspection: cleanUnknown(
                "DSH sessions slug 是指向 sessions 根之外的符号链接或非目录目标，无法核实清净",
                [{ category: "dsh.slug_symlink", location: `sessions/${slug.name}/` }],
              ),
            };
          }
        } catch (error) {
          if (isTransientIoError(error)) {
            return {
              ok: false,
              inspection: unknownFromError("DSH sessions slug 符号链接暂不可读", error, [
                { category: "dsh.slug_symlink", location: `sessions/${slug.name}/` },
              ]),
            };
          }
          return {
            ok: false,
            inspection: cleanUnknown(
              `DSH sessions slug "${slug.name}" 的符号链接无法解析，拒绝判定清净（fail-closed）`,
              [{ category: "dsh.slug_symlink", location: `sessions/${slug.name}/` }],
            ),
          };
        }
        slugDir = link;
      } else {
        continue;
      }
      let entries: Dirent[];
      try {
        entries = await readdir(slugDir, { withFileTypes: true });
      } catch (error) {
        if (isFileMissing(error)) continue;
        return { ok: false, inspection: unknownFromError("DSH sessions slug 读取失败", error, [sessionsLoc]) };
      }
      for (const entry of entries) {
        if (!candidates.includes(entry.name)) continue;
        const lexical = path.join(slugDir, entry.name);
        const location = `sessions/${slug.name}/${entry.name}/`;
        if (entry.isDirectory()) {
          let real: string;
          try {
            real = await realpath(lexical);
          } catch (error) {
            return {
              ok: false,
              inspection: unknownFromError("DSH 会话目录无法解析", error, [
                { category: "dsh.session_dir", location },
              ]),
            };
          }
          if (!real.startsWith(realSessionsRoot + path.sep)) {
            return {
              ok: false,
              inspection: cleanUnknown("DSH 会话目录解析到 sessions 根之外，无法核实清净", [
                { category: "dsh.session_dir", location },
              ]),
            };
          }
          sessionDirs.push({ path: lexical, location, kind: "dir" });
          blockers.push({ category: "dsh.session_dir", location });
        } else if (entry.isSymbolicLink()) {
          let real: string;
          try {
            real = await realpath(lexical);
            const target = await stat(real);
            if (!target.isDirectory() || !real.startsWith(realSessionsRoot + path.sep)) {
              return {
                ok: false,
                inspection: cleanUnknown(
                  "DSH 会话目录符号链接指向 sessions 根之外或非目录，无法核实清净",
                  [{ category: "dsh.session_symlink", location }],
                ),
              };
            }
          } catch (error) {
            if (isTransientIoError(error)) {
              return {
                ok: false,
                inspection: unknownFromError("DSH 会话目录符号链接暂不可读", error, [
                  { category: "dsh.session_symlink", location },
                ]),
              };
            }
            return {
              ok: false,
              inspection: cleanUnknown(
                `DSH 会话目录 "${entry.name}" 的符号链接无法解析，拒绝判定清净（fail-closed）`,
                [{ category: "dsh.session_symlink", location }],
              ),
            };
          }
          sessionDirs.push({ path: lexical, location, kind: "symlink", real });
          blockers.push({ category: "dsh.session_symlink", location: `${location}（与真实目录一并清理）` });
        } else {
          // Regular file / FIFO / other placeholder under a session-shaped name:
          // never delete an unknown file type, never call it clean either.
          return {
            ok: false,
            inspection: cleanUnknown(
              "DSH 会话位置存在非常规条目（既非目录亦非可核实的符号链接），无法安全核实/清理",
              [{ category: "dsh.session_entry", location: `${location}（非常规条目）` }],
            ),
          };
        }
      }
    }
  }

  let projcacheInfo: Stats | null = null;
  try {
    projcacheInfo = await lstat(projcacheDir);
  } catch (error) {
    if (!isFileMissing(error)) {
      return { ok: false, inspection: unknownFromError("DSH projcache 目录状态读取失败", error, [projcacheLoc]) };
    }
  }
  if (projcacheInfo) {
    if (projcacheInfo.isSymbolicLink() || !projcacheInfo.isDirectory()) {
      return { ok: false, inspection: cleanUnknown("DSH projcache 路径不是常规目录，无法核实清净", [projcacheLoc]) };
    }
    let cacheEntries: Dirent[];
    try {
      cacheEntries = await readdir(projcacheDir, { withFileTypes: true });
    } catch (error) {
      return { ok: false, inspection: unknownFromError("DSH projcache 目录读取失败", error, [projcacheLoc]) };
    }
    for (const entry of cacheEntries) {
      if (!dshCacheMatches(entry.name, candidates)) continue;
      const location = `storages/session_projcache/sessions/${entry.name}`;
      if (!entry.isFile()) {
        return {
          ok: false,
          inspection: cleanUnknown(
            "DSH projcache 存在与本会话同名的非常规条目（符号链接/目录/占位），无法安全清理",
            [{ category: "dsh.projcache_entry", location: `${location}（非常规条目）` }],
          ),
        };
      }
      projcacheFiles.push({ path: path.join(projcacheDir, entry.name), location });
      blockers.push({ category: "dsh.projcache", location });
    }
  }

  return { ok: true, plan: { sessionDirs, projcacheFiles, blockers } };
}

async function inspectDshSession(
  sessionIdInput: unknown,
  dependencies: AdapterDependencies,
): Promise<NativeInspection> {
  try {
    const probe = await probeDsh(sessionIdInput, dependencies);
    if (!probe.ok) return probe.inspection;
    return probe.plan.blockers.length > 0
      ? { verdict: "present", residues: probe.plan.blockers }
      : { verdict: "clean" };
  } catch (error) {
    return unknownFromError("DSH 只读核实异常", error, [
      { category: "dsh.inspect_error", location: "dsh storage" },
    ]);
  }
}

/**
 * DSH deletion only: removes the enumerated session directories (verified
 * in-root symlinks: real directory first, then the link) and exact projcache
 * files, verifying each deletion on disk. Any thrown filesystem error stays a
 * failure (228-B) and the engine always re-runs `inspect` afterwards.
 */
async function purgeDshSession(
  sessionIdInput: unknown,
  dependencies: AdapterDependencies,
): Promise<PurgeReport> {
  let id: string;
  try {
    id = assertSafeDshSessionId(sessionIdInput);
  } catch {
    return invalidIdRefusal("DSH");
  }
  const probe = await probeDsh(id, dependencies);
  if (!probe.ok) {
    if (probe.inspection.verdict === "unknown" && !probe.inspection.terminal) {
      throw new Error(probe.inspection.reason);
    }
    return { refused: { reason: probe.inspection.reason } };
  }
  const plan = probe.plan;
  if (plan.blockers.length === 0) return {};
  for (const dir of plan.sessionDirs) {
    if (dir.kind === "dir") {
      await rm(dir.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      if (await pathExists(dir.path)) {
        throw new Error(`DSH session ${dir.location} deletion did not take effect on disk`);
      }
    } else {
      const real = dir.real!;
      await rm(real, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      await rm(dir.path, { force: true, maxRetries: 3, retryDelay: 50 });
      if ((await pathExists(real)) || (await pathExists(dir.path))) {
        throw new Error(`DSH session ${dir.location} deletion did not take effect on disk`);
      }
    }
  }
  for (const file of plan.projcacheFiles) {
    await rm(file.path, { force: true, maxRetries: 3, retryDelay: 50 });
    if (await pathExists(file.path)) {
      throw new Error(`DSH projcache ${file.location} deletion did not take effect on disk`);
    }
  }
  return {};
}
