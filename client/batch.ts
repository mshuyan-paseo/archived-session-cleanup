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
 */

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
