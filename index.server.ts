import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  listArchivedSessions,
  type CleanupResult,
} from "./shared/contracts";
import { runConsistencyAudit, runConsistencyRepair } from "./server/audit/reconciler";
import {
  appendDeletionAuditEntry,
  type DeletionAuditStatus,
} from "./server/audit/audit-log";
import { createPaseoGateway } from "./server/paseo/gateway";
import { createProviderLaunchResolver } from "./server/provider-launch";
import { createArchiveGuard } from "./server/safety/archive-guard";
import { createCrossHostReclaimer } from "./server/state/cross-host-reclaim";
import { createPendingNativeCleanupStore } from "./server/state/pending-native-cleanup-store";
import { createSessionObserver } from "./server/state/session-observer";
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

export default function contribute(server: PluginServerContext) {
  // One managed gateway connection for delete + observation; read-only
  // queries use the official context.paseo passed into each RPC handler and
  // lifecycle hook (v0.6.0: no separate background API any more).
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

  // Startup reconciliation: whichever of the queue load and the initial
  // gateway snapshot finishes first, reconcile once BOTH are ready so a
  // session resurrected before the load still gets dequeued. Zero disk I/O
  // when nothing indexed is queued.
  void pendingStore
    .load()
    .then(() => observer.reconcileResurrected())
    .catch((error) => {
      console.warn("[archived-session-cleanup] pending cleanup queue load failed", error);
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
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      hookApi = context.paseo;
      void reclaimer.reclaimChildrenOfArchivedParent(agent.id).catch((error) =>
        console.warn("[archived-session-cleanup] cross-host reclaim failed", agent.id, error),
      );
    }),
  ];

  const stopObservation = gateway.startObservation({
    onSnapshot: (records) => observer.applySnapshot(records),
    onUpdate: (record) => observer.applyUpdate(record),
    onDeleted: (agentId) => {
      void observer.handleDeletion(agentId).catch((error) =>
        console.warn("[archived-session-cleanup] deletion handling failed", agentId, error),
      );
    },
    onError: (error) =>
      console.warn("[archived-session-cleanup] gateway observation error", error),
  });

  server.handle(listArchivedSessions, async (_input, context) => ({
    items: await listArchivedSessionsService(context.paseo, gateway),
  }));

  server.handle(cleanupArchivedSessions, async ({ agentIds }, context) => {
    const { results, truncated, remainingIds } = await cleanupArchivedSessionsService(agentIds, {
      paseo: context.paseo,
      gateway,
      // Registered before gateway.deleteAgent so the observer never enqueues
      // a residual for this plugin's own confirmed cleanup; rolled back if the
      // delete fails so a later genuine external deletion is not swallowed.
      suppressAgentDeletion: (agentId) => observer.suppressAgentDeletion(agentId),
      unsuppressAgentDeletion: (agentId) => observer.unsuppressAgentDeletion(agentId),
      // Task K: provider executables resolve from the Paseo daemon config
      // (one config read per RPC), fail-closed on config failures.
      launchResolver: createProviderLaunchResolver({ paseo: context.paseo }),
    });
    // Every cleanup result lands in the persistent audit log. Provider and
    // native id were pre-extracted BEFORE deletion and travel with the result,
    // so the audit never records nulls for a successfully deleted session.
    for (const result of results) {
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
      ).catch((error) =>
        console.warn("[archived-session-cleanup] audit log write failed", error),
      );
    }
    // A2-4.2: truncated/remainingIds travel with the completed part so the
    // client can queue the never-started ids for a user-visible continue.
    return { results, truncated, remainingIds };
  });

  server.handle(consistencyAuditRpc, async (_input, context) =>
    // G2-C: the dsh adapter resolves DSH_HOME from the daemon environment
    // (parity with dsh-orchestrator's resolveDshHome).
    runConsistencyAudit({ paseo: context.paseo, gateway, pendingStore, env: process.env }),
  );

  server.handle(consistencyRepairRpc, async (input, context) =>
    runConsistencyRepair(input, {
      paseo: context.paseo,
      gateway,
      pendingStore,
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

  return async () => {
    stopObservation();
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
    await gateway.dispose();
  };
}