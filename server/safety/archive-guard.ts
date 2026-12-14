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
 *     an empty result refuses the archive;
 *  3. a REAL-TIME full agent list from the gateway checks every same-host
 *     descendant's live status (fixes the old defect where only the target was
 *     refreshed while descendants were read from a stale cache);
 *  4. only then `ref.archive()`.
 */

import type { PaseoApi } from "@getpaseo/client";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

/**
 * Fail-closed status guard: ONLY explicitly `"idle"` or `"closed"` agents may
 * be archived. `"running"`, `"initializing"`, `"error"`, null/undefined and any
 * unknown status are protected.
 */
export function isProtectedFromAutoArchiveStatus(status: string | null | undefined): boolean {
  return status !== "idle" && status !== "closed";
}

export interface ArchiveSafetyInput {
  agentId: string;
  /** Freshest confirmed status of the target itself (null = unverified). */
  status: string | null | undefined;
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
 * Any unarchived descendant whose runtime status is protected blocks archiving
 * the root. Archived descendants do not block, but their subtrees are still
 * traversed so a live grandchild under an archived child is still seen.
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
      if (!child.archivedAt && isProtectedFromAutoArchiveStatus(child.status)) {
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
          error,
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
      // Real-time full list: every same-host descendant is checked against its
      // LIVE status, never a stale cache.
      const agents = await gateway.listAgents(paseo);
      const decision = evaluateArchiveSafety({ agentId, status, agents });
      if (!decision.safe) {
        log.warn("[archive-guard] skipping archive", agentId, decision.reason);
        return { status: "skipped", reason: decision.reason ?? "unsafe" };
      }
      await ref.archive();
      return { status: "archived" };
    } finally {
      inFlight.delete(agentId);
    }
  }

  return { archiveAgentSafely };
}