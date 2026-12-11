/**
 * Archived-session RPC services (task G module 5).
 *
 * Every read goes through `gateway.listAgents(paseo)` (official SDK, full
 * pagination) — no direct disk reads. Deletion goes through
 * `gateway.deleteAgent`, which resolves only after the daemon's `agent_deleted`
 * ack, so the former 3s/100ms disk-polling existence check is gone. Provider
 * and native session ids are pre-extracted BEFORE deletion and carried in each
 * result for the audit log.
 */

import type { PaseoApi } from "@getpaseo/client";

import type { CleanupResult } from "../shared/contracts";
import { createClaudeProjectsIndex } from "./adapters/claude";
import { extractNativeSessionId } from "./adapters/registry";
import type { DeletionAuditStatus } from "./audit/audit-log";
import { cleanupArchivedAgent, type ArchivedAgentRecord } from "./cleanup";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import { deleteProviderSession } from "./provider-delete";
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

export interface CleanupSessionsDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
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
): Promise<CleanupResult[]> {
  const { paseo, gateway } = dependencies;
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

  for (const agentId of agentIds) {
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

    const result = await cleanupArchivedAgent({
      record,
      allRecords: records,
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

  return results;
}

/**
 * P2-F: one durable audit record per unarchive outcome, mirroring the cleanup
 * trail. The service owns the record metadata (provider/native id/workspace),
 * so the sink receives a complete entry; the handler stamps timestamp/source.
 */
export interface UnarchiveAuditRecord {
  targetId: string;
  provider: string | null;
  nativeSessionId: string | null;
  workspaceId: string | null;
  status: DeletionAuditStatus;
  error: string | null;
}

export interface UnarchiveSessionsDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
  /** Optional durable audit sink; a write failure never breaks the restore. */
  appendAudit?: (entry: UnarchiveAuditRecord) => Promise<void>;
}

function unarchiveAuditStatus(status: "unarchived" | "not_found" | "failed"): DeletionAuditStatus {
  if (status === "unarchived") return "repaired";
  if (status === "not_found") return "missing";
  return "failed";
}

export async function unarchiveArchivedSessions(
  agentIds: string[],
  dependencies: UnarchiveSessionsDependencies,
) {
  const { paseo, gateway } = dependencies;
  const records = await gateway.listAgents(paseo);
  const results: Array<{ agentId: string; status: "unarchived" | "not_found" | "failed"; error: string | null }> = [];

  const emit = async (
    result: { agentId: string; status: "unarchived" | "not_found" | "failed"; error: string | null },
    record: PaseoAgentRecord | undefined,
  ): Promise<void> => {
    results.push(result);
    if (!dependencies.appendAudit) return;
    try {
      await dependencies.appendAudit({
        targetId: result.agentId,
        provider: record?.provider ?? null,
        nativeSessionId: record ? extractNativeSessionId(record) : null,
        workspaceId: record?.workspaceId ?? null,
        status: unarchiveAuditStatus(result.status),
        error: result.error,
      });
    } catch (error) {
      // An audit write failure must never poison the restore batch.
      console.warn("[archived-session-cleanup] unarchive audit log write failed", error);
    }
  };

  for (const agentId of agentIds) {
    const record = records.find((candidate) => candidate.id === agentId);
    if (!record) {
      await emit({ agentId, status: "not_found", error: null }, undefined);
      continue;
    }

    try {
      if (record.workspaceId) {
        await gateway.restoreWorkspace(record.workspaceId);
      }
      // ref.reload(): the daemon refresh path clears the archived state and
      // the gateway returns the freshly re-fetched snapshot.
      const refreshed = await gateway.reloadAgent(paseo, agentId);
      if (!refreshed) {
        throw new Error("Paseo returned no snapshot after reload");
      }
      if (refreshed.archivedAt) {
        throw new Error("Paseo returned the session as archived");
      }
      await emit({ agentId, status: "unarchived", error: null }, record);
    } catch (error) {
      await emit(
        {
          agentId,
          status: "failed",
          error: error instanceof Error && error.message.trim() ? error.message : String(error),
        },
        record,
      );
    }
  }

  return results;
}