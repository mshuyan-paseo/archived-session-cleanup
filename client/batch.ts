/**
 * Client-side batching for the archived-session cleanup RPC.
 *
 * P2-C + A2-4.2: submit a long selection as successive bounded batches so no
 * single RPC exceeds the server's per-call cap (MAX_BATCH_SIZE=200) or its
 * time budget. Results are aggregated in selection order. When a batch reports
 * `truncated`, no further batches are started: the server's remainingIds plus
 * every never-sent id become the remainder (order preserved, disjoint by
 * construction). A batch failure propagates to the caller's error handling
 * (the daemon already applied earlier batches; the subsequent reload reflects
 * the real state).
 *
 * Fix-ASC-Timeout backward-compatibility note: the cleanup screen no longer
 * uses these helpers — audit/repair/cleanup now go through the server-side
 * single-flight background operations (op.start/op.status/op.cancel), which
 * submit the WHOLE selection at once and are not bound by the host's 30s RPC
 * timeout. The helpers and their unit tests are intentionally kept exported
 * for any legacy caller of the synchronous cleanup/repair RPCs (whose budgets
 * converge to 20s); they are not dead code.
 */

import { MAX_BATCH_SIZE } from "../shared/contracts";

/**
 * A2-4.2: the client submits safe SMALL batches (the server keeps its hard
 * MAX_BATCH_SIZE=200 input cap). Each RPC is additionally bounded by the
 * server's total time budget; a truncated response stops the run and hands
 * the never-started ids back to the user as a continuable remainder.
 */
export const CLIENT_BATCH_SIZE = 25;

export interface BatchResponse<TResult> {
  results: TResult[];
  truncated?: boolean;
  remainingIds?: string[];
}

export async function callInBatches<TResult>(
  rpc: (input: { agentIds: string[] }) => Promise<BatchResponse<TResult>>,
  agentIds: string[],
  onProgress?: (processed: number, total: number) => void,
): Promise<{ results: TResult[]; remainingIds: string[] }> {
  const results: TResult[] = [];
  const total = agentIds.length;
  for (let start = 0; start < total; start += CLIENT_BATCH_SIZE) {
    const batch = agentIds.slice(start, start + CLIENT_BATCH_SIZE);
    const response = await rpc({ agentIds: batch });
    results.push(...response.results);
    onProgress?.(results.length, total);
    if (response.truncated) {
      const remainingIds = [
        ...(response.remainingIds ?? []),
        ...agentIds.slice(start + CLIENT_BATCH_SIZE),
      ];
      return { results, remainingIds };
    }
  }
  return { results, remainingIds: [] };
}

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
