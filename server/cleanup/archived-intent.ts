/**
 * R137 / ASC-2: durable `purging` intent for an archived-session cleanup job.
 *
 * The v2 residual ledger only records ledger-backed residuals. Archived
 * cleanup targets are NOT ledger records (they still have a Paseo record and
 * are only referenced by the background `op.start` snapshot in memory), so a
 * process crash mid-purge used to leave no durable trace at all.
 *
 * This journal is a single-job write-ahead intent in the same plugin-data
 * directory as the ledger and audit log:
 *   <PASEO_HOME>/plugin-data/archived-session-cleanup/archived-cleanup-intent.json
 *
 * Lifecycle:
 *  - `beginJob` persists `state:"purging"`, every target as `pending`, and the
 *    initial progress BEFORE any target is handed to the engine;
 *  - `markTargetStarted` persists one target as `purging` immediately before
 *    the engine may run its purge gate;
 *  - `recordTargetResult` persists the settled outcome (providerDeleted /
 *    paseoDeleted / partialDeletion / sanitized error) and progress;
 *  - `finishJob` atomically archives the intent as `completed` / `cancelled` /
 *    `failed` with `finishedAt`. Only a file still in `state:"purging"` is
 *    treated as an interrupted job after a restart.
 *
 * Writes are serialized in-process and atomic (shared writeFileAtomic). The
 * file never stores cwd/title; free-form errors pass the shared redaction +
 * 500-char cap funnel before persisting. A corrupt file is isolated byte-exact
 * as `<stem>.corrupt-<timestamp>.json` and reported as a warning instead of
 * crashing startup. `loadRecovery` itself is read-only for a valid file; it
 * never purges, deletes Paseo records or rewrites the intent.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { CleanupResult } from "../../shared/contracts";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import { writeFileAtomic } from "../atomic-write";
import { resolvePaseoHome } from "../storage";

export const ARCHIVED_CLEANUP_INTENT_VERSION = 1 as const;

export type ArchivedCleanupJobState = "purging" | "completed" | "cancelled" | "failed";
export type ArchivedCleanupTargetState = "pending" | "purging" | "settled";

export interface ArchivedCleanupIntentTargetInput {
  agentId: string;
  provider: string | null;
  nativeSessionId: string | null;
  /**
   * R137 r3: engine-aligned native persistence authority. New `beginJob`
   * callers persist it explicitly (`true` only when `record.persistence !=
   * null`); absent only in legacy r1/r2 intent files.
   */
  hasNativePersistence?: boolean;
}

export interface ArchivedCleanupIntentTarget extends ArchivedCleanupIntentTargetInput {
  /** Present on new intents (`true`/`false`); undefined only for legacy r1/r2 rows. */
  hasNativePersistence?: boolean;
  state: ArchivedCleanupTargetState;
  outcome: CleanupResult["status"] | null;
  providerDeleted: boolean;
  paseoDeleted: boolean;
  partialDeletion: boolean;
  error: string | null;
  updatedAt: string;
}

export interface ArchivedCleanupIntentProgress {
  processed: number;
  succeeded: number;
  skipped: number;
  failed: number;
}

export interface ArchivedCleanupIntent {
  version: typeof ARCHIVED_CLEANUP_INTENT_VERSION;
  operationId: string;
  state: ArchivedCleanupJobState;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  total: number;
  progress: ArchivedCleanupIntentProgress;
  targets: ArchivedCleanupIntentTarget[];
}

export interface ArchivedCleanupIntentRecovery {
  /** True only when the file on disk still says `state:"purging"`. */
  interrupted: boolean;
  intent: ArchivedCleanupIntent | null;
  warnings: string[];
  corruptBackupPath?: string | null;
}

export interface ArchivedCleanupIntentJournalOptions {
  filePath: string;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
}

export interface BeginArchivedCleanupJobInput {
  operationId: string;
  targets: readonly ArchivedCleanupIntentTargetInput[];
}

export type ArchivedCleanupSettledResult = Pick<
  CleanupResult,
  "agentId" | "status" | "providerDeleted" | "paseoDeleted" | "partialDeletion" | "error"
>;

const JOB_STATES: ReadonlySet<string> = new Set(["purging", "completed", "cancelled", "failed"]);
const TARGET_STATES: ReadonlySet<string> = new Set(["pending", "purging", "settled"]);
const OUTCOME_STATES: ReadonlySet<string> = new Set([
  "deleted",
  "not_found",
  "not_archived",
  "provider_unsupported",
  "provider_shared",
  "provider_failed",
  "paseo_failed",
]);

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function validateIntent(value: unknown): ArchivedCleanupIntent {
  if (!value || typeof value !== "object") throw new Error("intent is not an object");
  const doc = value as Record<string, unknown>;
  if (doc.version !== ARCHIVED_CLEANUP_INTENT_VERSION) throw new Error("intent version is not 1");
  if (typeof doc.operationId !== "string" || doc.operationId.length === 0) throw new Error("invalid operationId");
  if (typeof doc.state !== "string" || !JOB_STATES.has(doc.state)) throw new Error("invalid job state");
  if (typeof doc.startedAt !== "string" || typeof doc.updatedAt !== "string") throw new Error("invalid timestamps");
  if (doc.finishedAt !== null && typeof doc.finishedAt !== "string") throw new Error("invalid finishedAt");
  if (!isNonNegativeInt(doc.total)) throw new Error("invalid total");
  if (!doc.progress || typeof doc.progress !== "object") throw new Error("invalid progress");
  const progress = doc.progress as Record<string, unknown>;
  for (const key of ["processed", "succeeded", "skipped", "failed"]) {
    if (!isNonNegativeInt(progress[key])) throw new Error(`invalid progress.${key}`);
  }
  if (!Array.isArray(doc.targets)) throw new Error("targets is not an array");
  if (doc.targets.length !== doc.total) throw new Error("targets length does not match total");
  for (const raw of doc.targets) {
    if (!raw || typeof raw !== "object") throw new Error("target is not an object");
    const target = raw as Record<string, unknown>;
    if (typeof target.agentId !== "string" || target.agentId.length === 0) throw new Error("invalid target agentId");
    if (target.provider !== null && typeof target.provider !== "string") throw new Error("invalid target provider");
    if (target.nativeSessionId !== null && typeof target.nativeSessionId !== "string") {
      throw new Error("invalid target nativeSessionId");
    }
    if (target.hasNativePersistence !== undefined && typeof target.hasNativePersistence !== "boolean") {
      throw new Error("invalid target hasNativePersistence");
    }
    if (typeof target.state !== "string" || !TARGET_STATES.has(target.state)) {
      throw new Error("invalid target state");
    }
    if (target.outcome !== null && (typeof target.outcome !== "string" || !OUTCOME_STATES.has(target.outcome))) {
      throw new Error("invalid target outcome");
    }
    for (const key of ["providerDeleted", "paseoDeleted", "partialDeletion"]) {
      if (typeof target[key] !== "boolean") throw new Error(`invalid target ${key}`);
    }
    if (target.error !== null && typeof target.error !== "string") throw new Error("invalid target error");
    if (typeof target.updatedAt !== "string") throw new Error("invalid target updatedAt");
  }
  return doc as unknown as ArchivedCleanupIntent;
}

export class ArchivedCleanupIntentJournal {
  filePath: string;
  now: () => Date;
  log: { warn: (...args: unknown[]) => void };
  private state: ArchivedCleanupIntent | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ArchivedCleanupIntentJournalOptions) {
    this.filePath = options.filePath;
    this.now = options.now ?? (() => new Date());
    this.log = options.logger ?? console;
  }

  private enqueueTask<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => task());
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async persistFile(next: ArchivedCleanupIntent): Promise<void> {
    // R137 r3 reliability: the journal is rewritten several times per target
    // (beginJob/markStarted/result/finish) while observation/tests may be
    // reading it. Windows can surface short-lived EPERM/EBUSY on the atomic
    // rename under concurrent readers/AV scans, so give this durable write a
    // slightly wider bounded retry window than the utility default.
    await writeFileAtomic(this.filePath, `${JSON.stringify(next, null, 2)}\n`, {
      attempts: 10,
      baseDelayMs: 20,
    });
  }

  /** Persist the initial `purging` intent before any irreversible target starts. */
  beginJob(input: BeginArchivedCleanupJobInput): Promise<void> {
    return this.enqueueTask(async () => {
      if (!input.operationId) throw new Error("operationId is required");
      const nowIso = this.now().toISOString();
      const targets: ArchivedCleanupIntentTarget[] = input.targets.map((target) => ({
        agentId: target.agentId,
        provider: target.provider,
        nativeSessionId: target.nativeSessionId,
        hasNativePersistence: target.hasNativePersistence === true,
        state: "pending",
        outcome: null,
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        error: null,
        updatedAt: nowIso,
      }));
      const next: ArchivedCleanupIntent = {
        version: ARCHIVED_CLEANUP_INTENT_VERSION,
        operationId: input.operationId,
        state: "purging",
        startedAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null,
        total: targets.length,
        progress: { processed: 0, succeeded: 0, skipped: 0, failed: 0 },
        targets,
      };
      await this.persistFile(next);
      this.state = next;
    });
  }

  private activeState(): ArchivedCleanupIntent {
    if (!this.state || this.state.state !== "purging") {
      throw new Error("archived cleanup intent is not active");
    }
    return this.state;
  }

  private findTarget(intent: ArchivedCleanupIntent, agentId: string): ArchivedCleanupIntentTarget {
    const target = intent.targets.find((item) => item.agentId === agentId);
    if (!target) throw new Error(`archived cleanup intent target not found: ${agentId}`);
    return target;
  }

  /** Persist one target as `purging` immediately before the engine may purge. */
  markTargetStarted(agentId: string): Promise<void> {
    return this.enqueueTask(async () => {
      const current = this.activeState();
      const existing = this.findTarget(current, agentId);
      if (existing.state !== "pending") return;
      const next = structuredClone(current);
      const target = this.findTarget(next, agentId);
      const nowIso = this.now().toISOString();
      target.state = "purging";
      target.updatedAt = nowIso;
      next.updatedAt = nowIso;
      await this.persistFile(next);
      this.state = next;
    });
  }

  /** Persist one settled target outcome + progress counters. */
  recordTargetResult(result: ArchivedCleanupSettledResult): Promise<void> {
    return this.enqueueTask(async () => {
      const current = this.activeState();
      const existing = this.findTarget(current, result.agentId);
      if (existing.state === "settled") return;
      const next = structuredClone(current);
      const target = this.findTarget(next, result.agentId);
      const nowIso = this.now().toISOString();
      target.state = "settled";
      target.outcome = result.status;
      target.providerDeleted = result.providerDeleted === true;
      target.paseoDeleted = result.paseoDeleted === true;
      target.partialDeletion = result.partialDeletion === true;
      target.error = result.error == null ? null : sanitizeErrorForLog(String(result.error), 500);
      target.updatedAt = nowIso;
      next.progress.processed += 1;
      if (result.status === "deleted") next.progress.succeeded += 1;
      else if (result.status === "not_found") next.progress.skipped += 1;
      else next.progress.failed += 1;
      next.updatedAt = nowIso;
      await this.persistFile(next);
      this.state = next;
    });
  }

  /**
   * Archive the intent in a terminal state after normal in-process settlement
   * (completed / cancelled / failed). A terminal file is never reported as an
   * interrupted `purging` job on the next restart.
   */
  finishJob(state: "completed" | "cancelled" | "failed"): Promise<void> {
    return this.enqueueTask(async () => {
      const current = this.activeState();
      const next = structuredClone(current);
      const nowIso = this.now().toISOString();
      next.state = state;
      next.finishedAt = nowIso;
      next.updatedAt = nowIso;
      await this.persistFile(next);
      this.state = next;
    });
  }

  /**
   * Read-only load for startup recovery/reconciliation. A valid file is never
   * rewritten here. Missing file → clean none. Corrupt file → byte-exact
   * backup + warning, original quarantined (removed after the backup) so the
   * next startup does not loop on it.
   */
  loadRecovery(): Promise<ArchivedCleanupIntentRecovery> {
    return this.enqueueTask(async () => {
      let rawBytes: Buffer;
      try {
        rawBytes = await readFile(this.filePath);
      } catch (error) {
        if (errnoCode(error) === "ENOENT") {
          return { interrupted: false, intent: null, warnings: [], corruptBackupPath: null };
        }
        const notice = `archived cleanup intent unreadable (${errnoCode(error) ?? "unknown"}); leaving it untouched`;
        this.log.warn(`[archived-session-cleanup] ${notice}`);
        return { interrupted: false, intent: null, warnings: [notice], corruptBackupPath: null };
      }
      let intent: ArchivedCleanupIntent;
      try {
        intent = validateIntent(JSON.parse(rawBytes.toString("utf8")));
      } catch {
        const backupPath = await this.writeUniqueBackup(rawBytes);
        try {
          await rm(this.filePath, { force: true });
        } catch {
          // If removal fails the backup still exists; report both states.
        }
        const notice = `archived cleanup intent corrupt; isolated byte-exact backup ${path.basename(backupPath)}; ignoring it (no automatic deletion)`;
        this.log.warn(`[archived-session-cleanup] ${notice}`);
        return {
          interrupted: false,
          intent: null,
          warnings: [notice],
          corruptBackupPath: backupPath,
        };
      }
      return {
        interrupted: intent.state === "purging",
        intent,
        warnings: [],
        corruptBackupPath: null,
      };
    });
  }

  private async writeUniqueBackup(bytes: Buffer): Promise<string> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const stem = path.basename(this.filePath, path.extname(this.filePath));
    const ts = this.now().toISOString().replace(/[:.]/g, "-");
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const suffix = attempt === 0 ? "" : `-${attempt}`;
      const backupPath = path.join(path.dirname(this.filePath), `${stem}.corrupt-${ts}${suffix}.json`);
      try {
        await writeFile(backupPath, bytes, { flag: "wx" });
        return backupPath;
      } catch (error) {
        if (errnoCode(error) === "EEXIST") continue;
        throw error;
      }
    }
    throw new Error("could not allocate unique archived cleanup intent backup path");
  }
}

/** Default journal path under `<PASEO_HOME>/plugin-data/archived-session-cleanup/`. */
export function defaultArchivedCleanupIntentPath(paseoHome: string = resolvePaseoHome()): string {
  return path.join(
    paseoHome,
    "plugin-data",
    "archived-session-cleanup",
    "archived-cleanup-intent.json",
  );
}

export function createArchivedCleanupIntentJournal(
  options: ArchivedCleanupIntentJournalOptions,
): ArchivedCleanupIntentJournal {
  return new ArchivedCleanupIntentJournal(options);
}
