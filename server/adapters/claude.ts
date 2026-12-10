import type { Dirent } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import type {
  AdapterDependencies,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";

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
    return record.persistence?.sessionId ?? null;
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

    const matches = await findTranscripts(projectsRoot, sessionId);
    if (matches.length === 0) return "missing";
    if (matches.length > 1) {
      // Ambiguous target: never guess which copy to delete. The caller audits
      // this thrown failure (status "failed") so the ambiguity stays visible.
      throw new Error(
        `Refusing to delete Claude session ${sessionId}: ${matches.length} transcripts found under ${projectsRoot}; expected exactly one`,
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
 * Enumerate every project directory under projectsRoot and collect each
 * `<sessionId>.jsonl` transcript. Project directory names are opaque on-disk
 * entries — never derived from cwd. Symlinked entries are skipped (readdir
 * Dirents do not follow links) and every resolved candidate must stay inside
 * the projects root.
 */
async function findTranscripts(projectsRoot: string, sessionId: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if (isFileMissing(error)) return [];
    throw error;
  }
  const resolvedRoot = path.resolve(projectsRoot);
  const fileName = `${sessionId}.jsonl`;
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projectsRoot, entry.name, fileName);
    // Defense in depth: refuse anything that resolved outside the projects root.
    if (!path.resolve(candidate).startsWith(resolvedRoot + path.sep)) continue;
    try {
      const info = await stat(candidate);
      if (info.isFile()) matches.push(candidate);
    } catch (error) {
      if (isFileMissing(error)) continue;
      throw error;
    }
  }
  return matches;
}