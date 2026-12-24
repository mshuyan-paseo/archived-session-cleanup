import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { readEnvValue } from "../env";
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
 *
 * CL-F2 (Claude Code 2.1.348): the session-UUID-keyed byproducts
 * `<configDir>/file-history/<sid>/` and `<configDir>/tasks/<sid>/` are cleaned
 * after the transcript + sibling deletion is disk-verified. Global/shared
 * directories (shell-snapshots, paste-cache, statsig, image-cache, daemon,
 * backups, projects/<cwd>/memory/) are never touched.
 *
 * CL-F10: symlinked project directories are followed only after realpath
 * proves the target is a directory inside the real projects root; an
 * unresolvable or outside-root link makes a zero-match lookup fail closed
 * (throw) instead of silently reporting "missing".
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
      readEnvValue(env, "CLAUDE_CONFIG_DIR") ?? path.join(dependencies.home ?? homedir(), ".claude");
    const projectsRoot = path.join(configDir, "projects");

    let matches: readonly string[];
    let unverified: readonly string[];
    if (dependencies.claudeProjects) {
      matches = await dependencies.claudeProjects.transcriptsFor(projectsRoot, sessionId);
      unverified =
        matches.length === 0 && dependencies.claudeProjects.unverifiedProjectEntries
          ? await dependencies.claudeProjects.unverifiedProjectEntries(projectsRoot)
          : [];
    } else {
      const located = await findTranscripts(projectsRoot, sessionId);
      matches = located.matches;
      unverified = located.unverified;
    }
    if (matches.length === 0) {
      // CL-F10: a transcript may hide behind a project symlink that could not
      // be verified. Reporting "missing" here would delete the Paseo record
      // and leave the native data invisible — fail closed instead.
      if (unverified.length > 0) {
        throw new Error(
          `Refusing to report Claude session ${sessionId} missing: ${unverified.length} project entry(ies) under ${projectsRoot} could not be verified (symlink resolution failed or target outside the projects root); fail-closed`,
        );
      }
      return "missing";
    }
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
    // 218-A / ASC-Z2-04: the unique transcript `<sid>.jsonl` is the ONLY anchor that lets a
    // later retry locate this session. Delete the sibling + UUID-keyed byproducts FIRST (each
    // verified on disk) and remove the anchor transcript LAST. A failure in any ancillary step
    // therefore keeps the transcript present, so the retry still finds it and can finish the
    // remaining directories instead of reporting "missing" and stranding them forever.
    await rm(siblingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    if (await pathExists(siblingDir)) {
      throw new Error(
        `Claude session ${sessionId} deletion did not take effect on disk`,
      );
    }

    // CL-F2: session-UUID-keyed byproducts (Claude Code 2.1.348+). Delete only
    // when present, never through a symlink, strictly inside each byproduct
    // root, and verify the deletion really took effect — otherwise throw
    // instead of reporting a false success. No global/shared directory is
    // ever touched.
    for (const byproductRootName of ["file-history", "tasks"]) {
      const byproductRoot = path.join(configDir, byproductRootName);
      const victim = path.join(byproductRoot, sessionId);
      let info;
      try {
        info = await lstat(victim);
      } catch (error) {
        if (isFileMissing(error)) continue; // nothing to clean for this session
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new Error(
          `Refusing to delete Claude ${byproductRootName}/${sessionId}: entry is a symlink`,
        );
      }
      if (!info.isDirectory()) {
        throw new Error(
          `Refusing to delete Claude ${byproductRootName}/${sessionId}: entry is not a directory`,
        );
      }
      const realRoot = await realpath(byproductRoot);
      const realVictim = await realpath(victim);
      if (!realVictim.startsWith(realRoot + path.sep)) {
        throw new Error(
          `Refusing to delete Claude ${byproductRootName}/${sessionId}: resolved path escapes its root`,
        );
      }
      await rm(victim, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      if (await pathExists(victim)) {
        throw new Error(
          `Claude ${byproductRootName}/${sessionId} deletion did not take effect on disk`,
        );
      }
    }

    // All ancillary data is gone and verified: only now remove the unique anchor transcript.
    // A destructive operation must be verified against real on-disk state — anything still
    // present throws instead of reporting a false success.
    await rm(transcriptPath, { force: true, maxRetries: 3, retryDelay: 50 });
    if (await pathExists(transcriptPath)) {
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
 * derived from cwd). CL-F10: symlinked entries are followed ONLY after
 * realpath proves the target is a directory inside the REAL projects root;
 * anything unresolvable or outside the root is reported as `unverified` so a
 * zero-match lookup fails closed instead of silently reporting "missing".
 * Resolves to null when the root itself is missing.
 */
async function listProjectDirectories(projectsRoot: string): Promise<{
  resolvedRoot: string;
  dirs: string[];
  unverified: string[];
} | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if (isFileMissing(error)) return null;
    throw error;
  }
  const resolvedRoot = path.resolve(projectsRoot);
  const dirs: string[] = [];
  const unverified: string[] = [];
  let realRoot: string | null = null;
  for (const entry of entries) {
    const candidate = path.join(projectsRoot, entry.name);
    if (entry.isDirectory()) {
      dirs.push(candidate);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    try {
      realRoot ??= await realpath(projectsRoot);
      const real = await realpath(candidate);
      if ((await stat(real)).isDirectory() && real.startsWith(realRoot + path.sep)) {
        // Enumerate through the link: the target is verified inside the real
        // root, and every candidate keeps its lexical inside-root path.
        dirs.push(candidate);
      } else {
        unverified.push(candidate);
      }
    } catch {
      // Dangling link, permission error, symlink loop: cannot verify.
      unverified.push(candidate);
    }
  }
  return { resolvedRoot, dirs, unverified };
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
async function findTranscripts(
  projectsRoot: string,
  sessionId: string,
): Promise<{ matches: string[]; unverified: string[] }> {
  const root = await listProjectDirectories(projectsRoot);
  if (!root) return { matches: [], unverified: [] };
  const fileName = `${sessionId}${TRANSCRIPT_SUFFIX}`;
  const matches: string[] = [];
  for (const dir of root.dirs) {
    const candidate = path.join(dir, fileName);
    if (await isTranscriptFile(candidate, root.resolvedRoot)) matches.push(candidate);
    if (matches.length >= MATCHES_NEEDED_TO_DECIDE) break;
  }
  return { matches, unverified: root.unverified };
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
  const indexes = new Map<
    string,
    Promise<{ index: Map<string, string[]>; unverified: string[] }>
  >();

  const build = async (
    projectsRoot: string,
  ): Promise<{ index: Map<string, string[]>; unverified: string[] }> => {
    const index = new Map<string, string[]>();
    const root = await listProjectDirectories(projectsRoot);
    if (!root) return { index, unverified: [] };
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
    return { index, unverified: root.unverified };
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
      const candidates = (await built).index.get(sessionId) ?? [];
      const resolvedRoot = path.resolve(projectsRoot);
      const matches: string[] = [];
      for (const candidate of candidates) {
        if (await isTranscriptFile(candidate, resolvedRoot)) matches.push(candidate);
      }
      return matches;
    },
    async unverifiedProjectEntries(projectsRoot) {
      let built = indexes.get(projectsRoot);
      if (!built) {
        built = build(projectsRoot).catch((error: unknown) => {
          indexes.delete(projectsRoot);
          throw error;
        });
        indexes.set(projectsRoot, built);
      }
      return (await built).unverified;
    },
  };
}
