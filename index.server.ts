import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  listArchivedSessions,
  unarchiveArchivedSessions,
  type CleanupResult,
} from "./shared/contracts";
import { runConsistencyAudit, runConsistencyRepair } from "./server/audit/reconciler";
import {
  appendDeletionAuditEntry,
  type DeletionAuditStatus,
} from "./server/audit/audit-log";
import { createPaseoGateway } from "./server/paseo/gateway";
import { createArchiveGuard } from "./server/safety/archive-guard";
import { createPendingNativeCleanupStore } from "./server/state/pending-native-cleanup-store";
import { createSessionObserver } from "./server/state/session-observer";
import {
  cleanupArchivedSessions as cleanupArchivedSessionsService,
  listArchivedSessions as listArchivedSessionsService,
  unarchiveArchivedSessions as unarchiveArchivedSessionsService,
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
  // One managed gateway connection for delete/restore/observation; read-only
  // queries use the official context.paseo passed into each RPC handler.
  const gateway = createPaseoGateway();
  const pendingStore = createPendingNativeCleanupStore();
  const observer = createSessionObserver({ pendingStore });
  const guard = createArchiveGuard();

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
    const results = await cleanupArchivedSessionsService(agentIds, {
      paseo: context.paseo,
      gateway,
      // Registered before gateway.deleteAgent so the observer never enqueues
      // a residual for this plugin's own confirmed cleanup; rolled back if the
      // delete fails so a later genuine external deletion is not swallowed.
      suppressAgentDeletion: (agentId) => observer.suppressAgentDeletion(agentId),
      unsuppressAgentDeletion: (agentId) => observer.unsuppressAgentDeletion(agentId),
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
    return { results };
  });

  server.handle(unarchiveArchivedSessions, async ({ agentIds }, context) => ({
    results: await unarchiveArchivedSessionsService(agentIds, {
      paseo: context.paseo,
      gateway,
    }),
  }));

  server.handle(consistencyAuditRpc, async (_input, context) =>
    runConsistencyAudit({ paseo: context.paseo, gateway, pendingStore }),
  );

  server.handle(consistencyRepairRpc, async (input, context) =>
    runConsistencyRepair(input, {
      paseo: context.paseo,
      gateway,
      pendingStore,
      // Orphan archiving goes through the manual-repair safety guard
      // (refresh + fail-closed status guard + real-time descendant protection),
      // never a bare context.paseo.agents.ref(agentId).archive().
      archiveAgent: (agentId) =>
        guard.archiveAgentSafely({ paseo: context.paseo, gateway, agentId }),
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
    await gateway.dispose();
  };
}