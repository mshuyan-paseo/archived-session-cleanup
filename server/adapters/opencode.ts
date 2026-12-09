import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import type {
  AdapterDependencies,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { isMissingSessionError, runProviderCommand } from "./util";

/** OpenCode v2 needs `--standalone`; v1 deletes through the project server. */
export const opencodeAdapter: ProviderLifecycleAdapter = {
  id: "opencode",
  matches: (provider) => provider === "opencode",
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
    try {
      const args = ["session", "delete", assertSafeId(persistence.sessionId, "OpenCode session")];
      if (await openCodeSupportsStandalone(dependencies, record.cwd)) args.push("--standalone");
      await runProviderCommand(dependencies, ["opencode"], "opencode", args, record.cwd);
      return "deleted";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
      // The CLI may be uninstalled while its database was already removed:
      // there is nothing left to delete, so report missing instead of failing.
      if (isCliSpawnMissing(error) && await openCodeDbAbsent(dependencies)) return "missing";
      throw error;
    }
  },
};

function isCliSpawnMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("enoent");
}

async function openCodeDbAbsent(dependencies: AdapterDependencies): Promise<boolean> {
  const dbPath = path.join(
    dependencies.home ?? homedir(),
    ".local",
    "share",
    "opencode",
    "opencode.db",
  );
  try {
    await stat(dbPath);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

async function openCodeSupportsStandalone(
  dependencies: AdapterDependencies,
  cwd: string,
): Promise<boolean> {
  try {
    const result = await runProviderCommand(dependencies, ["opencode"], "opencode", ["--version"], cwd);
    const version = result.stdout.match(/(\d+)\.(\d+)\.(\d+)/);
    return version ? Number(version[1]) >= 2 : false;
  } catch {
    return false;
  }
}