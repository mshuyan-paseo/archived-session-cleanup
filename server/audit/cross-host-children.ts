/**
 * Task K module C: cross-host orphan-child classification (read-only).
 *
 * Paseo core's archive cascade only reaches children on the SAME daemon.
 * Cross-host parent/child links live in the child's labels:
 * `paseo.parent-server-id` + `paseo.parent-agent-id`. This module inspects the
 * LOCAL unarchived agents whose parent server is another host and verifies the
 * parent through the public `hosts.client(parentServerId)` API:
 *
 *   parent archived or missing on its host  -> orphan (repairable);
 *   parent host unregistered/offline, or the
 *   client/list query failed                -> unverified (NOT repairable).
 *
 * Parent verification uses the FULL read-only agent list (includeArchived),
 * not a per-parent `ref.refresh()`/`ref.reload()`: one paginated list per parent
 * host classifies every child at once and keeps the audit zero-side-effect.
 * (`ref.refresh()` is itself read-only on 0.22.0 — it never unarchives;
 * `ref.reload()` is the call that can reopen a session and is never used here.)
 *
 * One hosts.client connection per parent host per run (cached), disposed after
 * use. Unreachable hosts are recorded once and skipped — no retry storms.
 */

import type { PaseoApi } from "@getpaseo/client";

import type { CrossHostOrphanChild } from "../../shared/contracts";
import { errorMessage } from "../adapters/util";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const PARENT_SERVER_LABEL = "paseo.parent-server-id";

export interface CrossHostChildrenDependencies {
  /** Local host API (hosts.list / hosts.client). */
  paseo: PaseoApi;
  gateway: PaseoGateway;
  /** Local full agent list from the shared audit snapshot. */
  agents: readonly PaseoAgentRecord[];
  /** Cooperative cancellation for the read-only audit (240-J-r3). */
  signal?: AbortSignal;
}

export interface CrossHostChildrenResult {
  items: CrossHostOrphanChild[];
  warnings: string[];
}

interface ParentHostCacheEntry {
  agents?: PaseoAgentRecord[];
  error?: string;
  /** The shared audit signal was aborted while this host was being queried. */
  aborted?: boolean;
}

export async function collectCrossHostOrphanChildren(
  dependencies: CrossHostChildrenDependencies,
): Promise<CrossHostChildrenResult> {
  const warnings: string[] = [];
  const signal = dependencies.signal;
  if (signal?.aborted) return { items: [], warnings };
  let directory;
  try {
    directory = await dependencies.paseo.hosts.list();
  } catch (error) {
    return {
      items: [],
      warnings: [
        `hosts directory unavailable: ${errorMessage(error, "unknown error")}; cross-host orphan check skipped`,
      ],
    };
  }
  if (signal?.aborted) return { items: [], warnings };
  const selfServerId = directory.self.serverId;

  const candidates = dependencies.agents.filter((agent) => {
    if (agent.archivedAt) return false;
    const parentServerId = agent.labels?.[PARENT_SERVER_LABEL];
    return Boolean(parentServerId) && parentServerId !== selfServerId;
  });
  if (candidates.length === 0) return { items: [], warnings };

  const hostByServerId = new Map(
    directory.hosts
      .filter((host) => host.serverId)
      .map((host) => [host.serverId as string, host]),
  );
  const parentCache = new Map<string, ParentHostCacheEntry>();
  const warnedHosts = new Set<string>();

  async function parentHostAgents(parentServerId: string): Promise<ParentHostCacheEntry> {
    const cached = parentCache.get(parentServerId);
    if (cached) return cached;
    if (signal?.aborted) return { aborted: true };
    let entry: ParentHostCacheEntry;
    let remoteApi: PaseoApi | null = null;
    try {
      remoteApi = await dependencies.paseo.hosts.client(parentServerId);
      if (signal?.aborted) return { aborted: true };
      const agents = await dependencies.gateway.listAgents(remoteApi);
      if (signal?.aborted) return { aborted: true };
      entry = { agents };
    } catch (error) {
      if (signal?.aborted) return { aborted: true };
      entry = { error: errorMessage(error, "unknown error") };
    } finally {
      if (remoteApi) await remoteApi.dispose().catch(() => {});
    }
    parentCache.set(parentServerId, entry);
    if (entry.error && !warnedHosts.has(parentServerId)) {
      warnedHosts.add(parentServerId);
      warnings.push(
        `parent host ${parentServerId} query failed: ${entry.error}; its children are unverified`,
      );
    }
    return entry;
  }

  const items: CrossHostOrphanChild[] = [];
  for (const child of candidates) {
    if (signal?.aborted) break;
    const parentServerId = child.labels![PARENT_SERVER_LABEL]!;
    const parentAgentId = child.labels?.[PARENT_AGENT_LABEL];
    const host = hostByServerId.get(parentServerId);
    const base = {
      agentId: child.id,
      provider: child.provider,
      title: child.title ?? null,
      parentAgentId: parentAgentId ?? "",
      parentServerId,
      parentHostLabel: host?.label ?? null,
    };
    if (!parentAgentId) {
      items.push({ ...base, classification: "unverified", reason: "parent_agent_id_missing" });
      continue;
    }
    if (!host) {
      items.push({ ...base, classification: "unverified", reason: "parent_host_unregistered" });
      continue;
    }
    if (!host.enabled || host.status !== "online") {
      items.push({ ...base, classification: "unverified", reason: "parent_host_offline" });
      continue;
    }
    const cached = await parentHostAgents(parentServerId);
    if (signal?.aborted || cached.aborted) break;
    if (cached.error || !cached.agents) {
      items.push({ ...base, classification: "unverified", reason: "parent_query_failed" });
      continue;
    }
    const parent = cached.agents.find((agent) => agent.id === parentAgentId);
    if (!parent) {
      items.push({ ...base, classification: "orphan", reason: "parent_missing" });
    } else if (parent.archivedAt) {
      items.push({ ...base, classification: "orphan", reason: "parent_archived" });
    }
    // A live unarchived parent means the child is NOT an orphan: no item.
  }
  return { items, warnings };
}
