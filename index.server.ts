import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cancelOperationRpc,
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  getOperationStatusRpc,
  listArchivedSessions,
  recheckResidualRpc,
  startOperationRpc,
  type CleanupResult,
} from "./shared/contracts";
import { runConsistencyAudit, runConsistencyRepair } from "./server/audit/reconciler";
import {
  appendDeletionAuditEntry,
  type DeletionAuditStatus,
} from "./server/audit/audit-log";
import { createOperationManager } from "./server/operation-manager";
import { DEFAULT_LIVE_LIST_MAX_AGE_MS, type LiveListGuard } from "./server/live-list";
import { createPaseoGateway } from "./server/paseo/gateway";
import { createProviderLaunchResolver } from "./server/provider-launch";
import { defaultRunCommand } from "./server/run-command";
import { createArchiveGuard } from "./server/safety/archive-guard";
import { createCrossHostReclaimer } from "./server/state/cross-host-reclaim";
import { createSessionObserver } from "./server/state/session-observer";
import { sanitizeErrorForLog } from "./shared/sanitize";
import { handleSanitized } from "./server/rpc-sanitize";
import {
  cleanupArchivedSessions as cleanupArchivedSessionsService,
  listArchivedSessions as listArchivedSessionsService,
} from "./server/service";
import type { AdapterDependencies } from "./server/adapters/types";
import {
  createDefaultResidualLedger,
  createEphemeralExecutor,
  createSessionEngine,
} from "./server/cleanup/runtime";
import type { RecordReceipt } from "./server/cleanup/types";

function cleanupAuditStatus(status: CleanupResult["status"]): DeletionAuditStatus {
  switch (status) {
    case "deleted":
      return "deleted";
    case "not_found":
      return "missing";
    case "not_archived":
    case "provider_unsupported":
    case "provider_shared":
      return "skipped";
    default:
      return "failed";
  }
}

/**
 * Legacy per-item audit writer for results produced outside the record engine
 * (instant not_found / not_archived skips in the scheduler). Every result that
 * carries an authoritative engine `receipt` was already appended by the
 * engine's own audit sink (recordId/generation/attemptId/verdict/notice), so
 * it is never duplicated here.
 */
async function appendCleanupResultAudit(result: CleanupResult): Promise<void> {
  if (result.receipt) return;
  try {
    await appendDeletionAuditEntry(
      {
        timestamp: new Date().toISOString(),
        source: "cleanup_rpc",
        category: "archivedSessions",
        targetId: result.agentId,
        provider: result.provider,
        nativeSessionId: result.nativeSessionId,
        status: cleanupAuditStatus(result.status),
        error: result.error,
      },
      {},
    );
  } catch (error) {
    console.warn("[archived-session-cleanup] audit log write failed", sanitizeErrorForLog(error));
  }
}

export default function contribute(server: PluginServerContext) {
  const gateway = createPaseoGateway();
  // 229-5: the ONLY residual store is the committed v2 ledger. The old
  // v1 queue store and its in-memory generation tokens are gone.
  const ledger = createDefaultResidualLedger();
  const guard = createArchiveGuard();

  let hookApi: PaseoApi | null = null;
  const reclaimer = createCrossHostReclaimer({
    getLocalApi: async () => {
      if (!hookApi) {
        throw new Error("agent.archive.after hook has not provided a Paseo API yet");
      }
      return hookApi;
    },
    gateway,
    guard,
  });
  const observer = createSessionObserver({ ledger });

  const liveListGuard: LiveListGuard = {
    getMutationSeq: () => observer.getMutationSeq(),
    isHealthy: () => observer.isObservationHealthy(),
    maxAgeMs: DEFAULT_LIVE_LIST_MAX_AGE_MS,
  };

  /** Per-task adapter dependencies (provider caches + CLI resolution). */
  const adapterDependenciesFor = (paseo: PaseoApi): AdapterDependencies => ({
    env: process.env,
    // 232-A sync: bind the explicit command runner together with the daemon
    // launch resolver so provider purge/CLI never falls back to a bare PATH
    // program or an un-injected process runner.
    runCommand: defaultRunCommand,
    launchResolver: createProviderLaunchResolver({ paseo }),
  });

  /**
   * Read-only engine for startup recovery / recheck: no Paseo API, no gateway,
   * no delete callback, no ephemeral executor. It can only `inspect` and settle
   * ledger bookkeeping — it cannot purge or delete anything.
   */
  const readOnlyEngine = createSessionEngine({
    ledger,
    adapterDependencies: { env: process.env, runCommand: defaultRunCommand },
  });

  // Startup recovery: load (with v1→v2 backup/migration) → revoke any indexed
  // resurrected agents → read-only inspect of persisted `purging` records.
  // Startup restoration NEVER automatically purges or deletes anything.
  void ledger
    .load()
    .then(async () => {
      await observer.reconcileResurrected();
      const receipts = await readOnlyEngine.recoverInterrupted();
      for (const receipt of receipts) {
        if (receipt.status === "failed" || receipt.status === "needs_attention") {
          console.warn(
            "[archived-session-cleanup] startup recovery kept a record for user confirmation",
            receipt.targetId,
            sanitizeErrorForLog(receipt.error ?? ""),
          );
        }
      }
    })
    .catch((error) => {
      console.warn("[archived-session-cleanup] residual ledger load/recovery failed", sanitizeErrorForLog(error));
    });

  const hookRemovers: Array<() => void> = [
    server.addHook("agent.create.after", async ({ agent }) => {
      observer.noteCreated(agent);
    }),
    server.addHook("agent.open.before", async ({ request }) => {
      observer.noteOpened(request);
      return undefined;
    }),
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      hookApi = context.paseo;
      void reclaimer.reclaimChildrenOfArchivedParent(agent.id).catch((error) =>
        console.warn("[archived-session-cleanup] cross-host reclaim failed", agent.id, sanitizeErrorForLog(error)),
      );
    }),
  ];

  const stopObservation = gateway.startObservation({
    onSnapshot: (records) => observer.applySnapshot(records),
    onUpdate: (record) => observer.applyUpdate(record),
    onDeleted: (agentId) => {
      void observer.handleDeletion(agentId).catch((error) =>
        console.warn("[archived-session-cleanup] deletion handling failed", agentId, sanitizeErrorForLog(error)),
      );
    },
    onError: (_error) => {
      observer.setObservationHealthy(false);
    },
  });

  /** Build the write-capable engine for one task / RPC. */
  const taskEngine = (paseo: PaseoApi, persistentAudit: boolean) => {
    const adapterDependencies = adapterDependenciesFor(paseo);
    const options: Parameters<typeof createSessionEngine>[0] = {
      ledger,
      paseo,
      gateway,
      adapterDependencies,
      ephemeral: createEphemeralExecutor(adapterDependencies),
      observer,
      liveListGuard,
      persistentAudit,
    };
    return createSessionEngine(options);
  };

  const operationManager = createOperationManager({
    createAuditDependencies: ({ paseo, signal, onProgress }) => ({
      paseo,
      gateway,
      ledger,
      // Reconciler writes its own category/legacy audit rows from receipts.
      engine: taskEngine(paseo, false),
      env: process.env,
      signal,
      onProgress,
      liveListGuard,
      archiveAgent: (agentId, prefetchedAgents) =>
        guard.archiveAgentSafely({ paseo, gateway, agentId, prefetchedAgents }),
    }),
    createCleanupDependencies: ({ paseo, signal, onProgress }) => ({
      gateway,
      engine: taskEngine(paseo, true),
      signal,
      onProgress,
      liveListGuard,
      onResult: appendCleanupResultAudit,
    }),
  });

  handleSanitized(server, listArchivedSessions, async (_input, context) => ({
    items: await listArchivedSessionsService(context.paseo, gateway),
  }));

  handleSanitized(server, cleanupArchivedSessions, async ({ agentIds }, context) => {
    const { results, truncated, remainingIds } = await cleanupArchivedSessionsService(agentIds, {
      gateway,
      engine: taskEngine(context.paseo, true),
      liveListGuard,
      onResult: appendCleanupResultAudit,
    });
    return { results, truncated, remainingIds };
  });

  handleSanitized(server, consistencyAuditRpc, async (_input, context) =>
    runConsistencyAudit({
      paseo: context.paseo,
      gateway,
      ledger,
      engine: taskEngine(context.paseo, false),
      env: process.env,
      liveListGuard,
    }),
  );

  handleSanitized(server, consistencyRepairRpc, async (input, context) =>
    runConsistencyRepair(input, {
      paseo: context.paseo,
      gateway,
      ledger,
      engine: taskEngine(context.paseo, false),
      liveListGuard,
      env: process.env,
      archiveAgent: (agentId, prefetchedAgents) =>
        guard.archiveAgentSafely({ paseo: context.paseo, gateway, agentId, prefetchedAgents }),
    }),
  );

  // 229-5 E10: user-triggered read-only recheck of ONE needs_attention record.
  handleSanitized(server, recheckResidualRpc, async (input) => {
    const receipt: RecordReceipt = await readOnlyEngine.recheck(input.recordId, input.generation);
    return { receipt };
  });

  handleSanitized(server, startOperationRpc, async (input, context) => ({
    operation: operationManager.start(input, context.paseo),
  }));

  handleSanitized(server, getOperationStatusRpc, async ({ operationId }) => ({
    operation: operationManager.status(operationId),
  }));

  handleSanitized(server, cancelOperationRpc, async ({ operationId }) => ({
    operation: operationManager.cancel(operationId),
  }));

  return async () => {
    const observationStopped = stopObservation();
    observer.setObservationHealthy(false);
    for (const remove of hookRemovers) {
      try {
        remove();
      } catch {
        // already released
      }
    }
    reclaimer.dispose();
    await operationManager.dispose();
    await observationStopped;
    await ledger.whenIdle().catch(() => {});
    await gateway.dispose();
  };
}
