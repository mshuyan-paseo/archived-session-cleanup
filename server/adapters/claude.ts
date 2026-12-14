import type { Dirent } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { unwrapNativeSessionId } from "./extract";
import type {
  AdapterDependencies,
  DirectoryIndex,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";

/** Two copies already prove ambiguity; a third adds nothing to the decision. */
const MATCHES_NEEDED_TO_DECIDE = 2;
const TRANSCRIPT_SUFFIX = ".jsonl";

/**
 * Claude transcripts live under `<configDir>/projects/<encoded-cwd>/<sessionId>.jsonl`
 * with a sibling `<sessionId>/` directory holding sidechain/subagent data.
 *
 * P1-B root fix: the `<encoded-cwd>` directory name is produced by Claude Code's
 * own algorithm (non-alphanumeric replacement plus a >200-char truncation and
 * hash suffix this plugin cannot reproduce reliably). Computing it risked
 * deleting the wrong path and silently reporting "deleted". Session ids are
 * globally unique UUIDs, so the adapter now ENUMERATES the project directories
 * and matches by session id — exactly like the DSH adapter enumerates opaque
 * project slugs — and verifies the deletion really took effect on disk.
 */
export const claudeAdapter: ProviderLifecycleAdapter = {
  id: "claude",
  matches: (provider) => provider === "claude",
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

    const sessionId = assertSafeId(persistence.sessionId, "Claude session");
    const env = dependencies.env ?? process.env;
    const configDir =
      env.CLAUDE_CONFIG_DIR ?? path.join(dependencies.home ?? homedir(), ".claude");
    const projectsRoot = path.join(configDir, "projects");

    const matches = dependencies.claudeProjects
      ? await dependencies.claudeProjects.transcriptsFor(projectsRoot, sessionId)
      : await findTranscripts(projectsRoot, sessionId);
    if (matches.length === 0) return "missing";
    if (matches.length > 1) {
      // Ambiguous target: never guess which copy to delete. The caller audits
      // this thrown failure (status "failed") so the ambiguity stays visible.
      // Scanning stops at the second copy, so the count is a lower bound.
      throw new Error(
        `Refusing to delete Claude session ${sessionId}: multiple transcripts (at least ${matches.length}) found under ${projectsRoot}; expected exactly one`,
      );
    }

    const transcriptPath = matches[0]!;
    const siblingDir = path.join(path.dirname(transcriptPath), sessionId);
    await rm(transcriptPath, { force: true });
    await rm(siblingDir, { recursive: true, force: true });

    // A destructive operation must be verified against real on-disk state:
    // only report "deleted" once BOTH the transcript and its sibling directory
    // are confirmed gone. Anything else is a failure, never a false success.
    if ((await pathExists(transcriptPath)) || (await pathExists(siblingDir))) {
      throw new Error(
        `Claude session ${sessionId} deletion did not take effect on disk`,
      );
    }
    return "deleted";
  },
};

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
 * The project directories under projectsRoot (opaque on-disk names, never
 * derived from cwd). Symlinked entries are skipped (readdir Dirents do not
 * follow links). Resolves to null when the root itself is missing.
 */
async function listProjectDirectories(projectsRoot: string): Promise<{ resolvedRoot: string; dirs: string[] } | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if (isFileMissing(error)) return null;
    throw error;
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectsRoot, entry.name));
  return { resolvedRoot: path.resolve(projectsRoot), dirs };
}

/**
 * A candidate counts only when it is a regular file located INSIDE the
 * projects root. ENOENT/ENOTDIR (including a stale index entry) means "not
 * here"; any other error throws (fail closed).
 */
async function isTranscriptFile(candidate: string, resolvedRoot: string): Promise<boolean> {
  // Defense in depth: refuse anything that resolved outside the projects root.
  if (!path.resolve(candidate).startsWith(resolvedRoot + path.sep)) return false;
  try {
    return (await stat(candidate)).isFile();
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
}

/**
 * Single lookup: one stat per project directory, stopping as soon as the
 * outcome is decided (the second copy proves ambiguity, so the remaining
 * directories are never touched).
 */
async function findTranscripts(projectsRoot: string, sessionId: string): Promise<string[]> {
  const root = await listProjectDirectories(projectsRoot);
  if (!root) return [];
  const fileName = `${sessionId}${TRANSCRIPT_SUFFIX}`;
  const matches: string[] = [];
  for (const dir of root.dirs) {
    const candidate = path.join(dir, fileName);
    if (await isTranscriptFile(candidate, root.resolvedRoot)) matches.push(candidate);
    if (matches.length >= MATCHES_NEEDED_TO_DECIDE) break;
  }
  return matches;
}

/**
 * Per-batch index (see `DirectoryIndex`): every project directory is listed
 * ONCE to map each `<sessionId>.jsonl` name to its location(s), turning a
 * batch from O(items x directories) stats into O(directories + items) reads.
 * The map is a snapshot: `transcriptsFor` re-verifies each candidate with a
 * real stat, so a transcript removed after indexing is reported missing and
 * nothing outside the projects root can ever be selected.
 */
export function createClaudeProjectsIndex(): DirectoryIndex {
  const indexes = new Map<string, Promise<Map<string, string[]>>>();

  const build = async (projectsRoot: string): Promise<Map<string, string[]>> => {
    const index = new Map<string, string[]>();
    const root = await listProjectDirectories(projectsRoot);
    if (!root) return index;
    for (const dir of root.dirs) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if (isFileMissing(error)) continue; // Removed since the root listing.
        throw error;
      }
      for (const name of names) {
        if (!name.endsWith(TRANSCRIPT_SUFFIX)) continue;
        const candidate = path.join(dir, name);
        if (!path.resolve(candidate).startsWith(root.resolvedRoot + path.sep)) continue;
        const sessionId = name.slice(0, -TRANSCRIPT_SUFFIX.length);
        const locations = index.get(sessionId);
        if (locations) locations.push(candidate);
        else index.set(sessionId, [candidate]);
      }
    }
    return index;
  };

  return {
    async transcriptsFor(projectsRoot, sessionId) {
      let built = indexes.get(projectsRoot);
      if (!built) {
        // A failed walk is not cached: the next lookup retries it.
        built = build(projectsRoot).catch((error: unknown) => {
          indexes.delete(projectsRoot);
          throw error;
        });
        indexes.set(projectsRoot, built);
      }
      const candidates = (await built).get(sessionId) ?? [];
      const resolvedRoot = path.resolve(projectsRoot);
      const matches: string[] = [];
      for (const candidate of candidates) {
        if (await isTranscriptFile(candidate, resolvedRoot)) matches.push(candidate);
      }
      return matches;
    },
  };
}