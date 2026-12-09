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
import { extractNativeSessionId } from "./server/adapters/extract";
import { getAdapter } from "./server/adapters/registry";
import { startLifecycleGuard, type LifecycleGuardHandle } from "./server/guard/lifecycle-guard";
import { createLedgerStore } from "./server/ledger/store";
import {
  cleanupArchivedSessions as cleanupArchivedSessionsService,
  listArchivedSessions as listArchivedSessionsService,
  unarchiveArchivedSessions as unarchiveArchivedSessionsService,
} from "./server/service";
import { readAgentRecords } from "./server/storage";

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
  const ledger = createLedgerStore();
  void ledger.load().catch((error) => {
    console.warn("[archived-session-cleanup] ledger load failed", error);
  });

  // The guard is an enhancement layered over the original cleanup/restore
  // RPCs; if lifecycle hooks are unavailable the core keeps working.
  let guard: LifecycleGuardHandle | null = null;
  try {
    guard = startLifecycleGuard(server, { ledger });
  } catch (error) {
    console.warn("[archived-session-cleanup] lifecycle guard unavailable", error);
  }

  server.handle(listArchivedSessions, async () => ({
    items: await listArchivedSessionsService(),
  }));

  server.handle(cleanupArchivedSessions, async ({ agentIds }) => {
    const results = await cleanupArchivedSessionsService(agentIds, {
      // Mark the native deletion complete before `paseo agent delete` emits
      // agent_deleted, so the guard never treats the residual as pending.
      onProviderDeleted: async (agentId) => {
        await ledger
          .patch(agentId, { nativeSyncState: "hard_deleted", lastError: null })
          .catch(() => {});
      },
    });
    for (const result of results) {
      if (result.status === "deleted") {
        void ledger
          .patch(result.agentId, {
            deletedAt: new Date().toISOString(),
            nativeSyncState: "hard_deleted",
            lastError: null,
          })
          .catch(() => {});
      }
    }
    // P2/P4: every cleanup result lands in the persistent audit log so no
    // deletion happens without a durable manifest.
    const records = await readAgentRecords().catch(() => []);
    for (const result of results) {
      const record = records.find((candidate) => candidate.id === result.agentId);
      const entry = ledger.get(result.agentId);
      await appendDeletionAuditEntry(
        {
          timestamp: new Date().toISOString(),
          source: "cleanup_rpc",
          category: "archivedSessions",
          targetId: result.agentId,
          provider: record?.provider ?? entry?.provider ?? null,
          nativeSessionId:
            (record ? extractNativeSessionId(record) : null) ?? entry?.nativeSessionId ?? null,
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

  server.handle(unarchiveArchivedSessions, async ({ agentIds }) => {
    const results = await unarchiveArchivedSessionsService(agentIds);
    const restored = results.filter((result) => result.status === "unarchived");
    if (restored.length > 0) {
      const records = await readAgentRecords().catch(() => []);
      for (const result of restored) {
        void ledger
          .patch(result.agentId, { archivedAt: null, nativeSyncState: "active" })
          .catch(() => {});
        const record = records.find((candidate) => candidate.id === result.agentId);
        const adapter = record ? getAdapter(record.provider) : null;
        if (record && adapter?.unarchiveNative) {
          const nativeSessionId = adapter.extractNativeSessionId(record);
          if (nativeSessionId) {
            void adapter
              .unarchiveNative({ record, nativeSessionId })
              .catch((error) =>
                console.warn("[archived-session-cleanup] native unarchive failed", error),
              );
          }
        }
      }
    }
    return { results };
  });

  server.handle(consistencyAuditRpc, async () => runConsistencyAudit({ ledger }));

  server.handle(consistencyRepairRpc, async (input, context) =>
    runConsistencyRepair(input, {
      ledger,
      // P5: orphan archiving goes through the guard's unified safety contract
      // (refresh + fail-closed status guard + descendant protection), never a
      // bare context.paseo.agents.ref(agentId).archive().
      archiveAgent: guard
        ? (agentId) => guard!.archiveAgentSafely(context.paseo, agentId)
        : undefined,
    }),
  );

  return () => {
    guard?.dispose();
  };
}