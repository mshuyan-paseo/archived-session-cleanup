import type {
  AuditCategory,
  ConsistencyAuditReport,
  ConsistencyRepairReport,
  EphemeralOrphanItem,
  RepairResult,
} from "../../shared/contracts";
import type { ArchivedAgentRecord } from "../cleanup";
import { extractNativeSessionId } from "../adapters/extract";
import { allAdapters, getAdapter as registryGetAdapter } from "../adapters/registry";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import { errorMessage } from "../adapters/util";
import type { LedgerStore } from "../ledger/store";
import {
  readAgentRecords,
  readWorkspaceRecords,
  resolvePaseoHome,
  type PaseoWorkspaceRecord,
} from "../storage";

export interface AuditDependencies {
  ledger: LedgerStore;
  readAgentRecords?: (home?: string) => Promise<ArchivedAgentRecord[]>;
  readWorkspaceRecords?: (home?: string) => Promise<PaseoWorkspaceRecord[]>;
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  adapters?: readonly ProviderLifecycleAdapter[];
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Provider storage root override for tests. */
  home?: string;
  /** Archiving a Paseo agent; supplied from the RPC context's paseo API. */
  archiveAgent?: (agentId: string) => Promise<void>;
  /** Calibrate the ledger from disk (writes the plugin's own ledger only). */
  calibrateLedger?: boolean;
  now?: () => Date;
}

/**
 * Read-only consistency audit across four invariant classes:
 * 1. orphanWorkspaceAgents — unarchived agents in archived/missing workspaces;
 * 2. unsyncedNativeArchives — Paseo-archived agents whose soft-archive-capable
 *    provider has not archived the native session;
 * 3. ephemeralOrphans — strictly-identified ownerless provider shells;
 * 4. pendingDeleteRetries — ledger entries whose native deletion still retries.
 */
export async function runConsistencyAudit(
  dependencies: AuditDependencies,
): Promise<ConsistencyAuditReport> {
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const readRecords = dependencies.readAgentRecords ?? readAgentRecords;
  const readWorkspaces = dependencies.readWorkspaceRecords ?? readWorkspaceRecords;
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const adapters = dependencies.adapters ?? allAdapters;
  const now = dependencies.now ?? (() => new Date());

  const records = await readRecords(paseoHome);
  const workspaces = await readWorkspaces(paseoHome);
  if (dependencies.calibrateLedger !== false) {
    await dependencies.ledger.syncFromDisk();
  } else {
    await dependencies.ledger.load();
  }

  const workspaceById = new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace]));
  const orphanWorkspaceAgents: ConsistencyAuditReport["orphanWorkspaceAgents"] = [];
  for (const record of records) {
    if (record.archivedAt || !record.workspaceId) continue;
    const workspace = workspaceById.get(record.workspaceId);
    if (!workspace) {
      orphanWorkspaceAgents.push({
        agentId: record.id,
        provider: record.provider,
        title: record.title ?? null,
        workspaceId: record.workspaceId,
        reason: "workspace_missing",
      });
    } else if (workspace.archivedAt) {
      orphanWorkspaceAgents.push({
        agentId: record.id,
        provider: record.provider,
        title: record.title ?? null,
        workspaceId: record.workspaceId,
        reason: "workspace_archived",
      });
    }
  }

  const unsyncedNativeArchives: ConsistencyAuditReport["unsyncedNativeArchives"] = [];
  const archivedIdsCache = new Map<string, ReadonlySet<string>>();
  for (const record of records) {
    if (!record.archivedAt) continue;
    const adapter = getAdapter(record.provider);
    if (!adapter?.capabilities.softArchive || !adapter.listNativeArchivedIds) continue;
    const nativeSessionId = adapter.extractNativeSessionId(record);
    if (!nativeSessionId) continue;
    let archivedIds = archivedIdsCache.get(adapter.id);
    if (!archivedIds) {
      try {
        archivedIds = await adapter.listNativeArchivedIds({
          env: dependencies.env,
          home: dependencies.home,
        });
      } catch {
        archivedIds = new Set<string>();
      }
      archivedIdsCache.set(adapter.id, archivedIds);
    }
    if (!archivedIds.has(nativeSessionId)) {
      unsyncedNativeArchives.push({
        agentId: record.id,
        provider: record.provider,
        nativeSessionId,
      });
    }
  }

  const activeNativeSessionIds = new Set<string>();
  for (const record of records) {
    const nativeSessionId = extractNativeSessionId(record);
    if (nativeSessionId) activeNativeSessionIds.add(nativeSessionId);
  }
  const ephemeralOrphans: EphemeralOrphanItem[] = [];
  for (const adapter of adapters) {
    if (!adapter.capabilities.detectEphemeral || !adapter.scanEphemeralOrphans) continue;
    try {
      const items = await adapter.scanEphemeralOrphans({
        activeNativeSessionIds,
        env: dependencies.env,
        home: dependencies.home,
      });
      ephemeralOrphans.push(...items);
    } catch {
      // A provider scan must never break the whole audit.
    }
  }

  const pendingDeleteRetries: ConsistencyAuditReport["pendingDeleteRetries"] = dependencies.ledger
    .entries()
    .filter((entry) => entry.nativeSyncState === "pending_retry")
    .map((entry) => ({
      agentId: entry.agentId,
      provider: entry.provider,
      nativeSessionId: entry.nativeSessionId,
      retryCount: entry.retryCount,
      lastError: entry.lastError,
    }));

  return {
    generatedAt: now().toISOString(),
    counts: {
      orphanWorkspaceAgents: orphanWorkspaceAgents.length,
      unsyncedNativeArchives: unsyncedNativeArchives.length,
      ephemeralOrphans: ephemeralOrphans.length,
      pendingDeleteRetries: pendingDeleteRetries.length,
    },
    orphanWorkspaceAgents,
    unsyncedNativeArchives,
    ephemeralOrphans,
    pendingDeleteRetries,
  };
}

/**
 * Safe, idempotent repair per selected category. `dryRun: true` only reports
 * the planned actions and performs no Paseo/provider mutations.
 */
export async function runConsistencyRepair(
  input: { categories: AuditCategory[]; dryRun: boolean },
  dependencies: AuditDependencies,
): Promise<ConsistencyRepairReport> {
  const report = await runConsistencyAudit(
    input.dryRun ? { ...dependencies, calibrateLedger: false } : dependencies,
  );
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const readRecords = dependencies.readAgentRecords ?? readAgentRecords;
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const results: RepairResult[] = [];

  const push = (
    category: AuditCategory,
    targetId: string,
    action: string,
    status: RepairResult["status"],
    error: string | null = null,
  ) => results.push({ category, targetId, action, status, error });

  for (const category of input.categories) {
    if (category === "orphanWorkspaceAgents") {
      for (const item of report.orphanWorkspaceAgents) {
        const action = "archive agent in archived/missing workspace";
        if (input.dryRun) {
          push(category, item.agentId, action, "planned");
          continue;
        }
        if (!dependencies.archiveAgent) {
          push(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        try {
          await dependencies.archiveAgent(item.agentId);
          push(category, item.agentId, action, "repaired");
        } catch (error) {
          push(category, item.agentId, action, "failed", errorMessage(error, "Archive failed"));
        }
      }
    } else if (category === "unsyncedNativeArchives") {
      const records = input.dryRun ? [] : await readRecords(paseoHome);
      for (const item of report.unsyncedNativeArchives) {
        const action = "sync native soft archive";
        if (input.dryRun) {
          push(category, item.agentId, action, "planned");
          continue;
        }
        const adapter = getAdapter(item.provider);
        const record = records.find((candidate) => candidate.id === item.agentId);
        if (!adapter?.archiveNative || !record) {
          push(category, item.agentId, action, "skipped", "Adapter or record unavailable");
          continue;
        }
        try {
          await adapter.archiveNative(
            { record, nativeSessionId: item.nativeSessionId },
            { env: dependencies.env, home: dependencies.home },
          );
          await dependencies.ledger.patch(item.agentId, { nativeSyncState: "soft_archived" });
          push(category, item.agentId, action, "repaired");
        } catch (error) {
          push(category, item.agentId, action, "failed", errorMessage(error, "Native archive failed"));
        }
      }
    } else if (category === "ephemeralOrphans") {
      for (const item of report.ephemeralOrphans) {
        const action = `delete ephemeral shell (${item.reason})`;
        if (input.dryRun) {
          push(category, item.nativeSessionId, action, "planned");
          continue;
        }
        const adapter = getAdapter(item.provider);
        if (!adapter?.capabilities.hardDelete) {
          push(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
          continue;
        }
        try {
          const result = await adapter.deleteNative(
            {
              record: {
                id: `ephemeral-${item.nativeSessionId}`,
                provider: item.provider,
                cwd: paseoHome,
                archivedAt: null,
                persistence: { provider: item.provider, sessionId: item.nativeSessionId },
              },
              nativeSessionId: item.nativeSessionId,
            },
            { env: dependencies.env, home: dependencies.home },
          );
          push(
            category,
            item.nativeSessionId,
            action,
            result === "missing" ? "skipped" : "repaired",
            result === "missing" ? "Already gone" : null,
          );
        } catch (error) {
          push(category, item.nativeSessionId, action, "failed", errorMessage(error, "Deletion failed"));
        }
      }
    } else if (category === "pendingDeleteRetries") {
      for (const item of report.pendingDeleteRetries) {
        const action = "retry native deletion";
        if (input.dryRun) {
          push(category, item.agentId, action, "planned");
          continue;
        }
        const entry = dependencies.ledger.get(item.agentId);
        const adapter = getAdapter(item.provider);
        if (!entry || !adapter?.capabilities.hardDelete || !entry.nativeSessionId) {
          push(category, item.agentId, action, "skipped", "Entry or adapter unavailable");
          continue;
        }
        try {
          const result = await adapter.deleteNative(
            {
              record: {
                id: entry.agentId,
                provider: entry.provider,
                cwd: entry.cwd,
                archivedAt: entry.archivedAt,
                persistence: { provider: entry.provider, sessionId: entry.nativeSessionId },
              },
              nativeSessionId: entry.nativeSessionId,
            },
            { env: dependencies.env, home: dependencies.home },
          );
          if (result === "unsupported") {
            push(category, item.agentId, action, "skipped", "Provider deletion unsupported");
          } else {
            await dependencies.ledger.patch(item.agentId, {
              nativeSyncState: "hard_deleted",
              lastError: null,
            });
            push(category, item.agentId, action, "repaired");
          }
        } catch (error) {
          const message = errorMessage(error, "Deletion failed");
          await dependencies.ledger.patch(item.agentId, {
            retryCount: entry.retryCount + 1,
            lastError: message,
          });
          push(category, item.agentId, action, "failed", message);
        }
      }
    }
  }

  return { dryRun: input.dryRun, results };
}