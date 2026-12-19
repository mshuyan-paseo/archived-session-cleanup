/**
 * Persistent audit log for irreversible deletions and consistency repairs
 * (P2/P4).
 *
 * Every native/Paseo deletion executed by the cleanup RPC or the consistency
 * repair appends one JSON line here, as does every executed consistency repair
 * (orphan-workspace and cross-host archiving included) and every automatic
 * cross-host reclaim, so no state change ever happens without a durable
 * manifest. Appends are serialized per file path and use O_APPEND
 * (`appendFile`), which keeps each small line write atomic on local disks.
 *
 * P2-A hardening: the log is size-bounded (rotate at 5 MiB, keep 2 archived
 * copies) and the free-form `error` field is sanitized before it is persisted
 * (credentials/PII redacted, length capped) so raw subprocess stderr never
 * lands verbatim in the durable trail.
 */

import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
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
  /** Rotate once the current file plus the incoming line exceeds this size. */
  maxBytes?: number;
  /** How many rotated copies to keep (audit-log.1.jsonl … audit-log.N.jsonl). */
  keepRotated?: number;
}

/** Size cap for the live audit log before it rotates (5 MiB). */
export const AUDIT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Number of rotated copies retained alongside the live log. */
export const AUDIT_LOG_KEEP_ROTATED = 2;
/** Bound for one sanitized error string persisted to the trail. */
export const AUDIT_ERROR_MAX_LENGTH = 500;

export function defaultAuditLogPath(paseoHome?: string): string {
  return path.join(
    paseoHome ?? resolvePaseoHome(),
    "plugin-data",
    "archived-session-cleanup",
    "audit-log.jsonl",
  );
}

/**
 * Structured redaction of a free-form error before it is persisted. Keeps the
 * error category/code readable while stripping credentials, PII and arbitrary
 * secret-like subprocess text, and caps the length so a huge stderr dump cannot
 * bloat the trail. The structured id fields are NOT passed through here.
 */
export function sanitizeAuditError(error: string | null): string | null {
  if (error == null) return null;
  let text = String(error);
  // ANSI escape sequences and non-printable control characters.
  text = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  // URL-embedded credentials `scheme://user:pass@host` (dispatch 51-A G1-16): redact the userinfo,
  // keep the host. Runs BEFORE the email rule, which would otherwise eat `pass@host` and hide the host.
  text = text.replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://<REDACTED>@");
  // Email addresses.
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<EMAIL>");
  // Bearer tokens and explicit credential key=value / key: value pairs.
  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>");
  text = text.replace(
    /\b(token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization)\s*[=:]\s*\S+/gi,
    "$1=<REDACTED>",
  );
  // Long secret-like runs (hex/base64 tokens, hashes) — never human diagnostics.
  text = text.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, "<REDACTED>");
  if (text.length > AUDIT_ERROR_MAX_LENGTH) {
    text = `${text.slice(0, AUDIT_ERROR_MAX_LENGTH)}…[truncated]`;
  }
  return text;
}

/** Per-path serial queues so concurrent appends never interleave or race. */
const appendQueues = new Map<string, Promise<unknown>>();

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Rotate the live log when the incoming line would push it past maxBytes:
 * drop the oldest kept copy, shift the rest down, archive the current file as
 * `.1`, then let the caller append to a fresh live file. Runs inside the
 * per-path serial queue so rotation and append never race.
 */
async function rotateIfNeeded(
  filePath: string,
  incomingBytes: number,
  maxBytes: number,
  keepRotated: number,
): Promise<void> {
  let size = 0;
  try {
    size = (await stat(filePath)).size;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (size + incomingBytes <= maxBytes) return;

  const ext = path.extname(filePath);
  const stem = ext ? filePath.slice(0, filePath.length - ext.length) : filePath;
  const rotated = (index: number): string => `${stem}.${index}${ext}`;
  const keep = Math.max(1, keepRotated);

  await rm(rotated(keep), { force: true });
  for (let index = keep - 1; index >= 1; index -= 1) {
    try {
      await rename(rotated(index), rotated(index + 1));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  await rename(filePath, rotated(1));
}

export async function appendDeletionAuditEntry(
  entry: DeletionAuditEntry,
  options: AppendDeletionAuditOptions = {},
): Promise<void> {
  const filePath = options.filePath ?? defaultAuditLogPath(options.paseoHome);
  const maxBytes = options.maxBytes ?? AUDIT_LOG_MAX_BYTES;
  const keepRotated = options.keepRotated ?? AUDIT_LOG_KEEP_ROTATED;
  const sanitized: DeletionAuditEntry = { ...entry, error: sanitizeAuditError(entry.error) };
  const line = `${JSON.stringify(sanitized)}\n`;
  const incomingBytes = Buffer.byteLength(line, "utf8");
  const previous = appendQueues.get(filePath) ?? Promise.resolve();
  const task = previous.then(async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await rotateIfNeeded(filePath, incomingBytes, maxBytes, keepRotated);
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