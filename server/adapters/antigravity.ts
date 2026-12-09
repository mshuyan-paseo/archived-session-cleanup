import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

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
import {
  isMissingSessionError,
  isRetryableLockError,
  runProviderCommand,
  sleep,
} from "./util";

// Antigravity conversation ids are plain UUID text. Validate the shape before
// any CLI call so a corrupted record can never reach `agy conversations clean`.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Short backoff while the CLI's database lock is held by another process.
// Three retries after the initial attempt -> at most four CLI invocations.
const LOCK_RETRY_DELAYS_MS = [100, 300, 900];

/**
 * Minimal structural contract for the node:sqlite surface this adapter uses.
 * The repo's @types/node predates node:sqlite, so the module is loaded through
 * an indirect dynamic import and typed structurally; a literal
 * `import("node:sqlite")` would not typecheck here. Runtime availability is
 * probed inside the try/catch and degrades to an empty scan when absent.
 */
interface SqliteRow {
  [column: string]: unknown;
}
interface SqliteStatement {
  all(): SqliteRow[];
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

/**
 * Antigravity (and antigravity-forms) keeps conversations in a local SQLite
 * store. Strategy 1A: no native soft-archive, archiving keeps the underlying
 * data; hard delete goes through `agy conversations clean --yes <id>`.
 */
export const antigravityAdapter: ProviderLifecycleAdapter = {
  id: "antigravity",
  matches: (provider) => provider === "antigravity" || provider === "antigravity-forms",
  capabilities: { softArchive: false, hardDelete: true, detectEphemeral: true },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return extractNativeSessionId(record);
  },
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    const record = target.record;
    // Validate before touching the CLI: safe identifier first, then UUID shape.
    const id = assertSafeId(target.nativeSessionId, "Antigravity conversation");
    if (!UUID_PATTERN.test(id)) {
      throw new Error(
        `Refusing non-UUID Antigravity conversation ID: ${JSON.stringify(id).slice(0, 80)}`,
      );
    }

    const maxAttempts = LOCK_RETRY_DELAYS_MS.length + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const result = await runProviderCommand(
          dependencies,
          "agy",
          ["conversations", "clean", "--yes", id],
          record.cwd,
        );
        const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
        return output.includes("not found") ? "missing" : "deleted";
      } catch (error) {
        if (isMissingSessionError(error)) return "missing";
        const isLastAttempt = attempt === maxAttempts - 1;
        if (!isRetryableLockError(error) || isLastAttempt) throw error;
        await sleep(LOCK_RETRY_DELAYS_MS[attempt]!);
      }
    }
    // Unreachable: the final attempt always returns or throws above.
    throw new Error("Antigravity deletion retry loop exhausted");
  },
  async scanEphemeralOrphans(context: EphemeralScanContext): Promise<EphemeralOrphanItem[]> {
    const baseDir = path.join(context.home ?? homedir(), ".gemini", "antigravity-cli");
    const dbPath = path.join(baseDir, "conversation_summaries.db");
    const conversationsDir = path.join(baseDir, "conversations");
    // Only filter out SQLite tombstones when the conversations storage exists.
    const verifyOnDisk = existsSync(conversationsDir);
    let db: SqliteDatabase | null = null;
    try {
      const specifier: string = "node:sqlite";
      const { DatabaseSync } = (await import(specifier)) as SqliteModule;
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare("SELECT conversation_id FROM conversation_summaries WHERE step_count = 0")
        .all();
      const items: EphemeralOrphanItem[] = [];
      for (const row of rows) {
        const id = row.conversation_id;
        // Strict signature: a well-formed UUID with zero steps, not owned by
        // any Paseo record. Malformed rows are never reported.
        if (typeof id !== "string" || !UUID_PATTERN.test(id)) continue;
        if (context.activeNativeSessionIds.has(id)) continue;
        if (
          verifyOnDisk &&
          !existsSync(path.join(conversationsDir, `${id}.db`)) &&
          !existsSync(path.join(conversationsDir, `${id}.pb`))
        ) {
          continue;
        }
        items.push({
          provider: "antigravity",
          nativeSessionId: id,
          reason: "zero_step_conversation",
          detail: null,
        });
      }
      return items;
    } catch {
      // Module unavailable, database missing, or permission error -> no scan.
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // Best-effort close; never let cleanup mask the scan result.
      }
    }
  },
};
