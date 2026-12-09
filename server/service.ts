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
import { extractNativeSessionId } from "./adapters/registry";
import { cleanupArchivedAgent, type ArchivedAgentRecord } from "./cleanup";
import type { PaseoGateway } from "./paseo/gateway";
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
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  dependencies: CleanupSessionsDependencies,
): Promise<CleanupResult[]> {
  const { paseo, gateway } = dependencies;
  const deleteProvider =
    dependencies.deleteProviderSession ??
    ((record: ArchivedAgentRecord) =>
      deleteProviderSession(record, { launchResolver: dependencies.launchResolver }));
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

export interface UnarchiveSessionsDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
}

export async function unarchiveArchivedSessions(
  agentIds: string[],
  dependencies: UnarchiveSessionsDependencies,
) {
  const { paseo, gateway } = dependencies;
  const records = await gateway.listAgents(paseo);
  const results = [];

  for (const agentId of agentIds) {
    const record = records.find((candidate) => candidate.id === agentId);
    if (!record) {
      results.push({ agentId, status: "not_found" as const, error: null });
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
      results.push({ agentId, status: "unarchived" as const, error: null });
    } catch (error) {
      results.push({
        agentId,
        status: "failed" as const,
        error: error instanceof Error && error.message.trim() ? error.message : String(error),
      });
    }
  }

  return results;
}