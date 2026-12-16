/**
 * Archived-session RPC services (task G module 5).
 *
 * Every read goes through `gateway.listAgents(paseo)` (official SDK, full
 * pagination) — no direct disk reads. Deletion goes through
 * `gateway.deleteAgent`, which resolves only after the daemon's `agent_deleted`
 * ack, so the former 3s/100ms disk-polling existence check is gone. Provider
 * and native session ids are pre-extracted BEFORE deletion and carried in each
 * result for the audit log.
 *
 * v0.6.0: the unarchive (restore) flow was removed by decision (批注 5). The
 * plugin only deletes and archives; Paseo core owns unarchiving.
 */

import type { PaseoApi } from "@getpaseo/client";

import type { CleanupResult } from "../shared/contracts";
import { createClaudeProjectsIndex } from "./adapters/claude";
import { deleteProviderSession, extractNativeSessionId } from "./adapters/registry";
import { cleanupArchivedAgent, recheckLiveBeforeDelete, type ArchivedAgentRecord } from "./cleanup";
import type { PaseoGateway } from "./paseo/gateway";
import type { ProviderLaunchResolver } from "./provider-launch";

export async function listArchivedSessions(paseo: PaseoApi, gateway: PaseoGateway) {
  const records = await gateway.listAgents(paseo);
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

/**
 * A2-4.2: total wall-clock budget of ONE cleanup batch. The serial loop stops
 * starting new items once the budget is exhausted so a single RPC can never
 * become an unbounded mega-call (200 items x 30s provider CLI worst case).
 */
export const DEFAULT_CLEANUP_BUDGET_MS = 90_000;

export interface CleanupBatchOutcome {
  /** Completed part of the batch (including instant not_found/not_archived). */
  results: CleanupResult[];
  /** True when the time budget stopped the loop before the last item. */
  truncated: boolean;
  /** Never-started ids, in input order; empty when the batch completed. */
  remainingIds: string[];
}

export interface CleanupSessionsDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
  /** A2-4.2: injectable batch time budget; defaults to 90s. */
  budgetMs?: number;
  /** A2-4.2: injectable millisecond clock for deterministic budget tests. */
  now?: () => number;
  /** Injectable for tests; defaults to the adapter registry facade. */
  deleteProviderSession?: (
    record: ArchivedAgentRecord,
  ) => Promise<"deleted" | "missing" | "unsupported">;
  /**
   * Registered right before `gateway.deleteAgent` so the observer never
   * enqueues a residual for this plugin's own confirmed cleanup.
   */
  suppressAgentDeletion?: (agentId: string) => void;
  /**
   * Rolled back when `gateway.deleteAgent` fails: the record still exists, so
   * a later genuine external deletion must not be swallowed by a leaked marker.
   */
  unsuppressAgentDeletion?: (agentId: string) => void;
  /** Task K: Paseo-config executable resolution for provider CLI deletes. */
  launchResolver?: ProviderLaunchResolver;
  /**
   * G2-C: environment forwarded to provider deletion so the dsh adapter
   * resolves DSH_HOME like dsh-orchestrator. Injectable for tests; defaults
   * to process.env.
   */
  env?: NodeJS.ProcessEnv;
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  dependencies: CleanupSessionsDependencies,
): Promise<CleanupBatchOutcome> {
  const { paseo, gateway } = dependencies;
  const budgetMs = dependencies.budgetMs ?? DEFAULT_CLEANUP_BUDGET_MS;
  const now = dependencies.now ?? (() => Date.now());
  // One directory walk per batch for adapters that scan opaque directories.
  const claudeProjects = createClaudeProjectsIndex();
  const deleteProvider =
    dependencies.deleteProviderSession ??
    ((record: ArchivedAgentRecord) =>
      deleteProviderSession(record, {
        env: dependencies.env ?? process.env,
        launchResolver: dependencies.launchResolver,
        claudeProjects,
      }));
  const records = await gateway.listAgents(paseo);
  const results: CleanupResult[] = [];
  const startedAt = now();

  for (let index = 0; index < agentIds.length; index += 1) {
    // A2-4.2: budget gate BEFORE starting each next item. The first item is
    // always attempted (never swallowed), even with a zero budget.
    if (index > 0 && now() - startedAt >= budgetMs) {
      return { results, truncated: true, remainingIds: agentIds.slice(index) };
    }
    const agentId = agentIds[index]!;
    const record = records.find((candidate) => candidate.id === agentId);
    if (!record) {
      results.push({
        agentId,
        status: "not_found",
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
        provider: null,
        nativeSessionId: null,
      });
      continue;
    }
    if (!record.archivedAt) {
      results.push({
        agentId,
        status: "not_archived",
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
        provider: record.provider,
        nativeSessionId: extractNativeSessionId(record),
      });
      continue;
    }

    // CL-F1: the batch-head snapshot above only gates cheap early exits. The
    // irreversible delete itself is guarded by a per-item READ-ONLY live
    // re-check (ref.refresh() + real-time full list), so a mid-batch
    // unarchive or a newly appeared sharer fails closed instead of deleting
    // a live session's native data. The extra RPC cost stays bounded by the
    // same batch time budget.
    const recheck = await recheckLiveBeforeDelete({ paseo, gateway, record });
    if (!recheck.ok) {
      results.push(recheck.result);
      continue;
    }

    const result = await cleanupArchivedAgent({
      record: recheck.record,
      allRecords: recheck.allRecords,
      dependencies: {
        deleteProviderSession: deleteProvider,
        deletePaseoAgent: async (id) => {
          dependencies.suppressAgentDeletion?.(id);
          try {
            // Resolves after the daemon's agent_deleted ack; no disk polling.
            await gateway.deleteAgent(id);
          } catch (error) {
            // The delete failed and the record still exists: roll back the
            // suppression so a future real external deletion is not swallowed.
            dependencies.unsuppressAgentDeletion?.(id);
            throw error;
          }
        },
      },
    });
    results.push(result);
  }

  return { results, truncated: false, remainingIds: [] };
}
