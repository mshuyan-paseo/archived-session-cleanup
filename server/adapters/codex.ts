import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { unwrapNativeSessionId } from "./extract";
import type {
  AdapterDependencies,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { isMissingSessionError, runProviderCommand } from "./util";

/** Codex stores threads globally; deletion goes through the official CLI. */
export const codexAdapter: ProviderLifecycleAdapter = {
  id: "codex",
  matches: (provider) => provider === "codex",
  capabilities: { hardDelete: true, detectEphemeral: false },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return (
      unwrapNativeSessionId(record.persistence?.nativeHandle) ??
      unwrapNativeSessionId(record.persistence?.sessionId)
    );
  },
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    const record = target.record;
    const persistence = record.persistence ?? null;
    if (!persistence) return "unsupported";
    try {
      const threadId = assertSafeId(
        persistence.nativeHandle ?? persistence.sessionId,
        "Codex thread",
      );
      await runProviderCommand(dependencies, ["codex"], "codex", ["delete", threadId, "--force"], record.cwd);
      return "deleted";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
      throw error;
    }
  },
};