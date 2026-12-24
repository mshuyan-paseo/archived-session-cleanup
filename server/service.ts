/**
 * Archived-session RPC services (dispatch 232-B / 229-5).
 *
 * The scheduler keeps the proven Fix-ASC-Speedup shape — input-order results,
 * immediate per-item audit/progress, a wall-clock budget, bounded concurrency
 * for independent file-based providers and a serial lane for external CLI
 * providers — but it no longer owns ANY irreversible decision:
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

import type { CleanupResult, OperationProgress } from "../shared/contracts";
import { extractNativeSessionId, resolveProviderFamily } from "./adapters/registry";
import { sanitizeDisplayError, sanitizeDisplayText } from "../shared/sanitize";
import type { ArchivedAgentRecord } from "./cleanup";
import { createLiveListReader, type LiveListGuard } from "./live-list";
import type { PaseoGateway } from "./paseo/gateway";
import type { CleanupOptions, RecordEngine } from "./cleanup/record-engine";
import type { ArchivedRecord, RecordReceipt } from "./cleanup/types";
import { toEngineArchivedRecord } from "./cleanup/runtime";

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

/** Wall-clock budget of ONE synchronous cleanup batch (host RPC cap 30s). */
export const DEFAULT_CLEANUP_BUDGET_MS = 20_000;

/** Bounded concurrency for independent file-based / no-persistence targets. */
export const CLEANUP_CONCURRENCY = 4;

/**
 * Antigravity request grouping size for the synchronous scheduler (25 ids).
 * The engine's cleanupArchivedBatch only walks the slice; every target still
 * runs its own inspect → guards → commitGate → purge → fresh inspect with its
 * own official CLI invocation. R86: there is no coalesced CLI batch anymore.
 */
const ANTIGRAVITY_BATCH_SIZE = 25;

export interface CleanupBatchOutcome {
  /** Completed part of the batch (including instant not_found/not_archived). */
  results: CleanupResult[];
  /** True when the time budget / cancellation stopped before the last item. */
  truncated: boolean;
  /** Never-started ids, in input order; empty when the batch completed. */
  remainingIds: string[];
}

/** The subset of the RecordEngine the cleanup scheduler is allowed to call. */
export type CleanupEnginePort = Pick<RecordEngine, "cleanupArchived"> &
  Partial<Pick<RecordEngine, "cleanupArchivedBatch">>;

export interface CleanupSessionsDependencies {
  gateway: PaseoGateway;
  /** Engine built for this task; owns every irreversible step. */
  engine: CleanupEnginePort;
  /** Injectable batch time budget; defaults to 20s. */
  budgetMs?: number;
  /** Injectable millisecond clock for deterministic budget tests. */
  now?: () => number;
  /** Cooperative cancellation for background operations. */
  signal?: AbortSignal;
  /** Live progress updates for background operations. */
  onProgress?: (update: Partial<OperationProgress>) => void;
  /** Immediate per-item settlement callback (audit + UI stream). */
  onResult?: (result: CleanupResult) => Promise<void> | void;
  /** Observation-sequence guard enabling the shared gated live-list reader. */
  liveListGuard?: LiveListGuard;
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
  return {
    agentId,
    status,
    providerDeleted: receipt.providerDeleted,
    paseoDeleted: receipt.paseoDeleted,
    error,
    provider,
    nativeSessionId,
    receipt,
  };
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  dependencies: CleanupSessionsDependencies,
): Promise<CleanupBatchOutcome> {
  const { gateway, engine } = dependencies;
  const budgetMs = dependencies.budgetMs ?? DEFAULT_CLEANUP_BUDGET_MS;
  const now = dependencies.now ?? (() => Date.now());
  const signal = dependencies.signal;
  const startedAt = now();
  dependencies.onProgress?.({ phase: "scanning", detail: "正在读取会话列表…" });
  // One gated live-list reader shared by every guard (cache hit while healthy
  // and quiescent; real fetch otherwise; own deletes forget in place).
  const reader = createLiveListReader(gateway, dependencies.liveListGuard, now);
  const records = await gateway.listLocalAgents();
  const total = agentIds.length;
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
  let truncatedAt = -1;

  const runOne = async (candidate: Candidate): Promise<void> => {
    const { index, original, record } = candidate;
    try {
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
        error: sanitizeDisplayError(error, "Failed to delete provider session"),
        provider: original.provider,
        nativeSessionId: extractNativeSessionId(original),
      });
    }
  };

  for (let index = 0; index < agentIds.length; index += 1) {
    // Cooperative cancellation / budget only stop STARTING new items; an item
    // already handed to the engine settles inside its own commitGate boundary.
    if (signal?.aborted) {
      truncatedAt = index;
      break;
    }
    if (index > 0 && now() - startedAt >= budgetMs) {
      truncatedAt = index;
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
    // provider database write-lock contention; preserves input order/budget.
    await runOne(candidate);
  }

  // Antigravity batch entry: every slice runs inside the engine, which owns
  // the read-only inspections, live guards, commitGate and per-target
  // settlement. Already-started slices always finish/settle.
  for (let start = 0; start < agCandidates.length; start += ANTIGRAVITY_BATCH_SIZE) {
    if (signal?.aborted) break;
    if ((processed > 0 || start > 0) && now() - startedAt >= budgetMs) break;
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

  await Promise.all(pending);

  const results: CleanupResult[] = [];
  const remainingIds: string[] = [];
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (slot) results.push(slot);
    else remainingIds.push(agentIds[index]!);
  }
  dependencies.onProgress?.({ phase: "finalizing" });
  const truncated = truncatedAt >= 0 || remainingIds.length > 0;
  return { results, truncated, remainingIds };
}

export type { CleanupOptions };
