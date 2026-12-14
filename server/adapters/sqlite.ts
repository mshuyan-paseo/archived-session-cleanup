import type { DatabaseSync } from "node:sqlite";

/**
 * Shared read-only `node:sqlite` access for the adapters that scan a local
 * SQLite store (Antigravity conversation summaries, Devin sessions).
 *
 * v0.6.0: `node:sqlite` is declared natively by the repo's `@types/node@^24`
 * (the module ships since Node 22.5), so the former hand-written structural
 * stubs duplicated in antigravity.ts and devin.ts are gone. The module is still
 * loaded lazily on first use: on a runtime without it the dynamic import
 * rejects, and the calling adapter surfaces that as a scan warning instead of
 * breaking the plugin load.
 */

/** One row of a `SELECT`; column values are typed by node:sqlite, not `any`. */
export type SqliteRow = Record<string, unknown>;

/**
 * Open `dbPath` read-only. The caller owns the connection and must `close()`
 * it (best-effort in a `finally`); a missing or locked file rejects here and
 * is reported by the adapter as a scan warning — never swallowed silently.
 */
export async function openReadOnlySqlite(dbPath: string): Promise<DatabaseSync> {
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** `statement.all()` narrowed to a plain string-keyed row shape for scans. */
export function allRows(statement: { all(): unknown[] }): SqliteRow[] {
  return statement.all() as SqliteRow[];
}
