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

import { sanitizeErrorForLog } from "../../shared/sanitize";
import type { ReceiptStatus, RecordNotice, ResidueView } from "../cleanup/types";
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
  /**
   * 229-5: optional ledger identity / attempt / engine verdict. Old lines keep
   * loading without them; new engine receipts carry the full CAS identity so
   * the append-only trail explains exactly which generation was settled.
   */
  recordId?: string;
  generation?: number;
  attemptId?: string;
  verdict?: ReceiptStatus;
  notice?: RecordNotice;
  residues?: ResidueView[];
  /**
   * R137 / ASC-1: explicit deletion facts. Optional so historical lines that
   * predate these fields keep loading; archived-cleanup engine-written lines
   * (and the other R137 writers: residual/ephemeral engine rows, consistency
   * repair and instant-skip rows) carry all three booleans explicitly.
   * `cross_host_reclaim` rows are archive-only host/child events and omit these optional fields (undefined = not applicable, never inferred as a native
   * deletion or partial deletion). `partialDeletion` means the provider's
   * native data was permanently deleted while the Paseo record remained.
   */
  providerDeleted?: boolean;
  paseoDeleted?: boolean;
  partialDeletion?: boolean;
}

/**
 * Parse one append-only audit line. Returns null for malformed JSON or a line
 * missing the historical baseline fields; additive fields absent from older
 * lines (providerDeleted / partialDeletion …) simply stay undefined.
 */
export function parseDeletionAuditEntry(line: string): DeletionAuditEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const entry = parsed as Record<string, unknown>;
  if (
    typeof entry.timestamp !== "string" ||
    typeof entry.source !== "string" ||
    typeof entry.category !== "string" ||
    typeof entry.targetId !== "string" ||
    typeof entry.status !== "string" ||
    (entry.error !== null && typeof entry.error !== "string")
  ) {
    return null;
  }
  return entry as unknown as DeletionAuditEntry;
}

/**
 * True only when the line explicitly records a partial deletion. Historical
 * lines without the marker are never guessed into the partial state.
 */
export function isPartialDeletionAuditEntry(entry: Pick<DeletionAuditEntry, "partialDeletion">): boolean {
  return entry.partialDeletion === true;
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
 *
 * Dispatch 65-A R2-G1-04 / 144-M: delegates to the repo funnel (shared/sanitize.ts) which in
 * turn delegates to the fleet's single shared redaction module (shared/private-text-redaction.ts):
 * ALL absolute paths (apostrophe/space forms included), credentials and e-mail addresses are
 * redacted before the strict 500-char cap. The durable trail, logs, RPC diagnostics and the
 * client therefore share one authoritative rule set.
 */
export function sanitizeAuditError(error: string | null): string | null {
  if (error == null) return null;
  return sanitizeErrorForLog(String(error), AUDIT_ERROR_MAX_LENGTH);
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
