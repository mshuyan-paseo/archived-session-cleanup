/**
 * Fix-ASC-Speedup §3: observation-sequence-gated live agent list reuse.
 *
 * A 119-item hard-delete batch formerly issued 119 full paginated
 * `gateway.listLocalAgents` RPCs (one per pre-delete live re-check). When the
 * gateway observation stream is HEALTHY and no sharing-relevant mutation has
 * happened within a short TTL, the live full list is provably unchanged and
 * can be reused across items, collapsing those reads to 1–2 real fetches.
 *
 * Safety model (fail-closed):
 *  - the FIRST read of a task always real-fetches;
 *  - a later read reuses the cache ONLY while `guard.isHealthy()` is true,
 *    `guard.getMutationSeq()` still equals the sequence captured BEFORE the
 *    cached fetch, and the cache is younger than `maxAgeMs` (default 2000ms);
 *  - any session create/open/update, an observation error, or TTL expiry
 *    forces a fresh real fetch; a failed fetch propagates so the caller still
 *    refuses to delete (fail-closed);
 *  - `onDeleted` deliberately does NOT bump the sequence (the observer owns
 *    that rule): this plugin's own batch deletes remove ids from the cached
 *    list in place via `forget()`, so a cleanup never invalidates its own
 *    cache and degenerates back into per-item full fetches;
 *  - concurrent reads share ONE in-flight fetch (no burst of duplicate
 *    paginated requests during bounded-concurrency brain deletes).
 *
 * Without a `guard` (every legacy unit fixture) the reader real-fetches on
 * every call — 100% backward compatible.
 */

import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";

export interface LiveListGuard {
  /** Monotonic mutation sequence (create/open/update/snapshot only). */
  getMutationSeq(): number;
  /** True only while the observation stream is healthy. */
  isHealthy(): boolean;
  /** Cache TTL; defaults to 2000ms. */
  maxAgeMs?: number;
}

export const DEFAULT_LIVE_LIST_MAX_AGE_MS = 2_000;

export interface LiveListReader {
  /** The live full agent list, reusing the cache only while safe. */
  read(): Promise<PaseoAgentRecord[]>;
  /** Drop one id from the cached list after this plugin's own delete. */
  forget(agentId: string): void;
}

export function createLiveListReader(
  gateway: Pick<PaseoGateway, "listLocalAgents">,
  guard?: LiveListGuard,
  now: () => number = () => Date.now(),
): LiveListReader {
  let cache: { agents: PaseoAgentRecord[]; seq: number; fetchedAt: number } | null = null;
  let inflight: Promise<PaseoAgentRecord[]> | null = null;

  const reusable = (): boolean =>
    guard !== undefined &&
    cache !== null &&
    guard.isHealthy() &&
    guard.getMutationSeq() === cache.seq &&
    now() - cache.fetchedAt < (guard.maxAgeMs ?? DEFAULT_LIVE_LIST_MAX_AGE_MS);

  async function fetchFresh(): Promise<PaseoAgentRecord[]> {
    // Capture the sequence BEFORE the fetch: a mutation landing during the
    // fetch bumps the live sequence past the cached one, so the NEXT read
    // refetches instead of trusting a list that predates the mutation.
    const seqBefore = guard?.getMutationSeq() ?? 0;
    // G1-05: the local full list rides the opted-in managed connection so
    // projectless sharers are visible to every pre-delete re-check.
    const agents = await gateway.listLocalAgents();
    cache = { agents: [...agents], seq: seqBefore, fetchedAt: now() };
    return cache.agents;
  }

  return {
    read() {
      if (reusable()) return Promise.resolve(cache!.agents);
      // In-flight merge: concurrent callers share one paginated fetch.
      if (!inflight) {
        inflight = fetchFresh().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
    forget(agentId) {
      if (cache) {
        cache.agents = cache.agents.filter((agent) => agent.id !== agentId);
      }
    },
  };
}
