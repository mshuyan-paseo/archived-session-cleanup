/**
 * Archive safety guard (task G module 2).
 *
 * The former background lifecycle guard (auto-archive hooks + 60s reconcile)
 * was removed entirely: Paseo core natively archives workspace contents and
 * cascades child archives (with its own cross-workspace detach protection).
 * Since v0.6.0 this ONE fail-closed guard serves every archive the plugin
 * performs itself:
 *  - the user's explicit `orphanWorkspaceAgents` / `crossHostOrphanChildren`
 *    repair click in the audit panel (against the local API);
 *  - the automatic cross-host child reclaim triggered by the official
 *    `agent.archive.after` hook (against the REMOTE host API, see
 *    server/state/cross-host-reclaim.ts).
 * Every step fails closed:
 *
 *  1. in-flight reentrancy protection;
 *  2. live target status via the public `ref.refresh()` contract — a throw or
 *     an empty result refuses the archive; an already-archived target is
 *     skipped instead of archived a second time;
 *  3. a REAL-TIME full agent list from the gateway checks every same-host
 *     descendant's live status (fixes the old defect where only the target was
 *     refreshed while descendants were read from a stale cache);
 *     A2-ASC-4: a repair BATCH may pass ONE batch-prefetched real-time full
 *     list (`prefetchedAgents`) shared by every target instead of fetching per
 *     target; after each successful archive the guard marks that target
 *     archived in the shared local copy. CL-F11: before EVERY archive the
 *     guard also incrementally refreshes the target's shared-copy entry and
 *     each DIRECT descendant through the same read-only `ref.refresh()`
 *     contract, so a mid-batch idle→running (or running→idle) switch is never
 *     masked by the stale batch snapshot; a failed descendant refresh fails
 *     closed. The per-target refresh and the descendant protection are
 *     unchanged; without the parameter the guard keeps fetching its own
 *     real-time list per target (cross-host reclaim).
 *  4. the target and every unarchived descendant are also protected while
 *     waiting on / owning live background work (`waitingOn > 0` or
 *     `backgroundWork.count > 0`, fail-closed);
 *  5. only then `ref.archive()`.
 */

import type { PaseoApi } from "@getpaseo/client";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { sanitizeErrorForLog } from "../../shared/sanitize";

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

/**
 * Fail-closed status guard: ONLY explicitly `"idle"` or `"closed"` agents may
 * be archived. `"running"`, `"initializing"`, `"error"`, null/undefined and any
 * unknown status are protected.
 */
export function isProtectedFromAutoArchiveStatus(status: string | null | undefined): boolean {
  return status !== "idle" && status !== "closed";
}

/**
 * Fail-closed background-work guard: a session that is waiting on background
 * work (`waitingOn > 0`) or still owns live background items
 * (`backgroundWork.count > 0`) is protected even when its status reads
 * `"idle"` — archiving it would orphan the running shells/monitors.
 */
export function isProtectedBackgroundWork(input: {
  waitingOn?: number | null;
  backgroundWork?: { count: number } | null;
}): boolean {
  return (input.waitingOn ?? 0) > 0 || (input.backgroundWork?.count ?? 0) > 0;
}

export interface ArchiveSafetyInput {
  agentId: string;
  /** Freshest confirmed status of the target itself (null = unverified). */
  status: string | null | undefined;
  /** Freshest confirmed `waitingOn` of the target itself (from ref.refresh()). */
  waitingOn?: number | null;
  /** Freshest confirmed `backgroundWork` of the target itself. */
  backgroundWork?: { count: number } | null;
  /** Real-time full agent list (all statuses, archived included). */
  agents: readonly PaseoAgentRecord[];
}

export interface ArchiveSafetyDecision {
  safe: boolean;
  reason: string | null;
}

interface DescendantBlocker {
  agentId: string;
  status: string | null;
}

/**
 * Walk the full `paseo.parent-agent-id` descendant tree over the live list.
 * Any unarchived descendant whose runtime status is protected — or that is
 * waiting on / owning live background work — blocks archiving the root.
 * Archived descendants do not block, but their subtrees are still traversed
 * so a live grandchild under an archived child is still seen.
 */
function findProtectedDescendant(
  rootAgentId: string,
  agents: readonly PaseoAgentRecord[],
): DescendantBlocker | null {
  const childrenByParent = new Map<string, PaseoAgentRecord[]>();
  for (const agent of agents) {
    const parent = agent.labels?.[PARENT_AGENT_LABEL];
    if (!parent) continue;
    const siblings = childrenByParent.get(parent);
    if (siblings) siblings.push(agent);
    else childrenByParent.set(parent, [agent]);
  }
  const visited = new Set<string>([rootAgentId]);
  const queue: string[] = [rootAgentId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (
        !child.archivedAt &&
        (isProtectedFromAutoArchiveStatus(child.status) || isProtectedBackgroundWork(child))
      ) {
        return { agentId: child.id, status: child.status };
      }
      queue.push(child.id);
    }
  }
  return null;
}

/** Unified manual-repair archive safety contract (status + descendant guard). */
export function evaluateArchiveSafety(input: ArchiveSafetyInput): ArchiveSafetyDecision {
  if (isProtectedFromAutoArchiveStatus(input.status)) {
    return {
      safe: false,
      reason: `agent status "${input.status ?? "unknown"}" is protected from auto-archive`,
    };
  }
  if (isProtectedBackgroundWork(input)) {
    return {
      safe: false,
      reason: "agent is waiting on or owns live background work; protected from auto-archive",
    };
  }
  const blocker = findProtectedDescendant(input.agentId, input.agents);
  if (blocker) {
    return {
      safe: false,
      reason: `unarchived descendant ${blocker.agentId} has protected status "${blocker.status ?? "unknown"}"`,
    };
  }
  return { safe: true, reason: null };
}

/** Result of a guarded archive attempt; consumed by the reconciler. */
export type SafeArchiveOutcome =
  | { status: "archived" }
  | { status: "skipped"; reason: string };

export interface ArchiveGuardInput {
  paseo: PaseoApi;
  gateway: PaseoGateway;
  agentId: string;
  /**
   * Optional REAL-TIME full agent list copy (all statuses, archived included)
   * supplied by the caller so the guard need not fetch its own. 89-A R3-G1-04:
   * the repair batch passes a PER-TARGET shallow copy read through the
   * observation-sequence-gated live-list reader (cache hit when quiescent,
   * refetch on any mutation so descendants created mid-batch are present),
   * replacing the former one-time batch-shared array. The guard refreshes the
   * target's copy entry and every descendant in place and marks the target
   * `archivedAt` after a successful archive. Omitted by the cross-host
   * reclaimer, which keeps the original per-target live fetch.
   */
  prefetchedAgents?: PaseoAgentRecord[];
}

export interface ArchiveGuard {
  archiveAgentSafely(input: ArchiveGuardInput): Promise<SafeArchiveOutcome>;
}

export interface ArchiveGuardDependencies {
  logger?: { warn: (...args: unknown[]) => void };
}

export function createArchiveGuard(dependencies: ArchiveGuardDependencies = {}): ArchiveGuard {
  const log = dependencies.logger ?? console;
  const inFlight = new Set<string>();

  async function archiveAgentSafely({
    paseo,
    gateway,
    agentId,
    prefetchedAgents,
  }: ArchiveGuardInput): Promise<SafeArchiveOutcome> {
    if (inFlight.has(agentId)) {
      return { status: "skipped", reason: "archive already in flight" };
    }
    inFlight.add(agentId);
    try {
      const ref = paseo.agents.ref(agentId);
      let refreshed;
      try {
        refreshed = await ref.refresh();
      } catch (error) {
        log.warn(
          "[archive-guard] refresh failed; refusing archive (fail-closed)",
          agentId,
          sanitizeErrorForLog(error),
        );
        return { status: "skipped", reason: "refresh failed; current status unverified" };
      }
      const status = refreshed?.agent?.status ?? null;
      if (status == null) {
        log.warn(
          "[archive-guard] cannot confirm current status; refusing archive (fail-closed)",
          agentId,
        );
        return { status: "skipped", reason: "current status unverified" };
      }
      // Another client (or Paseo core's cascade) may have archived the target
      // between the repair preview and this call: never archive twice.
      if (refreshed?.agent?.archivedAt != null) {
        return { status: "skipped", reason: "already archived" };
      }
      // CL-F11 / dispatch 51-A G1-13 / 65-A R2-G1-03: keep the shared batch copy current for the target
      // itself and EVERY descendant (BFS, archived included) before the safety evaluation. The batch
      // snapshot can be up to a whole repair batch old; a descendant deep in the tree that started
      // running mid-batch must block its ancestor's archive, and one that finished must no longer block
      // it. An ARCHIVED descendant is refreshed too: it can be revived (unarchived by a prompt) and
      // start running mid-batch, and must then block — skipping it would let the ancestor archive while
      // a live child runs (the host cascade would then close that child's runtime). Read-only refresh
      // only — never reload(). Any refresh failure refuses the archive (fail-closed). The updated copy
      // is then judged by evaluateArchiveSafety below (refresh alone never decides).
      if (prefetchedAgents) {
        const localTarget = prefetchedAgents.find((agent) => agent.id === agentId);
        if (localTarget && refreshed?.agent) {
          localTarget.status = refreshed.agent.status;
          localTarget.waitingOn = refreshed.agent.waitingOn ?? null;
          localTarget.backgroundWork = refreshed.agent.backgroundWork ?? null;
        }
        const childrenByParent = new Map<string, PaseoAgentRecord[]>();
        for (const agent of prefetchedAgents) {
          const parent = agent.labels?.[PARENT_AGENT_LABEL];
          if (!parent) continue;
          const siblings = childrenByParent.get(parent);
          if (siblings) siblings.push(agent);
          else childrenByParent.set(parent, [agent]);
        }
        const visited = new Set<string>([agentId]);
        const queue: string[] = [agentId];
        while (queue.length > 0) {
          const current = queue.shift()!;
          for (const child of childrenByParent.get(current) ?? []) {
            if (visited.has(child.id)) continue;
            visited.add(child.id);
            queue.push(child.id);
            let childRefresh;
            try {
              childRefresh = await paseo.agents.ref(child.id).refresh();
            } catch (error) {
              log.warn(
                "[archive-guard] descendant refresh failed; refusing archive (fail-closed)",
                child.id,
                sanitizeErrorForLog(error),
              );
              return {
                status: "skipped",
                reason: `descendant ${child.id} refresh failed; live state unverified`,
              };
            }
            const freshChild = childRefresh?.agent;
            if (!freshChild) {
              // The descendant vanished (deleted externally): it can no longer block. Drop it from
              // the shared copy instead of keeping a ghost.
              const index = prefetchedAgents.indexOf(child);
              if (index >= 0) prefetchedAgents.splice(index, 1);
              continue;
            }
            child.status = freshChild.status;
            child.archivedAt = freshChild.archivedAt ?? null;
            child.waitingOn = freshChild.waitingOn ?? null;
            child.backgroundWork = freshChild.backgroundWork ?? null;
          }
        }
      }
      // Real-time full list: every same-host descendant is checked against its
      // LIVE status, never a stale cache. A repair batch supplies ONE
      // batch-prefetched real-time list (kept current by the guard itself
      // after every successful archive); without it the guard fetches its own
      // real-time list per target, and a fetch failure propagates (fail-closed).
      const agents = prefetchedAgents ?? (await gateway.listAgents(paseo));
      const decision = evaluateArchiveSafety({
        agentId,
        status,
        waitingOn: refreshed?.agent?.waitingOn ?? null,
        backgroundWork: refreshed?.agent?.backgroundWork ?? null,
        agents,
      });
      if (!decision.safe) {
        log.warn("[archive-guard] skipping archive", agentId, decision.reason);
        return { status: "skipped", reason: decision.reason ?? "unsafe" };
      }
      const archived = await ref.archive();
      if (prefetchedAgents) {
        // Keep the shared batch copy current: later targets' descendant
        // checks must see this target as archived, not as its stale snapshot.
        const local = prefetchedAgents.find((agent) => agent.id === agentId);
        if (local) local.archivedAt = archived.archivedAt;
      }
      return { status: "archived" };
    } finally {
      inFlight.delete(agentId);
    }
  }

  return { archiveAgentSafely };
}
