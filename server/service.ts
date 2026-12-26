/**
 * Archived-session RPC services (dispatch 232-B / 229-5).
 *
 * The scheduler keeps the proven Fix-ASC-Speedup shape — input-order results,
 * immediate per-item audit/progress, bounded concurrency for independent
 * file-based providers and a serial lane for external CLI providers — and is
 * driven only by background operations (dispatch 240-J removed the legacy
 * synchronous cleanup RPC together with its wall-clock budget/truncation
 * semantics). It no longer owns ANY irreversible decision:
 *
 *   - every target is handed to the RecordEngine (`cleanupArchived` /
 *     `cleanupArchivedBatch`); the engine alone performs the read-only
 *     `inspect → guard → commitGate → purge → re-inspect → guard →
 *     commitGate(DELETE_PASEO)` flow;
 *   - the former scattered cancellation gate, Antigravity batch candidate
 *     re-verification/fallback bookkeeping, three-state provider facade and
 *     former direct per-provider cleanup orchestration is gone;
 *   - `onResult` still fires the moment each item settles with the legacy
 *     contract fields AND the authoritative engine `receipt`;
 *   - this plugin's own Paseo delete is bracketed by the observer's one-shot
 *     `markOwnDeletion` / `clearOwnDeletion` receipts (no suppression set).
 */

import type { PaseoApi } from "@getpaseo/client";

import type { CleanupResult, CleanupSummary, OperationProgress } from "../shared/contracts";
import { extractNativeSessionId, resolveProviderFamily } from "./adapters/registry";
import { sanitizeDisplayError, sanitizeDisplayText, sanitizeErrorForLog } from "../shared/sanitize";
import type { ArchivedAgentRecord } from "./cleanup";
import { createLiveListReader, type LiveListGuard } from "./live-list";
import type { PaseoGateway } from "./paseo/gateway";
import type { CleanupOptions, RecordEngine } from "./cleanup/record-engine";
import type { ArchivedRecord, RecordReceipt } from "./cleanup/types";
import type { ArchivedCleanupIntentJournal } from "./cleanup/archived-intent";
import { describeArchivedNativePersistence, toEngineArchivedRecord } from "./cleanup/runtime";

export async function listArchivedSessions(_paseo: PaseoApi, gateway: PaseoGateway) {
  const records = await gateway.listLocalAgents();
  return records
    .filter((record) => record.archivedAt)
    .sort((left, right) => String(right.archivedAt).localeCompare(String(left.archivedAt)))
    .map((record) => ({
      agentId: record.id,
      provider: record.provider,
      title: record.title ?? null,
      cwd: record.cwd,
      archivedAt: record.archivedAt!,
    }));
}

/** Bounded concurrency for independent file-based / no-persistence targets. */
export const CLEANUP_CONCURRENCY = 4;

/**
 * Antigravity request grouping size for the background scheduler (25 ids).
 * The engine's cleanupArchivedBatch only walks the slice; every target still
 * runs its own inspect → guards → commitGate → purge → fresh inspect with its
 * own official CLI invocation. R86: there is no coalesced CLI batch anymore.
 */
const ANTIGRAVITY_BATCH_SIZE = 25;

export interface CleanupBatchOutcome {
  /** Completed part of the batch (including instant not_found/not_archived). */
  results: CleanupResult[];
  /** R137 / ASC-1: operation-level summary including providerDeleted/partial facts. */
  summary: CleanupSummary;
}

/** The subset of the RecordEngine the cleanup scheduler is allowed to call. */
export type CleanupEnginePort = Pick<RecordEngine, "cleanupArchived"> &
  Partial<Pick<RecordEngine, "cleanupArchivedBatch">>;

export interface CleanupSessionsDependencies {
  gateway: PaseoGateway;
  /** Engine built for this task; owns every irreversible step. */
  engine: CleanupEnginePort;
  /** Cooperative cancellation for background operations. */
  signal?: AbortSignal;
  /** Live progress updates for background operations. */
  onProgress?: (update: Partial<OperationProgress>) => void;
  /** Immediate per-item settlement callback (audit + UI stream). */
  onResult?: (result: CleanupResult) => Promise<void> | void;
  /** Observation-sequence guard enabling the shared gated live-list reader. */
  liveListGuard?: LiveListGuard;
  /**
   * R137 / ASC-2: durable `purging` intent journal for archived cleanup jobs.
   * When supplied, the job is persisted before any target starts and updated
   * after each settlement; normal termination archives it as a terminal state.
   */
  intentJournal?: ArchivedCleanupIntentJournal;
  /** Operation id recorded in the durable intent (tests/traceability). */
  operationId?: string;
  /**
   * R137 / ASC-3: production wiring hook called once after the batch settles
   * (observer resurrection-dequeue convergence). A rejection is logged through
   * the sanitized funnel and never flips the settled cleanup outcome.
   */
  onBatchSettled?: () => void | Promise<void>;
}

/**
 * Project one authoritative engine receipt onto the legacy CleanupResult
 * fields (old clients) while carrying the receipt verbatim (new clients).
 */
export function cleanupResultFromReceipt(
  receipt: RecordReceipt,
  original: ArchivedAgentRecord | undefined,
): CleanupResult {
  const agentId = original?.id ?? receipt.targetId;
  const provider = original?.provider ?? null;
  const nativeSessionId = original ? extractNativeSessionId(original) : null;
  const error = receipt.error == null ? null : sanitizeDisplayText(receipt.error);
  let status: CleanupResult["status"];
  if (receipt.status === "deleted" && receipt.paseoDeleted) {
    status = "deleted";
  } else if (receipt.status === "needs_attention") {
    status = receipt.residues?.some((item) => item.category === "provider_unsupported")
      ? "provider_unsupported"
      : "provider_failed";
  } else if (receipt.status === "failed") {
    status = /^删除 Paseo 记录失败/.test(receipt.error ?? "") ? "paseo_failed" : "provider_failed";
  } else if (receipt.status === "cancelled") {
    status = "provider_failed";
  } else if (receipt.status === "skipped") {
    switch (receipt.reason) {
      case "not_found":
        status = "not_found";
        break;
      case "not_archived":
        status = "not_archived";
        break;
      case "provider_shared":
        status = "provider_shared";
        break;
      case "provider_unsupported":
        status = "provider_unsupported";
        break;
      default:
        status = receipt.residues?.some((item) => item.category === "provider_unsupported")
          ? "provider_unsupported"
          : "provider_failed";
    }
  } else {
    // reopened / verified_absent are residual states and cannot result from an
    // archived cleanup; keep a truthful failed projection if one ever appears.
    status = "provider_failed";
  }
  // R137 / ASC-1: partial deletion means the native provider data was
  // permanently deleted while this archived cleanup did not finish deleting
  // the Paseo record. Legacy receipts without the marker are derived strictly
  // for archived-cleanup results (a residual receipt carries a ledger ref).
  const partialDeletion =
    receipt.partialDeletion === true ||
    (receipt.providerDeleted &&
      !receipt.paseoDeleted &&
      receipt.ref === undefined &&
      receipt.status !== "deleted" &&
      receipt.status !== "verified_absent");
  return {
    agentId,
    status,
    providerDeleted: receipt.providerDeleted,
    paseoDeleted: receipt.paseoDeleted,
    partialDeletion,
    error,
    provider,
    nativeSessionId,
    receipt,
  };
}

/** R137 / ASC-1: aggregate deletion facts for a settled cleanup batch. */
export function summarizeCleanupResults(
  results: readonly CleanupResult[],
  submitted: number,
): CleanupSummary {
  const summary: CleanupSummary = {
    submitted,
    processed: results.length,
    deleted: 0,
    failed: 0,
    skipped: 0,
    providerDeletedCount: 0,
    paseoDeletedCount: 0,
    partialDeletionCount: 0,
    providerDeletedAgentIds: [],
    partialDeletionAgentIds: [],
  };
  for (const result of results) {
    if (result.status === "deleted") summary.deleted += 1;
    else if (result.status === "not_found") summary.skipped += 1;
    else summary.failed += 1;
    if (result.providerDeleted) {
      summary.providerDeletedCount += 1;
      summary.providerDeletedAgentIds.push(result.agentId);
    }
    if (result.paseoDeleted) summary.paseoDeletedCount += 1;
    if (result.partialDeletion === true) {
      summary.partialDeletionCount += 1;
      summary.partialDeletionAgentIds.push(result.agentId);
    }
  }
  return summary;
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  dependencies: CleanupSessionsDependencies,
): Promise<CleanupBatchOutcome> {
  const { gateway, engine } = dependencies;
  const signal = dependencies.signal;
  dependencies.onProgress?.({ phase: "scanning", detail: "正在读取会话列表…" });
  // One gated live-list reader shared by every guard (cache hit while healthy
  // and quiescent; real fetch otherwise; own deletes forget in place).
  const reader = createLiveListReader(gateway, dependencies.liveListGuard);
  const records = await gateway.listLocalAgents();
  const total = agentIds.length;
  const intentJournal = dependencies.intentJournal;
  if (intentJournal) {
    const targets = agentIds.map((agentId) => {
      const original = records.find((candidate) => candidate.id === agentId);
      if (!original) {
        return { agentId, provider: null, hasNativePersistence: false, nativeSessionId: null };
      }
      // R137 r3 / R137-2: same single authority as toEngineArchivedRecord().
      // persistence:null records (even with runtimeInfo.sessionId) NEVER
      // record a native id or a native-persistence claim in the journal.
      const native = describeArchivedNativePersistence(original);
      return {
        agentId,
        provider: original.provider,
        hasNativePersistence: native.hasNativePersistence,
        nativeSessionId: native.nativeSessionId,
      };
    });
    const operationId =
      dependencies.operationId ??
      `cleanup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      await intentJournal.beginJob({ operationId, targets });
    } catch (error) {
      // Fail closed: without a durable purging intent no provider purge starts.
      throw new Error(
        `持久化清理意图失败，已中止清理: ${sanitizeDisplayError(error, "清理意图写入失败")}`,
      );
    }
  }
  let processed = 0;
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  dependencies.onProgress?.({
    phase: "running",
    total,
    processed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    detail: null,
  });

  const slots: Array<CleanupResult | null> = agentIds.map(() => null);
  const settle = async (index: number, result: CleanupResult): Promise<void> => {
    // Exit-boundary structural guard: every non-null legacy error leaving the
    // service is redacted + capped regardless of which construction site made it.
    const safe: CleanupResult =
      result.error == null ? result : { ...result, error: sanitizeDisplayText(result.error) };
    if (slots[index] !== null) return;
    if (intentJournal) {
      try {
        await intentJournal.recordTargetResult(safe);
      } catch (error) {
        // The irreversible work already happened; keep the truthful in-memory
        // result and let read-only restart reconciliation inspect the leftover
        // purging intent instead of pretending nothing happened.
        console.warn(
          "[archived-session-cleanup] failed to persist archived cleanup target result",
          safe.agentId,
          sanitizeErrorForLog(error),
        );
      }
    }
    slots[index] = safe;
    await dependencies.onResult?.(safe);
    processed += 1;
    if (safe.status === "deleted") succeeded += 1;
    else if (safe.status === "not_found") skipped += 1;
    else failed += 1;
    dependencies.onProgress?.({
      processed,
      succeeded,
      skipped,
      failed,
      detail: `已处理 ${processed} / ${total} 项`,
    });
  };

  const notFound = (agentId: string): CleanupResult => ({
    agentId,
    status: "not_found",
    providerDeleted: false,
    paseoDeleted: false,
    partialDeletion: false,
    error: null,
    provider: null,
    nativeSessionId: null,
  });

  // Bounded-concurrency pool for independent engine tasks.
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < CLEANUP_CONCURRENCY) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  const release = (): void => {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  };
  const pending: Array<Promise<void>> = [];
  const spawn = (task: () => Promise<void>): void => {
    pending.push(
      (async () => {
        await acquire();
        try {
          await task();
        } finally {
          release();
        }
      })(),
    );
  };

  type Candidate = { index: number; original: ArchivedAgentRecord; record: ArchivedRecord };
  const agCandidates: Candidate[] = [];

  const markStarted = async (agentId: string): Promise<boolean> => {
    if (!intentJournal) return true;
    try {
      await intentJournal.markTargetStarted(agentId);
      return true;
    } catch (error) {
      console.warn(
        "[archived-session-cleanup] failed to persist cleanup target purging intent; refusing to start this target",
        agentId,
        sanitizeErrorForLog(error),
      );
      return false;
    }
  };

  const intentFailureResult = (original: ArchivedAgentRecord): CleanupResult => ({
    agentId: original.id,
    status: "provider_failed",
    providerDeleted: false,
    paseoDeleted: false,
    partialDeletion: false,
    error: "无法持久化清理意图，未执行此目标的清理",
    provider: original.provider,
    nativeSessionId: extractNativeSessionId(original),
  });

  const runOne = async (candidate: Candidate): Promise<void> => {
    const { index, original, record } = candidate;
    try {
      if (!(await markStarted(original.id))) {
        await settle(index, intentFailureResult(original));
        return;
      }
      const receipt = await engine.cleanupArchived(record, { signal });
      if (receipt.paseoDeleted) reader.forget(original.id);
      await settle(index, cleanupResultFromReceipt(receipt, original));
    } catch (error) {
      // The engine contains provider/ledger failures in receipts; this is only
      // a defensive exit boundary for an unexpected engine defect.
      await settle(index, {
        agentId: original.id,
        status: "provider_failed",
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        error: sanitizeDisplayError(error, "Failed to delete provider session"),
        provider: original.provider,
        nativeSessionId: extractNativeSessionId(original),
      });
    }
  };

  for (let index = 0; index < agentIds.length; index += 1) {
    // Cooperative cancellation only stops STARTING new items; an item already
    // handed to the engine settles inside its own commitGate boundary.
    if (signal?.aborted) {
      break;
    }
    const agentId = agentIds[index]!;
    const original = records.find((candidate) => candidate.id === agentId);
    if (!original) {
      await settle(index, notFound(agentId));
      continue;
    }
    if (!original.archivedAt) {
      await settle(index, {
        agentId,
        status: "not_archived",
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        error: null,
        provider: original.provider,
        nativeSessionId: extractNativeSessionId(original),
      });
      continue;
    }
    const candidate: Candidate = {
      index,
      original,
      record: toEngineArchivedRecord(original),
    };
    const family = resolveProviderFamily(original.provider);

    if (!original.persistence) {
      // No native persistence: the engine's second guard + DELETE_PASEO gate
      // still run the full live re-check before the Paseo record is removed.
      spawn(async () => {
        if (signal?.aborted) return;
        await runOne(candidate);
      });
      continue;
    }

    if (family === "antigravity") {
      // Antigravity goes through the engine's batch entry (slice size 25).
      agCandidates.push(candidate);
      continue;
    }

    if (family === "dsh" || family === "claude") {
      spawn(async () => {
        if (signal?.aborted) return;
        await runOne(candidate);
      });
      continue;
    }

    // External CLI (codex / opencode / unknown): single-lane serial to avoid
    // provider database write-lock contention; preserves input order.
    await runOne(candidate);
  }

  // Antigravity batch entry: every slice runs inside the engine, which owns
  // the read-only inspections, live guards, commitGate and per-target
  // settlement. Already-started slices always finish/settle.
  for (let start = 0; start < agCandidates.length; start += ANTIGRAVITY_BATCH_SIZE) {
    if (signal?.aborted) break;
    const slice = agCandidates.slice(start, start + ANTIGRAVITY_BATCH_SIZE);
    let cursor = 0;
    const onReceipt = async (receipt: RecordReceipt, record: ArchivedRecord): Promise<void> => {
      const candidate =
        slice.find((entry) => entry.record.id === record.id) ?? slice[cursor];
      cursor += 1;
      if (!candidate) return;
      if (receipt.paseoDeleted) reader.forget(candidate.original.id);
      await settle(candidate.index, cleanupResultFromReceipt(receipt, candidate.original));
    };
    if (typeof engine.cleanupArchivedBatch === "function") {
      try {
        await engine.cleanupArchivedBatch(
          slice.map((entry) => entry.record),
          {
            signal,
            onReceipt,
            beforeRecord: async (record) => {
              const candidate = slice.find((entry) => entry.record.id === record.id);
              if (!candidate || slots[candidate.index] !== null) return false;
              if (!(await markStarted(candidate.original.id))) {
                await settle(candidate.index, intentFailureResult(candidate.original));
                return false;
              }
              return true;
            },
          },
        );
      } catch (error) {
        for (const candidate of slice) {
          if (slots[candidate.index] !== null) continue;
          await settle(candidate.index, {
            agentId: candidate.original.id,
            status: "provider_failed",
            providerDeleted: false,
            paseoDeleted: false,
            partialDeletion: false,
            error: sanitizeDisplayError(error, "Failed to delete provider session"),
            provider: candidate.original.provider,
            nativeSessionId: extractNativeSessionId(candidate.original),
          });
        }
      }
    } else {
      for (const candidate of slice) {
        if (signal?.aborted) break;
        if (slots[candidate.index] !== null) continue;
        await runOne(candidate);
      }
    }
  }

  let terminalState: "completed" | "cancelled" | "failed" = "failed";
  try {
    await Promise.all(pending);

    const results: CleanupResult[] = [];
    for (let index = 0; index < slots.length; index += 1) {
      const slot = slots[index];
      if (slot) results.push(slot);
    }
    const summary = summarizeCleanupResults(results, total);
    dependencies.onProgress?.({ phase: "finalizing" });
    terminalState = signal?.aborted ? "cancelled" : "completed";
    if (dependencies.onBatchSettled) {
      try {
        await dependencies.onBatchSettled();
      } catch (error) {
        // Convergence is best-effort and must never flip a settled cleanup
        // into a failure; raw error text (credentials/paths) never reaches logs.
        console.warn(
          "[archived-session-cleanup] onBatchSettled hook failed",
          sanitizeErrorForLog(error),
        );
      }
    }
    return { results, summary };
  } finally {
    if (intentJournal) {
      try {
        await intentJournal.finishJob(terminalState);
      } catch (error) {
        console.warn(
          "[archived-session-cleanup] failed to archive archived cleanup intent; it stays recoverable as purging on restart",
          sanitizeErrorForLog(error),
        );
      }
    }
  }
}

export type { CleanupOptions };
