import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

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
import {
  errorMessage,
  isMissingSessionError,
  isRetryableLockError,
  runProviderCommand,
  sleep,
} from "./util";

// Antigravity conversation ids are plain UUID text. Validate the shape before
// any CLI call so a corrupted record can never reach `agy conversations clean`.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Provider ids this adapter owns; both share one native session namespace. */
export const ANTIGRAVITY_PROVIDER_IDS = ["antigravity", "antigravity-forms"] as const;

// Short backoff while the CLI's database lock is held by another process.
// Three retries after the initial attempt -> at most four CLI invocations.
const LOCK_RETRY_DELAYS_MS = [100, 300, 900];

/**
 * Minimal structural contract for the node:sqlite surface this adapter uses.
 * The repo's @types/node predates node:sqlite, so the module is loaded through
 * an indirect dynamic import and typed structurally; a literal
 * `import("node:sqlite")` would not typecheck here. When the database file
 * exists but the module/open/query fails, the error is surfaced as a scan
 * warning — never silently swallowed.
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
 * store. No native soft-archive sync: archiving keeps the underlying data;
 * hard delete goes through `agy conversations clean --yes <id>`.
 */
export const antigravityAdapter: ProviderLifecycleAdapter = {
  id: "antigravity",
  matches: (provider) => (ANTIGRAVITY_PROVIDER_IDS as readonly string[]).includes(provider),
  capabilities: { hardDelete: true, detectEphemeral: true },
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
          ANTIGRAVITY_PROVIDER_IDS,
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
  async scanEphemeralOrphans(context: EphemeralScanContext): Promise<EphemeralScanResult> {
    const baseDir = path.join(context.home ?? homedir(), ".gemini", "antigravity-cli");
    const dbPath = path.join(baseDir, "conversation_summaries.db");
    const conversationsDir = path.join(baseDir, "conversations");

    // Existence probe first: a missing database means Antigravity is not
    // installed (or has no data yet) on this machine — a clean empty scan.
    try {
      await stat(dbPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { items: [], warnings: [] };
      // The store may exist but be unreadable; never hide that from the audit.
      return {
        items: [],
        warnings: [
          `antigravity conversation scan failed: cannot access ${dbPath}: ${errorMessage(error, "unknown error")}`,
        ],
      };
    }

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
      const items: EphemeralScanResult["items"] = [];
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
      return { items, warnings: [] };
    } catch (error) {
      // The database exists but the scan failed (module unavailable, locked,
      // permission denied, corrupt, schema change): surface the exact error.
      return {
        items: [],
        warnings: [
          `antigravity conversation scan failed: ${errorMessage(error, "unknown error")}`,
        ],
      };
    } finally {
      try {
        db?.close();
      } catch {
        // Best-effort close; never let cleanup mask the scan result.
      }
    }
  },
};
