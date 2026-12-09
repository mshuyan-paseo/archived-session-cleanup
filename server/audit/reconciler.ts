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
import type { SafeArchiveOutcome } from "../guard/lifecycle-guard";
import type { LedgerStore } from "../ledger/store";
import {
  readAgentRecordsWithDiagnostics,
  readWorkspaceRecordsWithDiagnostics,
  resolvePaseoHome,
  type AgentRecordsDiagnostics,
  type PaseoWorkspaceRecord,
  type WorkspaceRecordsDiagnostics,
} from "../storage";
import {
  appendDeletionAuditEntry,
  type DeletionAuditEntry,
} from "./audit-log";

export interface AuditDependencies {
  ledger: LedgerStore;
  /** Legacy plain readers; wrapped into diagnostics without skip information. */
  readAgentRecords?: (home?: string) => Promise<ArchivedAgentRecord[]>;
  readWorkspaceRecords?: (home?: string) => Promise<PaseoWorkspaceRecord[]>;
  /** Preferred diagnostics readers (P2/G3). */
  readAgentRecordsWithDiagnostics?: (home?: string) => Promise<AgentRecordsDiagnostics>;
  readWorkspaceRecordsWithDiagnostics?: (home?: string) => Promise<WorkspaceRecordsDiagnostics>;
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  adapters?: readonly ProviderLifecycleAdapter[];
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Provider storage root override for tests. */
  home?: string;
  /**
   * Guarded archiving supplied by `index.server.ts` from the lifecycle guard's
   * unified safety contract (`archiveAgentSafely`: refresh + status guard +
   * descendant protection). A bare `ref.archive()` must never be injected.
   */
  archiveAgent?: (agentId: string) => Promise<SafeArchiveOutcome>;
  /** Calibrate the ledger from disk (writes the plugin's own ledger only). */
  calibrateLedger?: boolean;
  now?: () => Date;
  /** Audit sink override for tests; defaults to the persistent audit log. */
  appendAudit?: (entry: DeletionAuditEntry) => Promise<void>;
}

const HARD_DELETE_CONFIRM_ERROR =
  "Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation";

function resolveAgentReader(
  dependencies: AuditDependencies,
): (home?: string) => Promise<AgentRecordsDiagnostics> {
  if (dependencies.readAgentRecordsWithDiagnostics) {
    return dependencies.readAgentRecordsWithDiagnostics;
  }
  const plain = dependencies.readAgentRecords;
  if (plain) {
    return async (home) => ({
      records: await plain(home),
      directoryMissing: false,
      unreadableFiles: [],
      skippedCount: 0,
    });
  }
  return readAgentRecordsWithDiagnostics;
}

function resolveWorkspaceReader(
  dependencies: AuditDependencies,
): (home?: string) => Promise<WorkspaceRecordsDiagnostics> {
  if (dependencies.readWorkspaceRecordsWithDiagnostics) {
    return dependencies.readWorkspaceRecordsWithDiagnostics;
  }
  const plain = dependencies.readWorkspaceRecords;
  if (plain) {
    return async (home) => ({
      records: await plain(home),
      fileMissing: false,
      readError: null,
    });
  }
  return readWorkspaceRecordsWithDiagnostics;
}

/**
 * Read-only consistency audit across four invariant classes:
 * 1. orphanWorkspaceAgents — unarchived agents in archived/missing workspaces;
 * 2. unsyncedNativeArchives — Paseo-archived agents whose soft-archive-capable
 *    provider has not archived the native session;
 * 3. ephemeralOrphans — strictly-identified ownerless provider shells;
 * 4. pendingDeleteRetries — ledger entries whose native deletion still retries.
 *
 * G3: corrupt/skipped reads and adapter scan failures are formatted into
 * `warnings` and returned to the UI instead of being silently swallowed.
 */
export async function runConsistencyAudit(
  dependencies: AuditDependencies,
): Promise<ConsistencyAuditReport> {
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const readAgentDiag = resolveAgentReader(dependencies);
  const readWorkspaceDiag = resolveWorkspaceReader(dependencies);
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const adapters = dependencies.adapters ?? allAdapters;
  const now = dependencies.now ?? (() => new Date());
  const warnings: string[] = [];

  const agentDiagnostics = await readAgentDiag(paseoHome);
  if (agentDiagnostics.directoryMissing) {
    warnings.push(
      `Paseo agents directory missing under ${paseoHome}; audit results may be incomplete`,
    );
  }
  if (agentDiagnostics.skippedCount > 0) {
    warnings.push(
      `Skipped ${agentDiagnostics.skippedCount} unreadable agent record(s): ${agentDiagnostics.unreadableFiles.join(", ")}`,
    );
  }
  const records = agentDiagnostics.records;

  const workspaceDiagnostics = await readWorkspaceDiag(paseoHome);
  if (workspaceDiagnostics.readError) {
    warnings.push(`workspaces.json read failed: ${workspaceDiagnostics.readError}`);
  } else if (workspaceDiagnostics.fileMissing) {
    warnings.push(
      `workspaces.json missing under ${paseoHome}; workspace membership cannot be verified`,
    );
  }
  const workspaces = workspaceDiagnostics.records;

  try {
    if (dependencies.calibrateLedger !== false) {
      await dependencies.ledger.syncFromDisk();
    } else {
      await dependencies.ledger.load();
    }
  } catch (error) {
    warnings.push(`ledger calibration failed: ${errorMessage(error, "unknown error")}`);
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
      } catch (error) {
        warnings.push(
          `provider "${adapter.id}" native archive listing failed: ${errorMessage(error, "unknown error")}`,
        );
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
    } catch (error) {
      // A provider scan must never break the whole audit, but it must be
      // visible to the user (G3).
      warnings.push(
        `provider "${adapter.id}" ephemeral scan failed: ${errorMessage(error, "unknown error")}`,
      );
    }
  }

  const pendingDeleteRetries: ConsistencyAuditReport["pendingDeleteRetries"] = dependencies.ledger
    .entries()
    .filter((entry) => entry.nativeSyncState === "pending_retry")
    // Shared-native protection (layer 2): a native session still owned by
    // another live Paseo agent must never surface as a cleanup target.
    .filter(
      (entry) =>
        !(
          entry.nativeSessionId !== null &&
          dependencies.ledger.isNativeSessionShared(entry.provider, entry.nativeSessionId, entry.agentId)
        ),
    )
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
    warnings,
  };
}

/**
 * Safe, idempotent repair per selected category. `dryRun: true` only reports
 * the planned actions and performs no Paseo/provider mutations.
 *
 * P4: irreversible categories (`ephemeralOrphans`, `pendingDeleteRetries`)
 * refuse to execute without a non-empty `confirmTargetIds`, only delete
 * explicitly confirmed targets, and append every execution to the persistent
 * audit log. P5: orphan archiving goes through the injected unified safety
 * guard, which skips running/initializing/error/unknown sessions and parents
 * with active descendants.
 */
export async function runConsistencyRepair(
  input: { categories: AuditCategory[]; dryRun: boolean; confirmTargetIds?: string[] },
  dependencies: AuditDependencies,
): Promise<ConsistencyRepairReport> {
  const report = await runConsistencyAudit(
    input.dryRun ? { ...dependencies, calibrateLedger: false } : dependencies,
  );
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const readRecords = resolveAgentReader(dependencies);
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const now = dependencies.now ?? (() => new Date());
  const results: RepairResult[] = [];

  const confirmIds = new Set(input.confirmTargetIds ?? []);
  const hardConfirmed = confirmIds.size > 0;
  const appendAudit =
    dependencies.appendAudit ??
    ((entry: DeletionAuditEntry) => appendDeletionAuditEntry(entry, { paseoHome }));
  const audit = async (entry: Omit<DeletionAuditEntry, "timestamp" | "source">): Promise<void> => {
    try {
      await appendAudit({
        timestamp: now().toISOString(),
        source: "consistency_repair",
        ...entry,
      });
    } catch (error) {
      console.warn("[archived-session-cleanup] audit log write failed", error);
    }
  };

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
          const outcome = await dependencies.archiveAgent(item.agentId);
          if (outcome.status === "archived") {
            push(category, item.agentId, action, "repaired");
          } else {
            push(category, item.agentId, action, "skipped", outcome.reason);
          }
        } catch (error) {
          push(category, item.agentId, action, "failed", errorMessage(error, "Archive failed"));
        }
      }
    } else if (category === "unsyncedNativeArchives") {
      const records = input.dryRun ? [] : (await readRecords(paseoHome)).records;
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
        if (!hardConfirmed) {
          push(category, item.nativeSessionId, action, "failed", HARD_DELETE_CONFIRM_ERROR);
          continue;
        }
        if (!confirmIds.has(item.nativeSessionId)) {
          push(category, item.nativeSessionId, action, "skipped", "Not in confirmTargetIds; skipped");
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
          if (result === "missing") {
            push(category, item.nativeSessionId, action, "skipped", "Already gone");
            await audit({
              category,
              targetId: item.nativeSessionId,
              provider: item.provider,
              nativeSessionId: item.nativeSessionId,
              status: "missing",
              error: null,
            });
          } else if (result === "unsupported") {
            push(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
            await audit({
              category,
              targetId: item.nativeSessionId,
              provider: item.provider,
              nativeSessionId: item.nativeSessionId,
              status: "skipped",
              error: "Provider deletion unsupported",
            });
          } else {
            push(category, item.nativeSessionId, action, "repaired");
            await audit({
              category,
              targetId: item.nativeSessionId,
              provider: item.provider,
              nativeSessionId: item.nativeSessionId,
              status: "deleted",
              error: null,
            });
          }
        } catch (error) {
          const message = errorMessage(error, "Deletion failed");
          push(category, item.nativeSessionId, action, "failed", message);
          await audit({
            category,
            targetId: item.nativeSessionId,
            provider: item.provider,
            nativeSessionId: item.nativeSessionId,
            status: "failed",
            error: message,
          });
        }
      }
    } else if (category === "pendingDeleteRetries") {
      for (const item of report.pendingDeleteRetries) {
        const action = "retry native deletion";
        if (input.dryRun) {
          push(category, item.agentId, action, "planned");
          continue;
        }
        if (!hardConfirmed) {
          push(category, item.agentId, action, "failed", HARD_DELETE_CONFIRM_ERROR);
          continue;
        }
        if (!confirmIds.has(item.agentId)) {
          push(category, item.agentId, action, "skipped", "Not in confirmTargetIds; skipped");
          continue;
        }
        const entry = dependencies.ledger.get(item.agentId);
        const adapter = getAdapter(item.provider);
        if (!entry || !adapter?.capabilities.hardDelete || !entry.nativeSessionId) {
          push(category, item.agentId, action, "skipped", "Entry or adapter unavailable");
          continue;
        }
        // Shared-native protection (layer 3, defense in depth): re-check right
        // before the irreversible call in case a live sharer appeared after
        // the audit snapshot. Never delete a shared native session.
        if (
          dependencies.ledger.isNativeSessionShared(entry.provider, entry.nativeSessionId, entry.agentId)
        ) {
          const reason = "Native session is shared with another active Paseo agent";
          push(category, item.agentId, action, "skipped", reason);
          await audit({
            category,
            targetId: item.agentId,
            provider: item.provider,
            nativeSessionId: entry.nativeSessionId,
            status: "skipped",
            error: reason,
          });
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
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId: entry.nativeSessionId,
              status: "skipped",
              error: "Provider deletion unsupported",
            });
          } else {
            await dependencies.ledger.patch(item.agentId, {
              nativeSyncState: "hard_deleted",
              lastError: null,
            });
            push(category, item.agentId, action, "repaired");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId: entry.nativeSessionId,
              status: result === "missing" ? "missing" : "deleted",
              error: null,
            });
          }
        } catch (error) {
          const message = errorMessage(error, "Deletion failed");
          await dependencies.ledger.patch(item.agentId, {
            retryCount: entry.retryCount + 1,
            lastError: message,
          });
          push(category, item.agentId, action, "failed", message);
          await audit({
            category,
            targetId: item.agentId,
            provider: item.provider,
            nativeSessionId: entry.nativeSessionId,
            status: "failed",
            error: message,
          });
        }
      }
    }
  }

  return { dryRun: input.dryRun, results };
}