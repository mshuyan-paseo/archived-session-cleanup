import {
  cleanupArchivedAgent,
  type ArchivedAgentRecord,
} from "./cleanup";
import { deletePaseoAgent, reloadPaseoAgent, type RunCommand } from "./paseo-cli";
import { deleteProviderSession } from "./provider-delete";
import { readAgentRecords } from "./storage";
import {
  restorePaseoWorkspace,
  type RestorePaseoWorkspaceDependencies,
} from "./workspace-restore";

interface UnarchivePaseoAgentDependencies {
  readAgentRecords?: typeof readAgentRecords;
  reloadPaseoAgent?: (agentId: string) => Promise<void>;
  restorePaseoWorkspace?: (workspaceId: string) => Promise<void>;
  workspaceRestoreDependencies?: RestorePaseoWorkspaceDependencies;
}

async function waitForPaseoRecordDeletion(
  agentId: string,
  readRecords: typeof readAgentRecords = readAgentRecords,
) {
  const deadline = Date.now() + 3000;
  do {
    if (!(await readRecords()).some((record) => record.id === agentId)) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return true;
}

export async function listArchivedSessions() {
  const records = await readAgentRecords();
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

export interface CleanupSessionsOptions {
  /**
   * Called right after the provider session is confirmed deleted/missing and
   * before the Paseo record deletion runs, so observers of `agent_deleted`
   * already see the native deletion completed in the ledger.
   */
  onProviderDeleted?: (agentId: string) => Promise<void> | void;
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  options: CleanupSessionsOptions = {},
) {
  const records = await readAgentRecords();
  const results = [];

  for (const agentId of agentIds) {
    const record = records.find((candidate) => candidate.id === agentId);
    if (!record) {
      results.push({
        agentId,
        status: "not_found" as const,
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
      });
      continue;
    }
    if (!record.archivedAt) {
      results.push({
        agentId,
        status: "not_archived" as const,
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
      });
      continue;
    }

    const result = await cleanupArchivedAgent({
      record: record as ArchivedAgentRecord,
      allRecords: records,
      dependencies: {
        deleteProviderSession: async (candidate) => {
          const providerResult = await deleteProviderSession(candidate);
          if (providerResult === "deleted" || providerResult === "missing") {
            await options.onProviderDeleted?.(candidate.id);
          }
          return providerResult;
        },
        deletePaseoAgent: (id) => deletePaseoAgent(id),
        paseoRecordExists: (id) => waitForPaseoRecordDeletion(id),
      },
    });
    results.push(result);
  }

  return results;
}

export async function unarchiveArchivedSessions(
  agentIds: string[],
  dependencies: UnarchivePaseoAgentDependencies = {},
) {
  const readRecords = dependencies.readAgentRecords ?? readAgentRecords;
  const reloadAgent = dependencies.reloadPaseoAgent ?? reloadPaseoAgent;
  const restoreWorkspace =
    dependencies.restorePaseoWorkspace ??
    ((workspaceId: string) =>
      restorePaseoWorkspace(workspaceId, dependencies.workspaceRestoreDependencies));
  const records = await readRecords();
  const results = [];

  for (const agentId of agentIds) {
    if (!records.some((candidate) => candidate.id === agentId)) {
      results.push({ agentId, status: "not_found" as const, error: null });
      continue;
    }
    const record = records.find((candidate) => candidate.id === agentId)!;

    try {
      if (record.workspaceId) {
        await restoreWorkspace(record.workspaceId);
      }
      await reloadAgent(agentId);
      const refreshedRecords = await readRecords();
      if (refreshedRecords.find((candidate) => candidate.id === agentId)?.archivedAt) {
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
