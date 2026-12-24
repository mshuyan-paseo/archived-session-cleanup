import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cancelOperationRpc,
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  getOperationStatusRpc,
  listArchivedSessions,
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
import { createArchiveGuard } from "./server/safety/archive-guard";
import { createCrossHostReclaimer } from "./server/state/cross-host-reclaim";
import { createPendingNativeCleanupStore } from "./server/state/pending-native-cleanup-store";
import { createSessionObserver } from "./server/state/session-observer";
import { sanitizeErrorForLog } from "./shared/sanitize";
import { handleSanitized } from "./server/rpc-sanitize";
import {
  cleanupArchivedSessions as cleanupArchivedSessionsService,
  listArchivedSessions as listArchivedSessionsService,
} from "./server/service";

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
 * Fix-ASC-Timeout: the ONE shared "append one audit-log.jsonl line for a
 * cleanup result" helper (DRY). Both the synchronous cleanup RPC and the
 * OperationManager background cleanup call it per item the moment the item
 * settles, so a mid-run cancel/crash/restart never loses an executed record.
 * Provider/native ids were pre-extracted BEFORE deletion and travel with the
 * result, so the audit never records nulls for a successfully deleted session.
 * A failed append is logged, never thrown into the deletion loop.
 */
async function appendCleanupResultAudit(result: CleanupResult): Promise<void> {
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
  // One managed gateway connection for delete + observation + the
  // integrity-critical LOCAL full lists (G1-05: opted-in projectless). The
  // official context.paseo passed into each RPC handler and lifecycle hook
  // stays for hooks/config/hosts and single-target refresh; cross-host remote
  // reads keep the host-controlled hosts.client boundary (see OVERVIEW.md).
  const gateway = createPaseoGateway();
  const pendingStore = createPendingNativeCleanupStore();
  const guard = createArchiveGuard();

  // Task K: when a LOCAL parent transitions to archived, reclaim its children
  // on every registered online remote host through the same fail-closed guard.
  // v0.6.0: the ONLY trigger is the official `agent.archive.after` hook, which
  // hands the plugin the daemon-backed `context.paseo` for hosts.list /
  // hosts.client. The hook is the authoritative archive signal (it fires on
  // every archive transition, including ones the subscription stream may miss
  // during a reconnect), so the observer no longer dispatches reclaim work.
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
  const observer = createSessionObserver({ pendingStore });

  // Fix-ASC-Speedup §3: the observation-sequence gate shared by every repair /
  // cleanup task's live-list reader. Healthy only while the observation stream
  // is live; the sequence bumps on create/open/update/snapshot (never on this
  // plugin's own deletes), so a quiescent healthy stream reuses one full list.
  const liveListGuard: LiveListGuard = {
    getMutationSeq: () => observer.getMutationSeq(),
    isHealthy: () => observer.isObservationHealthy(),
    maxAgeMs: DEFAULT_LIVE_LIST_MAX_AGE_MS,
  };

  // Startup reconciliation: whichever of the queue load and the initial
  // gateway snapshot finishes first, reconcile once BOTH are ready so a
  // session resurrected before the load still gets dequeued. Zero disk I/O
  // when nothing indexed is queued.
  void pendingStore
    .load()
    .then(() => observer.reconcileResurrected())
    .catch((error) => {
      console.warn("[archived-session-cleanup] pending cleanup queue load failed", sanitizeErrorForLog(error));
    });

  // Read-only hooks: they ONLY update the in-memory session index so a
  // just-created/opened agent is known before subscription events arrive.
  // No background auto-archive hooks exist anymore — Paseo core owns
  // workspace/child archive cascades natively.
  const hookRemovers: Array<() => void> = [
    server.addHook("agent.create.after", async ({ agent }) => {
      observer.noteCreated(agent);
    }),
    server.addHook("agent.open.before", async ({ request }) => {
      observer.noteOpened(request);
      return undefined;
    }),
    // Cross-host child reclaim: the hook's `paseo` is recorded for the
    // debounced merged pass, which runs asynchronously after this handler
    // returns (the daemon keeps the hook's AbortController alive until the
    // plugin is disposed, and the reclaimer fails closed on its own dispose).
    // Z2-211-05: the reclaimer persists and logs every host/directory-level
    // warning and skipped host through the shared redaction funnel before it
    // resolves, so resolving outcomes are never silently discarded by this hook;
    // only a rejected promise still needs this catch.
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
      // Fix-ASC-Speedup §3: an observation error invalidates live-list reuse.
      observer.setObservationHealthy(false);
      // Dispatch 27: the gateway owns startup logging (one short line per retry,
      // a single full stack only at final failure, one line on success). This
      // callback no longer prints a duplicate stack on every retry; runtime
      // resync failures are surfaced by the gateway's own concise resync log.
    },
  });

  // Fix-ASC-Timeout: the single-flight background task manager. The factories
  // mirror the synchronous handlers' wiring exactly (same gateway, guarded
  // archiving, config-backed launch resolution, observer suppression and the
  // shared per-item audit writer). `context.paseo` is the plugin-level
  // singleton that stays alive after the fast op.start RPC returns, so the
  // background executor keeps a valid API until plugin unload.
  const operationManager = createOperationManager({
    createAuditDependencies: ({ paseo, signal, onProgress }) => ({
      paseo,
      gateway,
      pendingStore,
      env: process.env,
      signal,
      onProgress,
      liveListGuard,
      archiveAgent: (agentId, prefetchedAgents) =>
        guard.archiveAgentSafely({ paseo, gateway, agentId, prefetchedAgents }),
      launchResolver: createProviderLaunchResolver({ paseo }),
    }),
    createCleanupDependencies: ({ paseo, signal, onProgress }) => ({
      paseo,
      gateway,
      signal,
      onProgress,
      liveListGuard,
      onResult: appendCleanupResultAudit,
      suppressAgentDeletion: (agentId) => observer.suppressAgentDeletion(agentId),
      unsuppressAgentDeletion: (agentId) => observer.unsuppressAgentDeletion(agentId),
      launchResolver: createProviderLaunchResolver({ paseo }),
      env: process.env,
    }),
  });

  handleSanitized(server, listArchivedSessions, async (_input, context) => ({
    items: await listArchivedSessionsService(context.paseo, gateway),
  }));

  handleSanitized(server, cleanupArchivedSessions, async ({ agentIds }, context) => {
    const { results, truncated, remainingIds } = await cleanupArchivedSessionsService(agentIds, {
      paseo: context.paseo,
      gateway,
      liveListGuard,
      // Fix-ASC-Timeout: per-item immediate audit through the shared helper
      // (the former end-of-RPC loop is gone; a host timeout mid-batch can no
      // longer lose the already-executed records).
      onResult: appendCleanupResultAudit,
      // Registered before gateway.deleteAgent so the observer never enqueues
      // a residual for this plugin's own confirmed cleanup; rolled back if the
      // delete fails so a later genuine external deletion is not swallowed.
      suppressAgentDeletion: (agentId) => observer.suppressAgentDeletion(agentId),
      unsuppressAgentDeletion: (agentId) => observer.unsuppressAgentDeletion(agentId),
      // Task K: provider executables resolve from the Paseo daemon config
      // (one config read per RPC), fail-closed on config failures.
      launchResolver: createProviderLaunchResolver({ paseo: context.paseo }),
    });
    // A2-4.2: truncated/remainingIds travel with the completed part so the
    // client can queue the never-started ids for a user-visible continue.
    return { results, truncated, remainingIds };
  });

  handleSanitized(server, consistencyAuditRpc, async (_input, context) =>
    // G2-C: the dsh adapter resolves DSH_HOME from the daemon environment
    // (parity with dsh-orchestrator's resolveDshHome).
    runConsistencyAudit({ paseo: context.paseo, gateway, pendingStore, env: process.env }),
  );

  handleSanitized(server, consistencyRepairRpc, async (input, context) =>
    runConsistencyRepair(input, {
      paseo: context.paseo,
      gateway,
      pendingStore,
      liveListGuard,
      // G2-C: DSH_HOME-aware native root resolution for scans and deletes.
      env: process.env,
      // Orphan archiving goes through the manual-repair safety guard
      // (refresh + fail-closed status guard + real-time descendant protection),
      // never a bare context.paseo.agents.ref(agentId).archive(). A2-ASC-4:
      // the repair batch's ONE prefetched real-time full list is forwarded so
      // K archives cost one batch list fetch instead of K per-target fetches.
      archiveAgent: (agentId, prefetchedAgents) =>
        guard.archiveAgentSafely({ paseo: context.paseo, gateway, agentId, prefetchedAgents }),
      // Task K: config-backed provider executable resolution (fail-closed).
      launchResolver: createProviderLaunchResolver({ paseo: context.paseo }),
    }),
  );

  // Fix-ASC-Timeout: the three <50ms fast-return operation RPCs. The long work
  // runs in the plugin server's background task, not inside the host's 30s
  // RPC window; the client polls op.status and cooperatively cancels via
  // op.cancel.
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
    // ASC-02: stop() returns an awaitable observation-release settlement. Kick
    // it off first (no more callbacks/events), finish the other teardown, and
    // AWAIT it before gateway.dispose() closes the shared transport.
    const observationStopped = stopObservation();
    // Fix-ASC-Speedup §3: stop observation invalidates live-list reuse.
    observer.setObservationHealthy(false);
    for (const remove of hookRemovers) {
      try {
        remove();
      } catch {
        // already released
      }
    }
    // A2-4.3: cancel every pending reclaim debounce timer BEFORE the gateway
    // goes away, so no late cross-host RPC can fire against a disposed gateway.
    reclaimer.dispose();
    // Fix-ASC-Timeout: abort + await any in-flight background task BEFORE the
    // gateway is disposed, so no executor keeps deleting against a dead client.
    await operationManager.dispose();
    await observationStopped;
    await gateway.dispose();
  };
}
