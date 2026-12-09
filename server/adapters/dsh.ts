import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { extractNativeSessionId } from "./extract";
import type {
  AdapterDependencies,
  EphemeralOrphanItem,
  EphemeralScanContext,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { isMissingSessionError, sleep } from "./util";

/**
 * DSH keeps native sessions under `<home>/.dsh`. Soft-archive state lives in
 * `storages/workspace.json` (`global.archivedSessionIds`); transcripts live in
 * `sessions/<project-slug>/<sessionDir>/session.v4.jsonl.zstd` and per-session
 * projections in `storages/session_projcache/sessions/`. Project slugs are opaque
 * directory names on disk — never derived from a record's cwd.
 */

const WORKSPACE_LOCK_NAME = "workspace.json.lock";
const WORKSPACE_LOCK_RETRIES = 10;
const WORKSPACE_LOCK_RETRY_DELAY_MS = 50;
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
 * node:zlib gained zstd in Node 23.8 while the repo still types against Node 20.
 * Bind through a feature-detected cast so older runtimes degrade gracefully
 * instead of failing the module load with a missing named export.
 */
const zstdDecompressSync = (
  zlib as unknown as { zstdDecompressSync?: (data: NodeJS.ArrayBufferView) => Buffer }
).zstdDecompressSync;

/** Loose view of storages/workspace.json; every unknown field is preserved. */
interface WorkspaceGlobal {
  archivedSessionIds: string[];
  [key: string]: unknown;
}
interface WorkspaceJson {
  global: WorkspaceGlobal;
  [key: string]: unknown;
}

function dshRoot(home: string | undefined): string {
  return path.join(home ?? homedir(), ".dsh");
}

function storagesDir(home: string | undefined): string {
  return path.join(dshRoot(home), "storages");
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

/** Every archive-array spelling of one session id (raw, prefixed, stripped). */
function sessionIdVariants(id: string): string[] {
  return [...new Set([id, `session-${id}`, id.replace(/^session-/, "")])];
}

async function acquireWorkspaceLock(storagesDirectory: string): Promise<FileHandle> {
  const lockPath = path.join(storagesDirectory, WORKSPACE_LOCK_NAME);
  for (let attempt = 0; ; attempt += 1) {
    try {
      // "wx" fails with EEXIST when another writer holds the lock.
      return await open(lockPath, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt >= WORKSPACE_LOCK_RETRIES) {
        throw new Error(`Timed out acquiring DSH workspace.json lock: ${lockPath}`);
      }
      await sleep(WORKSPACE_LOCK_RETRY_DELAY_MS);
    }
  }
}

/**
 * Serialize workspace.json writers with an exclusive lock file. The lock is
 * always released in finally, even when the guarded action throws.
 */
export async function withWorkspaceJsonLock<T>(
  storagesDirectory: string,
  action: () => Promise<T>,
): Promise<T> {
  await mkdir(storagesDirectory, { recursive: true });
  const handle = await acquireWorkspaceLock(storagesDirectory);
  const lockPath = path.join(storagesDirectory, WORKSPACE_LOCK_NAME);
  try {
    return await action();
  } finally {
    try {
      await handle.close();
    } catch {
      // Best effort: releasing the lock file matters more than the handle.
    }
    try {
      await unlink(lockPath);
    } catch {
      // A concurrent cleanup may already have removed it.
    }
  }
}

async function readWorkspaceJson(workspacePath: string): Promise<WorkspaceJson> {
  let raw: string;
  try {
    raw = await readFile(workspacePath, "utf8");
  } catch (error) {
    if (isFileMissing(error)) return { global: { archivedSessionIds: [] } };
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    // Never overwrite a workspace document we cannot understand.
    throw new Error("DSH workspace.json is not a JSON object");
  }
  const doc = parsed as { global?: unknown; [key: string]: unknown };
  const rawGlobal = doc.global;
  const global: WorkspaceGlobal =
    rawGlobal && typeof rawGlobal === "object" && !Array.isArray(rawGlobal)
      ? (rawGlobal as WorkspaceGlobal)
      : { archivedSessionIds: [] };
  if (!Array.isArray(global.archivedSessionIds)) global.archivedSessionIds = [];
  return { ...doc, global };
}

async function writeWorkspaceJsonAtomic(
  workspacePath: string,
  doc: WorkspaceJson,
): Promise<void> {
  const tmpPath = path.join(path.dirname(workspacePath), `workspace.json.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    await rename(tmpPath, workspacePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/**
 * Shared lock + read-modify-atomic-write for global.archivedSessionIds.
 * `mutate` returns the next array, or null to leave the file untouched
 * (idempotent no-op). All other document fields are preserved verbatim.
 */
export async function updateWorkspaceJson(
  storagesDirectory: string,
  mutate: (archivedSessionIds: string[]) => string[] | null,
): Promise<void> {
  await withWorkspaceJsonLock(storagesDirectory, async () => {
    const workspacePath = path.join(storagesDirectory, "workspace.json");
    const doc = await readWorkspaceJson(workspacePath);
    const current = doc.global.archivedSessionIds;
    const next = mutate(current);
    if (next === null) return;
    doc.global.archivedSessionIds = next;
    await writeWorkspaceJsonAtomic(workspacePath, doc);
  });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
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

/** DSH syncs soft-archive state and deletes transcripts, projcache and flags. */
export const dshAdapter: ProviderLifecycleAdapter = {
  id: "dsh",
  matches: (provider) => provider === "dsh" || provider === "dsh-managed",
  capabilities: { softArchive: true, hardDelete: true, detectEphemeral: true },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return extractNativeSessionId(record);
  },
  async archiveNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<void> {
    if (target.nativeSessionId === null) throw new Error("DSH archive requires a native session id");
    const id = assertSafeDshSessionId(target.nativeSessionId);
    await updateWorkspaceJson(storagesDir(dependencies.home), (ids) =>
      // Never store two prefix spellings of the same session.
      sessionIdVariants(id).some((variant) => ids.includes(variant)) ? null : [...ids, id],
    );
  },
  async unarchiveNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<void> {
    if (target.nativeSessionId === null) throw new Error("DSH unarchive requires a native session id");
    const id = assertSafeDshSessionId(target.nativeSessionId);
    const variants = new Set(sessionIdVariants(id));
    await updateWorkspaceJson(storagesDir(dependencies.home), (ids) => {
      const next = ids.filter((entry) => !variants.has(entry));
      return next.length === ids.length ? null : next;
    });
  },
  async listNativeArchivedIds(
    dependencies: AdapterDependencies = {},
  ): Promise<ReadonlySet<string>> {
    const workspacePath = path.join(storagesDir(dependencies.home), "workspace.json");
    let raw: string;
    try {
      raw = await readFile(workspacePath, "utf8");
    } catch (error) {
      if (isFileMissing(error)) return new Set<string>();
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    const ids = new Set<string>();
    const archived = (parsed as WorkspaceJson | null)?.global?.archivedSessionIds;
    if (Array.isArray(archived)) {
      for (const entry of archived) {
        if (typeof entry !== "string") continue;
        ids.add(entry);
        // The audit compares against unwrapped UUIDs too.
        if (entry.startsWith("session-")) ids.add(entry.slice("session-".length));
      }
    }
    return ids;
  },
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    try {
      const id = assertSafeDshSessionId(target.nativeSessionId);
      const root = dshRoot(dependencies.home);
      const candidates = [...new Set([id, id.replace(/^session-/, "")])];
      let removed = await removeSessionDirectories(path.join(root, "sessions"), candidates);
      removed =
        (await removeProjcacheEntries(
          path.join(root, "storages", "session_projcache", "sessions"),
          candidates,
        )) || removed;
      const workspacePath = path.join(storagesDir(dependencies.home), "workspace.json");
      if (await fileExists(workspacePath)) {
        const variants = new Set(sessionIdVariants(id));
        await updateWorkspaceJson(storagesDir(dependencies.home), (ids) => {
          const next = ids.filter((entry) => !variants.has(entry));
          if (next.length === ids.length) return null;
          removed = true;
          return next;
        });
      }
      return removed ? "deleted" : "missing";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
      throw error;
    }
  },
  async scanEphemeralOrphans(context: EphemeralScanContext): Promise<EphemeralOrphanItem[]> {
    // Read-only scan; graceful degradation on runtimes without zstd.
    if (typeof zstdDecompressSync !== "function") return [];
    const sessionsRoot = path.join(dshRoot(context.home), "sessions");
    let slugs: Dirent[];
    try {
      slugs = await readdir(sessionsRoot, { withFileTypes: true });
    } catch (error) {
      if (isFileMissing(error)) return [];
      throw error;
    }
    const items: EphemeralOrphanItem[] = [];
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
        if (
          context.activeNativeSessionIds.has(dirName) ||
          context.activeNativeSessionIds.has(`session-${dirName}`)
        ) {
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
    return items;
  },
};
