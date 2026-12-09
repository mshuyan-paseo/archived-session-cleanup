/**
 * Task K module B: reclaim cross-host children when a LOCAL parent is archived.
 *
 * Paseo core's archive cascade only reaches children on the same daemon. For
 * every registered ONLINE remote host this module lists the unarchived agents
 * whose labels point at the archived local parent
 * (`paseo.parent-server-id === self && paseo.parent-agent-id === parent`) and
 * archives each hit through the SAME fail-closed guard used by manual repair
 * (`archiveAgentSafely`: live ref.refresh + protected-status refusal +
 * real-time descendant protection), executed against the REMOTE host API.
 *
 * Boundaries (dispatch TASK-K):
 *  - the ONLY trigger is "local parent became archived" (observer transition);
 *    a child finishing a turn never triggers archiving;
 *  - grandchildren are not recursed here: once a child is archived, the plugin
 *    on the child's own host observes that transition and reclaims ITS
 *    cross-host children (layer-by-layer natural recursion; assumes every host
 *    runs this version). Same-host descendants are covered by Paseo core's
 *    cascade and by the guard's descendant protection;
 *  - unreachable/offline hosts are recorded and skipped — one pass per event,
 *    no retry storms;
 *  - every outcome lands in the LOCAL audit-log.jsonl with the distinct
 *    `cross_host_reclaim` source;
 *  - the local serverId comes from the PUBLIC `hosts.list().self.serverId`
 *    contract (verified on daemon 0.20.2, evidence-K/probe-contracts.json).
 */

import type { PaseoApi } from "@getpaseo/client";

import { extractNativeSessionId } from "../adapters/registry";
import { errorMessage } from "../adapters/util";
import { appendDeletionAuditEntry, type DeletionAuditEntry } from "../audit/audit-log";
import { PARENT_AGENT_LABEL, PARENT_SERVER_LABEL } from "../audit/cross-host-children";
import type { PaseoGateway } from "../paseo/gateway";
import type { ArchiveGuard, SafeArchiveOutcome } from "../safety/archive-guard";
import { assertSafeId } from "../safe-id";

export interface CrossHostReclaimDependencies {
  /** Local PaseoApi for hosts.list / hosts.client (gateway background API). */
  getLocalApi: () => Promise<PaseoApi>;
  gateway: PaseoGateway;
  guard: ArchiveGuard;
  /** Audit sink override for tests; defaults to the persistent audit log. */
  appendAudit?: (entry: DeletionAuditEntry) => Promise<void>;
  paseoHome?: string;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
}

export interface CrossHostReclaimChildResult {
  serverId: string;
  hostLabel: string | null;
  agentId: string;
  outcome: SafeArchiveOutcome;
}

export interface CrossHostReclaimResult {
  parentAgentId: string;
  selfServerId: string | null;
  hostsChecked: number;
  hostsSkipped: { serverId: string | null; label: string | null; reason: string }[];
  children: CrossHostReclaimChildResult[];
  warnings: string[];
}

export interface CrossHostReclaimer {
  reclaimChildrenOfArchivedParent(parentAgentId: string): Promise<CrossHostReclaimResult>;
}

export function createCrossHostReclaimer(
  dependencies: CrossHostReclaimDependencies,
): CrossHostReclaimer {
  const log = dependencies.logger ?? console;
  const now = dependencies.now ?? (() => new Date());
  const appendAudit =
    dependencies.appendAudit ??
    ((entry: DeletionAuditEntry) =>
      appendDeletionAuditEntry(entry, { paseoHome: dependencies.paseoHome }));

  async function audit(
    entry: Omit<DeletionAuditEntry, "timestamp" | "source">,
  ): Promise<void> {
    try {
      await appendAudit({
        timestamp: now().toISOString(),
        source: "cross_host_reclaim",
        ...entry,
      });
    } catch (error) {
      log.warn("[cross-host-reclaim] audit log write failed", error);
    }
  }

  async function reclaimChildrenOfArchivedParent(
    parentAgentId: string,
  ): Promise<CrossHostReclaimResult> {
    const result: CrossHostReclaimResult = {
      parentAgentId,
      selfServerId: null,
      hostsChecked: 0,
      hostsSkipped: [],
      children: [],
      warnings: [],
    };
    const parentId = assertSafeId(parentAgentId, "Paseo parent agent");

    let api: PaseoApi;
    let directory;
    try {
      api = await dependencies.getLocalApi();
      directory = await api.hosts.list();
    } catch (error) {
      // Local API/directory unavailable: record and stop this pass. The
      // consistency audit's crossHostOrphanChildren category is the fallback.
      result.warnings.push(
        `local hosts directory unavailable: ${errorMessage(error, "unknown error")}; reclaim skipped`,
      );
      return result;
    }
    const selfServerId = directory.self.serverId;
    result.selfServerId = selfServerId;

    for (const host of directory.hosts) {
      if (!host.serverId || host.serverId === selfServerId) continue;
      if (!host.enabled || host.status !== "online") {
        result.hostsSkipped.push({
          serverId: host.serverId,
          label: host.label ?? null,
          reason: !host.enabled ? "host disabled" : `host status "${host.status}"`,
        });
        continue;
      }
      let remoteApi: PaseoApi | null = null;
      try {
        remoteApi = await api.hosts.client(host.serverId);
      } catch (error) {
        result.hostsChecked += 1;
        const message = `host ${host.label ?? host.serverId} unreachable: ${errorMessage(error, "unknown error")}`;
        result.warnings.push(message);
        result.hostsSkipped.push({
          serverId: host.serverId,
          label: host.label ?? null,
          reason: message,
        });
        continue;
      }
      result.hostsChecked += 1;
      try {
        const agents = await dependencies.gateway.listAgents(remoteApi);
        const hits = agents.filter(
          (agent) =>
            !agent.archivedAt &&
            agent.labels?.[PARENT_SERVER_LABEL] === selfServerId &&
            agent.labels?.[PARENT_AGENT_LABEL] === parentId,
        );
        for (const child of hits) {
          // Same fail-closed guard as manual repair, against the REMOTE API:
          // live refresh, idle/closed only, real-time descendant protection.
          const outcome = await dependencies.guard.archiveAgentSafely({
            paseo: remoteApi,
            gateway: dependencies.gateway,
            agentId: child.id,
          });
          result.children.push({
            serverId: host.serverId,
            hostLabel: host.label ?? null,
            agentId: child.id,
            outcome,
          });
          await audit({
            category: "crossHostOrphanChildren",
            targetId: child.id,
            provider: child.provider,
            nativeSessionId: extractNativeSessionId(child),
            status: outcome.status === "archived" ? "repaired" : "skipped",
            error: outcome.status === "skipped" ? outcome.reason : null,
          });
        }
      } catch (error) {
        result.warnings.push(
          `host ${host.label ?? host.serverId} child scan failed: ${errorMessage(error, "unknown error")}`,
        );
      } finally {
        await remoteApi.dispose().catch(() => {});
      }
    }
    return result;
  }

  return { reclaimChildrenOfArchivedParent };
}