import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import type {
  AdapterDependencies,
  EphemeralScanContext,
  EphemeralScanResult,
  NativeTarget,
  ProviderLifecycleAdapter,
} from "./types";
import { errorMessage, isMissingSessionError, runProviderCommand } from "./util";

/** Devin's temporary title-generation sessions start their title with this. */
export const DEVIN_TITLE_GENERATION_PREFIX = "Generate a title and a git branch name for";

// A title-generation shell must be idle longer than this to count as orphaned.
const DEFAULT_IDLE_SECONDS = 120;
// Keep orphan detail strings short for UI/reporting.
const DETAIL_MAX_LENGTH = 80;
// Mirrors server/safe-id.ts; used to skip malformed rows during a read-only scan
// (assertSafeId throws, which would abort the whole scan instead of one row).
const SAFE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

/**
 * Pure predicate for Devin ephemeral orphan candidates: a title-generation
 * session, not owned by any Paseo record, with a finite last-activity timestamp
 * that has been idle strictly longer than idleSeconds (epoch seconds).
 */
export function isDevinEphemeralCandidate(
  session: { id: string; title: string | null; lastActivityAt: number },
  activeNativeSessionIds: ReadonlySet<string>,
  nowSeconds: number,
  idleSeconds: number = DEFAULT_IDLE_SECONDS,
): boolean {
  if (!session.title || !session.title.startsWith(DEVIN_TITLE_GENERATION_PREFIX)) return false;
  if (activeNativeSessionIds.has(session.id)) return false;
  if (!Number.isFinite(session.lastActivityAt)) return false;
  return nowSeconds - session.lastActivityAt > idleSeconds;
}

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
 * Devin stores sessions in %APPDATA%/devin/cli/sessions.db keyed by slug.
 * No native soft-archive sync; hard delete goes through `devin rm <slug> --force`.
 */
export const devinAdapter: ProviderLifecycleAdapter = {
  id: "devin",
  matches: (provider) => provider === "devin",
  capabilities: { hardDelete: true, detectEphemeral: true },
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return record.persistence?.nativeHandle ?? record.persistence?.sessionId ?? null;
  },
  async deleteNative(
    target: NativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<"deleted" | "missing" | "unsupported"> {
    const record = target.record;
    const id = assertSafeId(target.nativeSessionId, "Devin session");
    try {
      const result = await runProviderCommand(
        dependencies,
        ["devin"],
        "devin",
        ["rm", id, "--force"],
        record.cwd,
      );
      const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
      return output.includes("not found") ? "missing" : "deleted";
    } catch (error) {
      if (isMissingSessionError(error)) return "missing";
      throw error;
    }
  },
  async scanEphemeralOrphans(context: EphemeralScanContext): Promise<EphemeralScanResult> {
    const home = context.home ?? homedir();
    const env = context.env ?? process.env;
    const platform = context.platform ?? process.platform;
    const appData = env.APPDATA?.trim();
    // Devin's CLI store is Windows-only (%APPDATA%). On other platforms
    // without an explicit APPDATA override there is nothing to scan.
    if (platform !== "win32" && !appData) return { items: [], warnings: [] };
    const dbPath = path.join(
      appData || path.join(home, "AppData", "Roaming"),
      "devin",
      "cli",
      "sessions.db",
    );

    // Existence probe first: a missing database means Devin is not installed
    // (or has no data yet) on this machine — a clean empty scan.
    try {
      await stat(dbPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { items: [], warnings: [] };
      return {
        items: [],
        warnings: [
          `devin session scan failed: cannot access ${dbPath}: ${errorMessage(error, "unknown error")}`,
        ],
      };
    }

    let db: SqliteDatabase | null = null;
    try {
      const specifier: string = "node:sqlite";
      const { DatabaseSync } = (await import(specifier)) as SqliteModule;
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare("SELECT id, title, last_activity_at FROM sessions").all();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const items: EphemeralScanResult["items"] = [];
      for (const row of rows) {
        const id = row.id;
        if (typeof id !== "string" || !SAFE_ID_SHAPE.test(id)) continue;
        const title = typeof row.title === "string" ? row.title : null;
        const lastActivityAt =
          typeof row.last_activity_at === "number" ? row.last_activity_at : Number.NaN;
        const session = { id, title, lastActivityAt };
        if (!isDevinEphemeralCandidate(session, context.activeNativeSessionIds, nowSeconds)) {
          continue;
        }
        items.push({
          provider: "devin",
          nativeSessionId: id,
          reason: "title_generation_session",
          detail: title ? title.slice(0, DETAIL_MAX_LENGTH) : null,
        });
      }
      return { items, warnings: [] };
    } catch (error) {
      // The database exists but the scan failed (module unavailable, locked,
      // permission denied, corrupt, schema change): surface the exact error.
      return {
        items: [],
        warnings: [`devin session scan failed: ${errorMessage(error, "unknown error")}`],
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
