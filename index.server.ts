import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cancelOperationRpc,
  getOperationStatusRpc,
  listArchivedSessions,
  operationRecoverySubscription,
  recheckResidualRpc,
  startOperationRpc,
  type CleanupResult,
} from "./shared/contracts";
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
import { createResurrectionConvergence } from "./server/state/revocation-convergence";
import { sanitizeErrorForLog } from "./shared/sanitize";
import { handleSanitized, handleSanitizedSubscription } from "./server/rpc-sanitize";
import {
  listArchivedSessions as listArchivedSessionsService,
} from "./server/service";
import type { AdapterDependencies } from "./server/adapters/types";
import {
  createDefaultResidualLedger,
  createEphemeralExecutor,
  reconcileArchivedCleanupIntent,
  resolveEngineAdapter,
  createSessionEngine,
} from "./server/cleanup/runtime";
import {
  createArchivedCleanupIntentJournal,
  defaultArchivedCleanupIntentPath,
} from "./server/cleanup/archived-intent";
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
 * Per-item audit writer for results produced outside the record engine
 * (instant not_found / not_archived skips in the background cleanup
 * scheduler). Every result that carries an authoritative engine `receipt` was
 * already appended by the engine's own audit sink
 * (recordId/generation/attemptId/verdict/notice), so it is never duplicated
 * here.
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
        providerDeleted: result.providerDeleted,
        paseoDeleted: result.paseoDeleted,
        partialDeletion: result.partialDeletion === true,
        error: result.error,
      },
      {},
    );
  } catch (error) {
    console.warn("[archived-session-cleanup] audit log write failed", sanitizeErrorForLog(error));
  }
}

export default function contribute(server: PluginServerContext) {
  // R218 / D-A5 / S-A1: resolve the plugin's long-lived service identity ONCE.
  // Paseo 0.23.0+ exposes it as `server.paseo` for the whole contribution;
  // a handler's `context.paseo` is caller-scoped and disposed when that RPC
  // returns, so it may only be used for awaited work INSIDE the handler. On
  // 0.22.4 (no `server.paseo`) keep the original plugin-level singleton as a
  // transitional fallback: prefer the archive hook's long-lived API, or the
  // legacy RPC context captured once when no hook has fired yet.
  const servicePaseo: PaseoApi | undefined = (server as PluginServerContext & { paseo?: PaseoApi }).paseo;
  let legacyHookPaseo: PaseoApi | null = null;
  let legacyRpcPaseo: PaseoApi | null = null;
  const captureLegacyHookPaseo = (contextPaseo: PaseoApi): void => {
    if (servicePaseo) return;
    legacyHookPaseo = contextPaseo;
  };
  const captureLegacyRpcPaseo = (contextPaseo: PaseoApi): void => {
    if (servicePaseo || legacyRpcPaseo) return;
    legacyRpcPaseo = contextPaseo;
  };
  const resolveBackgroundPaseo = (
    missingMessage = "Paseo service API is not available (server.paseo is missing and no legacy context was captured)",
  ): PaseoApi => {
    const api = servicePaseo ?? legacyHookPaseo ?? legacyRpcPaseo;
    if (!api) throw new Error(missingMessage);
    return api;
  };

  const gateway = createPaseoGateway();
  // 229-5: the ONLY residual store is the committed v2 ledger. The old
  // v1 queue store and its in-memory generation tokens are gone.
  const ledger = createDefaultResidualLedger();
  const archivedIntentJournal = createArchivedCleanupIntentJournal({
    filePath: defaultArchivedCleanupIntentPath(),
  });
  const guard = createArchiveGuard();

  const reclaimer = createCrossHostReclaimer({
    getLocalApi: async () =>
      resolveBackgroundPaseo("agent.archive.after hook has not provided a Paseo API yet"),
    gateway,
    guard,
  });
  const observer = createSessionObserver({ ledger });
  // R137 / ASC-3: real production driver for deferred resurrection revocations
  // (observation events + settled batches + bounded periodic retry).
  const convergence = createResurrectionConvergence({ observer, logger: console });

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
      convergence.notifyObservation();
    }),
    server.addHook("agent.open.before", async ({ request }) => {
      observer.noteOpened(request);
      convergence.notifyObservation();
      return undefined;
    }),
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      // 0.22.4 transitional only: on 0.23.0+ `server.paseo` is authoritative
      // and the hook's caller-scoped API is never stored for background use.
      if (!servicePaseo) captureLegacyHookPaseo(context.paseo);
      void reclaimer.reclaimChildrenOfArchivedParent(agent.id).catch((error) =>
        console.warn("[archived-session-cleanup] cross-host reclaim failed", agent.id, sanitizeErrorForLog(error)),
      );
    }),
  ];

  const stopObservation = gateway.startObservation({
    onSnapshot: (records) => {
      observer.applySnapshot(records);
      convergence.notifyObservation();
    },
    onUpdate: (record) => {
      observer.applyUpdate(record);
      convergence.notifyObservation();
    },
    onDeleted: (agentId) => {
      void observer.handleDeletion(agentId).catch((error) =>
        console.warn("[archived-session-cleanup] deletion handling failed", agentId, sanitizeErrorForLog(error)),
      );
    },
    onError: (_error) => {
      observer.setObservationHealthy(false);
    },
  });

  /** Build the write-capable engine for one background operation task. */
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
    getPaseo: () => resolveBackgroundPaseo(),
    onOperationSettled: () => convergence.notifyBatchSettled(),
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
    createCleanupDependencies: ({ paseo, signal, onProgress, operationId }) => ({
      gateway,
      engine: taskEngine(paseo, true),
      signal,
      onProgress,
      liveListGuard,
      onResult: appendCleanupResultAudit,
      intentJournal: archivedIntentJournal,
      operationId,
      onBatchSettled: () => convergence.notifyBatchSettled(),
    }),
  });

  // R137 / ASC-2: read-only startup recovery of an interrupted archived
  // cleanup. The journal is loaded after restart; when it is still `purging`
  // we reconcile each target against the live Paseo list and adapter inspect
  // ONLY, then expose the report on OperationManager's synthetic snapshot. No
  // purge, Paseo delete or intent rewrite happens here.
  void (async () => {
    try {
      const recovery = await archivedIntentJournal.loadRecovery();
      for (const warning of recovery.warnings) {
        console.warn("[archived-session-cleanup] archived cleanup intent recovery warning", warning);
      }
      if (!recovery.interrupted || !recovery.intent) return;
      const reconciliation = await reconcileArchivedCleanupIntent({
        intent: recovery.intent,
        listAgents: () => gateway.listLocalAgents(),
        getAdapter: (provider) =>
          resolveEngineAdapter(provider, { env: process.env, runCommand: defaultRunCommand }),
        logger: console,
      });
      // R137 r3 / R137-7: consume the boolean. Only an accepted recovery
      // (true) may log "restored"; a report rejected because a real operation
      // was already accepted or the manager was disposed is logged honestly
      // as skipped/ignored and never claims the snapshot was restored.
      const restored = operationManager.reportRecoveredArchivedCleanup(reconciliation);
      if (restored) {
        console.warn(
          "[archived-session-cleanup] startup recovery restored an interrupted archived cleanup intent (read-only reconciliation, nothing auto-deleted)",
          reconciliation.operationId,
          `known progress ${reconciliation.knownProgress.processed}/${reconciliation.knownProgress.total}`,
          `targets=${reconciliation.targets.length}`,
        );
      } else {
        console.warn(
          "[archived-session-cleanup] startup recovery skipped late interrupted archived cleanup intent (a real operation was already accepted or the manager was disposed); snapshot not replaced",
          reconciliation.operationId,
          `known progress ${reconciliation.knownProgress.processed}/${reconciliation.knownProgress.total}`,
          `targets=${reconciliation.targets.length}`,
        );
      }
      if (reconciliation.warnings.length > 0) {
        console.warn(
          "[archived-session-cleanup] archived cleanup reconciliation warnings",
          sanitizeErrorForLog(reconciliation.warnings.join("; ")),
        );
      }
    } catch (error) {
      console.warn(
        "[archived-session-cleanup] archived cleanup intent recovery failed",
        sanitizeErrorForLog(error),
      );
    }
  })();

  handleSanitized(server, listArchivedSessions, async (_input, context) => ({
    // Allowed: awaited service read inside the handler lifetime; never stored.
    items: await listArchivedSessionsService(context.paseo, gateway),
  }));

  // 229-5 E10: user-triggered read-only recheck of ONE needs_attention record.
  handleSanitized(server, recheckResidualRpc, async (input) => {
    const receipt: RecordReceipt = await readOnlyEngine.recheck(input.recordId, input.generation);
    return { receipt };
  });

  handleSanitized(server, startOperationRpc, async (input, context) => {
    // 0.22.4 transitional capture only; 0.23.0+ never forwards this scoped API
    // to the background manager (which resolves server.paseo itself).
    if (!servicePaseo) captureLegacyRpcPaseo(context.paseo);
    return { operation: operationManager.start(input) };
  });

  handleSanitized(server, getOperationStatusRpc, async ({ operationId }) => ({
    operation: operationManager.status(operationId),
  }));

  handleSanitized(server, cancelOperationRpc, async ({ operationId }) => ({
    operation: operationManager.cancel(operationId),
  }));

  // R137 r2 / R137-3: read-only recovery signal for late startup recovery.
  // A subscriber gets the current interrupted snapshot immediately if it has
  // already landed, then one `recovery_available` event if it lands later;
  // the client answers with an authoritative op.status refresh. Cleanup on
  // release/abort removes the manager listener completely.
  handleSanitizedSubscription(server, operationRecoverySubscription, (_input, context) => {
    let active = true;
    const pushRecoveryAvailable = (snapshot: { id: string; status?: string }): void => {
      if (!active || context.signal.aborted) return;
      if (snapshot.status !== "interrupted") return;
      void context.push({
        type: "recovery_available",
        operationId: snapshot.id,
      }).catch((error) => {
        if (!active || context.signal.aborted) return;
        console.warn(
          "[archived-session-cleanup] failed to push archived cleanup recovery signal",
          sanitizeErrorForLog(error),
        );
      });
    };
    const existing = operationManager.status();
    if (existing) pushRecoveryAvailable(existing);
    const unsubscribe = operationManager.subscribeRecoveredArchivedCleanup((snapshot) => {
      pushRecoveryAvailable(snapshot);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  });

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
    await convergence.dispose();
    await ledger.whenIdle().catch(() => {});
    await gateway.dispose();
  };
}
