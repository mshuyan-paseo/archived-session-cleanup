import type { Dirent } from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { extractNativeSessionId } from "./extract";
import type {
  AdapterDependencies,
  EphemeralScanContext,
  EphemeralScanResult,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { isMissingSessionError } from "./util";

/**
 * DSH keeps native sessions under `<home>/.dsh`. Transcripts live in
 * `sessions/<project-slug>/<sessionDir>/session.v4.jsonl.zstd` and per-session
 * projections in `storages/session_projcache/sessions/`. Project slugs are
 * opaque directory names on disk — never derived from a record's cwd.
 *
 * Architecture convergence (task G, option A): the plugin no longer reads,
 * writes or locks DSH's private `storages/workspace.json`. Native soft-archive
 * state belongs to DSH itself; this adapter only deletes confirmed session
 * directories/projections and scans read-only for header-only orphan shells.
 */

const SESSION_TRANSCRIPT_NAME = "session.v4.jsonl.zstd";
/** Header-only shells compress to well under this; real transcripts never do. */
const EPHEMERAL_SIZE_LIMIT_BYTES = 500;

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
          return candidate.trim();
        }
      }
      return undefined;
    }
    const value = source.DSH_HOME;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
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
 * enumerated, never computed from cwd. Symlinked entries are skipped because
 * readdir Dirents do not follow links, and every resolved victim must stay
 * inside the sessions root.
 */
async function removeSessionDirectories(
  sessionsRoot: string,
  candidates: readonly string[],
): Promise<boolean> {
  let slugs: Dirent[];
  try {
    slugs = await readdir(sessionsRoot, { withFileTypes: true });
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
  const resolvedRoot = path.resolve(sessionsRoot);
  let removed = false;
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    const slugDir = path.join(sessionsRoot, slug.name);
    let entries: Dirent[];
    try {
      entries = await readdir(slugDir, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !candidates.includes(entry.name)) continue;
      const victim = path.resolve(slugDir, entry.name);
      // Defense in depth: refuse anything that resolved outside the root.
      if (!victim.startsWith(resolvedRoot + path.sep)) continue;
      await rm(victim, { recursive: true, force: true });
      removed = true;
    }
  }
  return removed;
}

/** Delete only projcache files whose name exactly matches a candidate. */
async function removeProjcacheEntries(
  projcacheDir: string,
  candidates: readonly string[],
): Promise<boolean> {
  const names = new Set<string>();
  for (const candidate of candidates) {
    names.add(`${candidate}.json`);
    names.add(`.${candidate}.tmp`);
  }
  let entries: Dirent[];
  try {
    entries = await readdir(projcacheDir, { withFileTypes: true });
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
  let removed = false;
  for (const entry of entries) {
    if (!entry.isFile() || !names.has(entry.name)) continue;
    await rm(path.join(projcacheDir, entry.name), { force: true });
    removed = true;
  }
  return removed;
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
      // Both on-disk spellings stay in scope (unchanged safe candidate set).
      const candidates = [...new Set([id, normalizeDshSessionId(id)])];
      let removed = await removeSessionDirectories(path.join(root, "sessions"), candidates);
      removed =
        (await removeProjcacheEntries(
          path.join(root, "storages", "session_projcache", "sessions"),
          candidates,
        )) || removed;
      return removed ? "deleted" : "missing";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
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
    // The sessions store exists but this runtime cannot decompress zstd:
    // surface the degraded scan instead of silently reporting "no orphans".
    if (typeof zstdDecompressSync !== "function") {
      return {
        items: [],
        warnings: [
          "dsh ephemeral scan skipped: this Node runtime has no zlib.zstdDecompressSync (requires Node >= 23.8); header-only shells cannot be inspected",
        ],
      };
    }
    // Symmetric exclusion: the ownership index is already canonical for the
    // DSH family, so a `session-<uuid>` disk directory owned by a bare-`<uuid>`
    // live handle (and the reverse) is never reported as an orphan.
    const normalizedActiveIds = context.activeNativeSessionIds.forFamily("dsh");
    const items: EphemeralScanResult["items"] = [];
    for (const slug of slugs) {
      if (!slug.isDirectory()) continue;
      const slugDir = path.join(sessionsRoot, slug.name);
      let entries: Dirent[];
      try {
        entries = await readdir(slugDir, { withFileTypes: true });
      } catch (error) {
        if (isFileMissing(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirName = entry.name;
        // Only well-formed DSH session directories can be orphan shells.
        if (!DSH_SESSION_ID_SHAPE.test(dirName)) continue;
        if (normalizedActiveIds.has(normalizeDshSessionId(dirName))) {
          continue;
        }
        const transcriptPath = path.join(slugDir, dirName, SESSION_TRANSCRIPT_NAME);
        let size: number;
        try {
          const info = await stat(transcriptPath);
          if (!info.isFile()) continue;
          size = info.size;
        } catch {
          continue;
        }
        if (size >= EPHEMERAL_SIZE_LIMIT_BYTES) continue;
        let header: unknown;
        try {
          const compressed = await readFile(transcriptPath);
          const text = zstdDecompressSync(compressed).toString("utf8");
          const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
          // A header-only shell holds exactly one JSON line.
          if (lines.length !== 1) continue;
          header = JSON.parse(lines[0]);
        } catch {
          continue;
        }
        if (header && typeof header === "object" && (header as { type?: unknown }).type === "session") {
          items.push({
            provider: "dsh",
            nativeSessionId: dirName,
            reason: "header_only_session",
            detail: `${size} bytes compressed`,
          });
        }
      }
    }
    return { items, warnings: [] };
  },
};