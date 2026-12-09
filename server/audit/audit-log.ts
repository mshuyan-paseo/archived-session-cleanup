/**
 * Persistent audit log for irreversible deletions and consistency repairs
 * (P2/P4).
 *
 * Every native/Paseo deletion executed by the cleanup RPC or the consistency
 * repair appends one JSON line here, as does every executed consistency repair
 * (orphan-workspace and cross-host archiving included), so no repair ever
 * happens without a durable manifest. Appends are serialized per file path and
 * use O_APPEND (`appendFile`), which keeps each small line write atomic on
 * local disks.
 */

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { resolvePaseoHome } from "../storage";

export type DeletionAuditSource =
  | "cleanup_rpc"
  | "consistency_repair"
  /** Task K: automatic cross-host child reclaim on parent archive. */
  | "cross_host_reclaim";

export type DeletionAuditStatus = "deleted" | "repaired" | "skipped" | "failed" | "missing";

export interface DeletionAuditEntry {
  timestamp: string;
  source: DeletionAuditSource;
  /** Issue category or cleanup flow, e.g. "ephemeralOrphans", "archivedSessions". */
  category: string;
  targetId: string;
  provider: string | null;
  nativeSessionId: string | null;
  /**
   * Workspace the target belonged to. Set by orphan-workspace repairs so the
   * trail records which archived/missing workspace the session came from;
   * omitted by flows that have no single workspace (legacy lines keep loading).
   */
  workspaceId?: string | null;
  status: DeletionAuditStatus;
  error: string | null;
}

export interface AppendDeletionAuditOptions {
  /** Override the log file path (tests). */
  filePath?: string;
  /** Override the Paseo home used to derive the default path. */
  paseoHome?: string;
}

export function defaultAuditLogPath(paseoHome?: string): string {
  return path.join(
    paseoHome ?? resolvePaseoHome(),
    "plugin-data",
    "archived-session-cleanup",
    "audit-log.jsonl",
  );
}

/** Per-path serial queues so concurrent appends never interleave or race. */
const appendQueues = new Map<string, Promise<unknown>>();

export async function appendDeletionAuditEntry(
  entry: DeletionAuditEntry,
  options: AppendDeletionAuditOptions = {},
): Promise<void> {
  const filePath = options.filePath ?? defaultAuditLogPath(options.paseoHome);
  const line = `${JSON.stringify(entry)}\n`;
  const previous = appendQueues.get(filePath) ?? Promise.resolve();
  const task = previous.then(async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, line, "utf8");
  });
  // A failed append must not poison the queue for later entries.
  appendQueues.set(
    filePath,
    task.then(
      () => undefined,
      () => undefined,
    ),
  );
  return task;
}