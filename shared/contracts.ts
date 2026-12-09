import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const archivedSessionItemSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  cwd: z.string(),
  archivedAt: z.string(),
});

export const cleanupResultSchema = z.object({
  agentId: z.string(),
  status: z.enum([
    "deleted",
    "not_found",
    "not_archived",
    "provider_unsupported",
    "provider_shared",
    "provider_failed",
    "paseo_failed",
  ]),
  providerDeleted: z.boolean(),
  paseoDeleted: z.boolean(),
  error: z.string().nullable(),
});

export const listArchivedSessions = defineRpc({
  name: "archived-cleanup.list",
  input: z.object({}),
  output: z.object({
    items: z.array(archivedSessionItemSchema),
  }),
});

export const cleanupArchivedSessions = defineRpc({
  name: "archived-cleanup.cleanup",
  input: z.object({
    agentIds: z.array(z.string()).min(1),
  }),
  output: z.object({
    results: z.array(cleanupResultSchema),
  }),
});

export const unarchiveResultSchema = z.object({
  agentId: z.string(),
  status: z.enum(["unarchived", "not_found", "failed"]),
  error: z.string().nullable(),
});

export const unarchiveArchivedSessions = defineRpc({
  name: "archived-cleanup.unarchive",
  input: z.object({
    agentIds: z.array(z.string()).min(1),
  }),
  output: z.object({
    results: z.array(unarchiveResultSchema),
  }),
});

export type ArchivedSessionItem = z.output<typeof archivedSessionItemSchema>;
export type CleanupResult = z.output<typeof cleanupResultSchema>;
export type UnarchiveResult = z.output<typeof unarchiveResultSchema>;

// ---------------------------------------------------------------------------
// Consistency audit & repair (module 4)
// ---------------------------------------------------------------------------

export const auditCategorySchema = z.enum([
  "orphanWorkspaceAgents",
  "unsyncedNativeArchives",
  "ephemeralOrphans",
  "pendingDeleteRetries",
]);

export const orphanWorkspaceAgentSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  workspaceId: z.string().nullable(),
  reason: z.enum(["workspace_archived", "workspace_missing"]),
});

export const unsyncedNativeArchiveSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  nativeSessionId: z.string(),
});

export const ephemeralOrphanItemSchema = z.object({
  provider: z.string(),
  nativeSessionId: z.string(),
  reason: z.string(),
  detail: z.string().nullable(),
});

export const pendingDeleteRetrySchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  nativeSessionId: z.string().nullable(),
  retryCount: z.number(),
  lastError: z.string().nullable(),
});

export const auditCountsSchema = z.object({
  orphanWorkspaceAgents: z.number(),
  unsyncedNativeArchives: z.number(),
  ephemeralOrphans: z.number(),
  pendingDeleteRetries: z.number(),
});

export const consistencyAuditRpc = defineRpc({
  name: "archived-cleanup.audit",
  input: z.object({}),
  output: z.object({
    generatedAt: z.string(),
    counts: auditCountsSchema,
    orphanWorkspaceAgents: z.array(orphanWorkspaceAgentSchema),
    unsyncedNativeArchives: z.array(unsyncedNativeArchiveSchema),
    ephemeralOrphans: z.array(ephemeralOrphanItemSchema),
    pendingDeleteRetries: z.array(pendingDeleteRetrySchema),
    /** Read/scan problems surfaced to the UI instead of being swallowed (G3). */
    warnings: z.array(z.string()).default([]),
  }),
});

export const repairResultSchema = z.object({
  category: auditCategorySchema,
  targetId: z.string(),
  action: z.string(),
  status: z.enum(["planned", "repaired", "skipped", "failed"]),
  error: z.string().nullable(),
});

export const consistencyRepairRpc = defineRpc({
  name: "archived-cleanup.repair",
  input: z.object({
    categories: z.array(auditCategorySchema).min(1),
    dryRun: z.boolean().default(true),
    /**
     * P4 hard-delete gate: required (non-empty) when executing irreversible
     * categories (`ephemeralOrphans`, `pendingDeleteRetries`) with
     * `dryRun: false`. Only targetIds in this set may be deleted.
     */
    confirmTargetIds: z.array(z.string()).optional(),
  }),
  output: z.object({
    dryRun: z.boolean(),
    results: z.array(repairResultSchema),
  }),
});

export type AuditCategory = z.output<typeof auditCategorySchema>;
export type OrphanWorkspaceAgent = z.output<typeof orphanWorkspaceAgentSchema>;
export type UnsyncedNativeArchive = z.output<typeof unsyncedNativeArchiveSchema>;
export type EphemeralOrphanItem = z.output<typeof ephemeralOrphanItemSchema>;
export type PendingDeleteRetry = z.output<typeof pendingDeleteRetrySchema>;
export type AuditCounts = z.output<typeof auditCountsSchema>;
export type ConsistencyAuditReport = z.output<typeof consistencyAuditRpc.output>;
export type RepairResult = z.output<typeof repairResultSchema>;
export type ConsistencyRepairReport = z.output<typeof consistencyRepairRpc.output>;
