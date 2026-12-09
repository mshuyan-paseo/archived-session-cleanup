import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  listArchivedSessions,
  unarchiveArchivedSessions,
} from "./shared/contracts";
import { runConsistencyAudit, runConsistencyRepair } from "./server/audit/reconciler";
import { getAdapter } from "./server/adapters/registry";
import { startLifecycleGuard } from "./server/guard/lifecycle-guard";
import { createLedgerStore } from "./server/ledger/store";
import {
  cleanupArchivedSessions as cleanupArchivedSessionsService,
  listArchivedSessions as listArchivedSessionsService,
  unarchiveArchivedSessions as unarchiveArchivedSessionsService,
} from "./server/service";
import { readAgentRecords } from "./server/storage";

export default function contribute(server: PluginServerContext) {
  const ledger = createLedgerStore();
  void ledger.load().catch((error) => {
    console.warn("[archived-session-cleanup] ledger load failed", error);
  });

  // The guard is an enhancement layered over the original cleanup/restore
  // RPCs; if lifecycle hooks are unavailable the core keeps working.
  let guardDispose: (() => void) | null = null;
  try {
    guardDispose = startLifecycleGuard(server, { ledger });
  } catch (error) {
    console.warn("[archived-session-cleanup] lifecycle guard unavailable", error);
  }

  server.handle(listArchivedSessions, async () => ({
    items: await listArchivedSessionsService(),
  }));

  server.handle(cleanupArchivedSessions, async ({ agentIds }) => {
    const results = await cleanupArchivedSessionsService(agentIds, {
      // Mark the native deletion complete before `paseo agent delete` emits
      // agent_deleted, so the guard never deletes the native session twice.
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
      archiveAgent: async (agentId) => {
        await context.paseo.agents.ref(agentId).archive();
      },
    }),
  );

  return () => {
    guardDispose?.();
  };
}