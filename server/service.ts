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

import type { CleanupResult, OperationProgress } from "../shared/contracts";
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
 *
 * Fix-ASC-Timeout: Paseo 0.21.5 host (plugins/runtime.js REQUEST_TIMEOUT_MS =
 * 30_000) hard-caps every plugin RPC at 30 seconds and never cancels the plugin
 * side. The former 90_000 budget always outlived that cap; 20s leaves a 10s
 * margin for the opening list read, validation and transport so a direct
 * legacy caller never hits the host timeout. The clock starts at the FUNCTION
 * ENTRY (before gateway.listAgents). Background operations (OperationManager)
 * pass Number.POSITIVE_INFINITY and rely on cooperative cancellation instead.
 */
export const DEFAULT_CLEANUP_BUDGET_MS = 20_000;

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
  /** A2-4.2: injectable batch time budget; defaults to 20s. */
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
  /** Fix-ASC-Timeout: cooperative cancellation for background operations. */
  signal?: AbortSignal;
  /** Fix-ASC-Timeout: live progress updates for background operations. */
  onProgress?: (update: Partial<OperationProgress>) => void;
  /**
   * Fix-ASC-Timeout: called the moment EACH item settles (including instant
   * not_found/not_archived and fail-closed re-check refusals) so the caller
   * can append its audit-log.jsonl entry immediately — never batched at the
   * end, so a mid-run cancel/crash keeps every already-executed record.
   */
  onResult?: (result: CleanupResult) => Promise<void> | void;
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  dependencies: CleanupSessionsDependencies,
): Promise<CleanupBatchOutcome> {
  const { paseo, gateway } = dependencies;
  const budgetMs = dependencies.budgetMs ?? DEFAULT_CLEANUP_BUDGET_MS;
  const now = dependencies.now ?? (() => Date.now());
  // Fix-ASC-Timeout: the budget clock starts at the function entry so the
  // opening full-list read counts against the same synchronous budget.
  const startedAt = now();
  dependencies.onProgress?.({ phase: "scanning", detail: "正在读取会话列表…" });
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

  // Every settled item is pushed, immediately handed to onResult (audit write)
  // and counted into the live progress — in that order, per item.
  const settle = async (result: CleanupResult): Promise<void> => {
    results.push(result);
    await dependencies.onResult?.(result);
    processed += 1;
    if (result.status === "deleted") succeeded += 1;
    else if (result.status === "not_found") skipped += 1;
    else failed += 1;
    dependencies.onProgress?.({
      processed,
      succeeded,
      skipped,
      failed,
      detail: `已处理 ${processed} / ${total} 项`,
    });
  };

  for (let index = 0; index < agentIds.length; index += 1) {
    // Fix-ASC-Timeout: cooperative cancellation — stop before the next item;
    // an already-started item finishes (including its audit write) first.
    if (dependencies.signal?.aborted) {
      return { results, truncated: true, remainingIds: agentIds.slice(index) };
    }
    // A2-4.2: budget gate BEFORE starting each next item. The first item is
    // always attempted (never swallowed), even with a zero budget.
    if (index > 0 && now() - startedAt >= budgetMs) {
      return { results, truncated: true, remainingIds: agentIds.slice(index) };
    }
    const agentId = agentIds[index]!;
    const record = records.find((candidate) => candidate.id === agentId);
    if (!record) {
      await settle({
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
      await settle({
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
      await settle(recheck.result);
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
    await settle(result);
  }

  dependencies.onProgress?.({ phase: "finalizing" });
  return { results, truncated: false, remainingIds: [] };
}
