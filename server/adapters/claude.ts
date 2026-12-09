import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import type {
  AdapterDependencies,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { isMissingSessionError } from "./util";

const PROJECT_DIR_LENGTH_CAP = 200;

/** Claude transcripts live under the config dir, keyed by encoded cwd. */
export const claudeAdapter: ProviderLifecycleAdapter = {
  id: "claude",
  matches: (provider) => provider === "claude",
  capabilities: { softArchive: false, hardDelete: true, detectEphemeral: false },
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
    try {
      const sessionId = assertSafeId(persistence.sessionId, "Claude session");
      const env = dependencies.env ?? process.env;
      const transcriptPath = claudeTranscriptPathSync({
        cwd: record.cwd,
        sessionId,
        configDir: env.CLAUDE_CONFIG_DIR ?? path.join(dependencies.home ?? homedir(), ".claude"),
      });
      await rm(transcriptPath, { force: true });
      await rm(
        path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl")),
        { recursive: true, force: true },
      );
      return "deleted";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
      throw error;
    }
  },
};

function claudeTranscriptPathSync(input: {
  cwd: string;
  sessionId: string;
  configDir: string;
}): string {
  return path.join(
    input.configDir,
    "projects",
    encodeClaudeProjectDir(input.cwd),
    `${input.sessionId}.jsonl`,
  );
}

function encodeClaudeProjectDir(cwd: string): string {
  let canonical = cwd;
  try {
    canonical = realpathSync.native(cwd);
  } catch {
    // Keep the original path when the project directory is unavailable.
  }
  if (process.platform === "darwin") {
    canonical = canonical.normalize("NFC");
  }
  const replaced = canonical.replace(/[^a-zA-Z0-9]/g, "-");
  if (replaced.length <= PROJECT_DIR_LENGTH_CAP) return replaced;
  return `${replaced.slice(0, PROJECT_DIR_LENGTH_CAP)}-${hashSuffix(canonical)}`;
}

function hashSuffix(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}