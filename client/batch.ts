/**
 * Client-side serial batching for the still-registered legacy synchronous
 * consistency-repair RPC.
 *
 * Fix-ASC-Timeout note: audit/repair/cleanup all go through the server-side
 * single-flight background operations (op.start/op.status/op.cancel), which
 * submit the WHOLE selection at once and are not bound by the host's 30s RPC
 * timeout. Dispatch 240-J removed the legacy synchronous cleanup RPC and with
 * it `callInBatches` (the only helper that consumed `truncated` /
 * `remainingIds`). `submitInBatches` remains exported for any legacy caller of
 * the synchronous repair RPC, which is still part of the contract.
 */

import { MAX_BATCH_SIZE } from "../shared/contracts";

/**
 * P2-C: the client submits safe SMALL batches to the legacy synchronous repair
 * RPC (the server keeps its hard MAX_BATCH_SIZE=200 input cap).
 */
export const CLIENT_BATCH_SIZE = 25;

/**
 * Serial bounded batches for RPCs WITHOUT truncation semantics (the repair
 * RPC): every batch is submitted with at most `batchSize` ids (always clamped
 * to the server's hard MAX_BATCH_SIZE input cap) and all results are
 * aggregated in submission order. `onBatch` observes each completed batch so
 * a caller can render partial progress even when a later batch throws —
 * earlier batches were already applied server-side and must not be lost.
 */
export async function submitInBatches<TResult>(
  submit: (batch: string[]) => Promise<{ results: TResult[] }>,
  ids: string[],
  onBatch?: (results: TResult[]) => void,
  batchSize: number = CLIENT_BATCH_SIZE,
  targetIdOf?: (result: TResult) => string,
): Promise<TResult[]> {
  const size = Math.max(1, Math.min(Math.floor(batchSize), MAX_BATCH_SIZE));
  const results: TResult[] = [];
  for (let start = 0; start < ids.length; start += size) {
    const batch = ids.slice(start, start + size);
    const response = await submit(batch);
    // A2-ASC-1: the repair RPC returns a result for EVERY snapshot target in the
    // category — repaired/failed for this batch's confirmTargetIds, plus
    // "Not in confirmTargetIds; skipped" for every other target. When `targetIdOf`
    // is supplied, keep only this batch's targets so multi-batch aggregation is
    // exactly N results and a partial failure never carries other batches'
    // spurious skipped rows into `onBatch` / the rendered summary.
    const batchSet = new Set(batch);
    const batchResults = targetIdOf
      ? response.results.filter((result) => batchSet.has(targetIdOf(result)))
      : response.results;
    results.push(...batchResults);
    onBatch?.(batchResults);
  }
  return results;
}
