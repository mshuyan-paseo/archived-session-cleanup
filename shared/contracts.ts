import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * P2-C: one cleanup RPC carries at most this many agent ids. A large
 * selection is split into batches by the client (CLIENT_BATCH_SIZE=25) so a
 * single request can never become an unbounded, timeout-prone mega-call. The
 * server contract rejects an over-limit batch outright; the consistency repair
 * RPC applies the same cap to its confirmed hard-delete targets.
 */
export const MAX_BATCH_SIZE = 200;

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
  /** Pre-extracted before deletion so the audit log never records nulls. */
  provider: z.string().nullable(),
  nativeSessionId: z.string().nullable(),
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
    agentIds: z.array(z.string()).min(1).max(MAX_BATCH_SIZE),
  }),
  output: z.object({
    results: z.array(cleanupResultSchema),
    /**
     * A2-4.2: the server stops starting new items once the batch time budget
     * is exhausted. `truncated` marks that early stop and `remainingIds` lists
     * the never-started ids in input order so the client can offer a continue.
     * Defaults keep responses from older servers (without these fields) valid.
     */
    truncated: z.boolean().default(false),
    remainingIds: z.array(z.string()).default([]),
  }),
});

export type ArchivedSessionItem = z.output<typeof archivedSessionItemSchema>;
export type CleanupResult = z.output<typeof cleanupResultSchema>;

// ---------------------------------------------------------------------------
// Consistency audit & repair (4 categories after task K)
// ---------------------------------------------------------------------------

export const auditCategorySchema = z.enum([
  "orphanWorkspaceAgents",
  "crossHostOrphanChildren",
  "ephemeralOrphans",
  "uncleanedNativeResiduals",
]);

export const orphanWorkspaceAgentSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  workspaceId: z.string().nullable(),
  reason: z.enum(["workspace_archived", "workspace_missing"]),
});

/**
 * Task K: an unarchived local agent whose parent lives on ANOTHER host
 * (`paseo.parent-server-id` label != self). `orphan` = the parent was verified
 * archived or missing on its host; `unverified` = the parent host is
 * unregistered/offline or the query failed — never repairable until verified.
 */
export const crossHostOrphanChildSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  parentAgentId: z.string(),
  parentServerId: z.string(),
  parentHostLabel: z.string().nullable(),
  classification: z.enum(["orphan", "unverified"]),
  reason: z.enum([
    "parent_archived",
    "parent_missing",
    "parent_host_unregistered",
    "parent_host_offline",
    "parent_query_failed",
    "parent_agent_id_missing",
  ]),
});

export const ephemeralOrphanItemSchema = z.object({
  provider: z.string(),
  nativeSessionId: z.string(),
  reason: z.string(),
  detail: z.string().nullable(),
});

/**
 * CL-F4: orphan reasons that are STRICTLY limited to the manual
 * "audit → user clicks repair" flow (preview + explicit confirmation).
 * They are never consumed by any automatic sweep: the cleanup batch only
 * deletes real Paseo records, the residual queue only holds externally
 * deleted agents' native sessions, and the cross-host reclaimer only
 * archives. `brain_orphan` directories may contain `.user_uploaded/` or
 * `scratch/` user work files, so the UI must warn before confirmation.
 */
export const MANUAL_ONLY_ORPHAN_REASONS = ["brain_orphan", "jetbox_tmp_orphan"] as const;
export type ManualOnlyOrphanReason = (typeof MANUAL_ONLY_ORPHAN_REASONS)[number];

export function isManualOnlyOrphanReason(reason: string): reason is ManualOnlyOrphanReason {
  return (MANUAL_ONLY_ORPHAN_REASONS as readonly string[]).includes(reason);
}

/**
 * A native residual whose Paseo record was deleted externally and whose
 * native session has not been cleaned yet (bounded persistent queue).
 */
export const uncleanedNativeResidualSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  nativeSessionId: z.string(),
  detectedAt: z.string(),
  lastError: z.string().nullable(),
});

export const auditCountsSchema = z.object({
  orphanWorkspaceAgents: z.number(),
  crossHostOrphanChildren: z.number(),
  ephemeralOrphans: z.number(),
  uncleanedNativeResiduals: z.number(),
});

export const consistencyAuditRpc = defineRpc({
  name: "archived-cleanup.audit",
  input: z.object({}),
  output: z.object({
    generatedAt: z.string(),
    counts: auditCountsSchema,
    orphanWorkspaceAgents: z.array(orphanWorkspaceAgentSchema),
    crossHostOrphanChildren: z.array(crossHostOrphanChildSchema),
    ephemeralOrphans: z.array(ephemeralOrphanItemSchema),
    uncleanedNativeResiduals: z.array(uncleanedNativeResidualSchema),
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

/**
 * 218-A / ASC-Z2-01: stable confirmation fingerprint of ONE residual queue generation. The
 * preview returns these alongside its repair report; the confirm request sends the exact
 * fingerprints the user saw. The execution only deletes a residual whose live snapshot AND
 * current pendingStore entry still match the confirmed provider/nativeSessionId/detectedAt.
 */
export const residualGenerationSchema = z.object({
  agentId: z.string().min(1),
  // 224-B / ASC-02: the v0.2.0 ledger migration historically produced provider:"" for
  // entries whose legacy record lacked a provider; the pending queue reader also accepts
  // detectedAt:"". A fingerprint is only compared for equality, so both legacy empty
  // strings must stay representable exactly like uncleanedNativeResidualSchema. The
  // identity fields that real legacy data always carried stay non-empty.
  provider: z.string(),
  nativeSessionId: z.string().min(1),
  detectedAt: z.string(),
});

export const consistencyRepairRpc = defineRpc({
  name: "archived-cleanup.repair",
  input: z
    .object({
      categories: z.array(auditCategorySchema).min(1),
      dryRun: z.boolean().default(true),
      /**
       * P4 hard-delete gate: required (non-empty) when executing irreversible
       * categories (`ephemeralOrphans`, `uncleanedNativeResiduals`) with
       * `dryRun: false`. Only targetIds in this set may be deleted. The list
       * is capped at MAX_BATCH_SIZE so one repair RPC stays within the same
       * time budget as a cleanup batch (the client splits larger previews).
       */
      confirmTargetIds: z.array(z.string()).max(MAX_BATCH_SIZE).optional(),
      /** Optional per-residual generation fingerprints captured from the dry-run preview. */
      confirmResidualGenerations: z.array(residualGenerationSchema).max(MAX_BATCH_SIZE).optional(),
    })
    .superRefine((value, ctx) => {
      const irreversible =
        value.categories.includes("ephemeralOrphans") ||
        value.categories.includes("uncleanedNativeResiduals");
      if (
        value.dryRun === false &&
        irreversible &&
        (!value.confirmTargetIds || value.confirmTargetIds.length === 0)
      ) {
        ctx.addIssue({
          code: "custom",
          message:
            "Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation",
          path: ["confirmTargetIds"],
        });
      }
    }),
  output: z.object({
    dryRun: z.boolean(),
    results: z.array(repairResultSchema),
    /**
     * Current residual generations observed by this run (dry-run previews include them so the
     * client can bind a later confirmation to exactly what the user was shown).
     */
    residualGenerations: z.array(residualGenerationSchema).optional(),
  }),
});

export type AuditCategory = z.output<typeof auditCategorySchema>;
export type OrphanWorkspaceAgent = z.output<typeof orphanWorkspaceAgentSchema>;
export type CrossHostOrphanChild = z.output<typeof crossHostOrphanChildSchema>;
export type EphemeralOrphanItem = z.output<typeof ephemeralOrphanItemSchema>;
export type UncleanedNativeResidual = z.output<typeof uncleanedNativeResidualSchema>;
export type AuditCounts = z.output<typeof auditCountsSchema>;
export type ConsistencyAuditReport = z.output<typeof consistencyAuditRpc.output>;
export type RepairResult = z.output<typeof repairResultSchema>;
export type ConsistencyRepairReport = z.output<typeof consistencyRepairRpc.output>;
export type ResidualGeneration = z.output<typeof residualGenerationSchema>;

// ---------------------------------------------------------------------------
// Fix-ASC-Timeout: server-side single-flight background operations.
//
// The Paseo host (plugins/runtime.js REQUEST_TIMEOUT_MS = 30_000, unchanged
// since 0.21.5) hard-caps
// every plugin RPC at 30 seconds and never sends a cancellation signal to the
// plugin, so a long synchronous repair/cleanup call was rejected by the host
// while the plugin kept deleting in the background. The three RPCs below are
// all <50ms fast-return: `op.start` validates + registers a background task
// and returns its snapshot immediately, `op.status` polls progress, and
// `op.cancel` requests cooperative cancellation. The four legacy RPCs above
// stay 100% backward compatible (their synchronous budgets converge to 20s).
// ---------------------------------------------------------------------------

/**
 * Upper bound of targets submitted to ONE background operation. The client
 * submits the whole selection at once (no more 25-id client batching); the
 * server-side task is bounded by this cap plus cooperative cancellation, not
 * by the host's 30s RPC timeout.
 */
export const MAX_OPERATION_TARGETS = 2000;

export const operationKindSchema = z.enum(["audit", "repair", "cleanup"]);
export const operationStatusSchema = z.enum(["running", "completed", "cancelled", "failed"]);
export const operationPhaseSchema = z.enum(["scanning", "running", "finalizing"]);

export const operationProgressSchema = z.object({
  phase: operationPhaseSchema,
  processed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
  succeeded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  detail: z.string().nullable(),
});

export const operationSnapshotSchema = z.object({
  id: z.string(),
  kind: operationKindSchema,
  status: operationStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  cancelRequested: z.boolean(),
  progress: operationProgressSchema,
  error: z.string().nullable(),
  categories: z.array(auditCategorySchema).optional(),
  dryRun: z.boolean().optional(),
  auditReport: consistencyAuditRpc.output.nullable(),
  repairReport: consistencyRepairRpc.output.nullable(),
  cleanupResults: z.array(cleanupResultSchema).nullable(),
  /**
   * Submitted cleanup target ids (cleanup kind only; null for audit/repair).
   * A screen re-entering mid-task adopts the running operation through
   * op.status; carrying the submitted ids lets a later cancel/failure keep the
   * unprocessed remainder continuable. Defaults to null so snapshots produced
   * by older servers (without the field) stay valid.
   */
  agentIds: z.array(z.string()).nullable().default(null),
});

/**
 * The repair variant keeps EXACTLY the same irreversible-confirmation gate as
 * `consistencyRepairRpc.input` (.superRefine): dryRun:false with an
 * irreversible category requires a non-empty confirmTargetIds list.
 */
const operationRepairInputSchema = z
  .object({
    kind: z.literal("repair"),
    categories: z.array(auditCategorySchema).min(1),
    dryRun: z.boolean().default(true),
    confirmTargetIds: z.array(z.string()).max(MAX_OPERATION_TARGETS).optional(),
    confirmResidualGenerations: z.array(residualGenerationSchema).max(MAX_OPERATION_TARGETS).optional(),
  })
  .superRefine((value, ctx) => {
    const irreversible =
      value.categories.includes("ephemeralOrphans") ||
      value.categories.includes("uncleanedNativeResiduals");
    if (
      value.dryRun === false &&
      irreversible &&
      (!value.confirmTargetIds || value.confirmTargetIds.length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation",
        path: ["confirmTargetIds"],
      });
    }
  });

export const startOperationRpc = defineRpc({
  name: "archived-cleanup.op.start",
  input: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("audit") }),
    operationRepairInputSchema,
    z.object({
      kind: z.literal("cleanup"),
      agentIds: z.array(z.string()).min(1).max(MAX_OPERATION_TARGETS),
    }),
  ]),
  output: z.object({ operation: operationSnapshotSchema }),
});

export const getOperationStatusRpc = defineRpc({
  name: "archived-cleanup.op.status",
  input: z.object({ operationId: z.string().optional() }),
  output: z.object({ operation: operationSnapshotSchema.nullable() }),
});

export const cancelOperationRpc = defineRpc({
  name: "archived-cleanup.op.cancel",
  input: z.object({ operationId: z.string().min(1) }),
  output: z.object({ operation: operationSnapshotSchema.nullable() }),
});

export type OperationKind = z.output<typeof operationKindSchema>;
export type OperationStatus = z.output<typeof operationStatusSchema>;
export type OperationPhase = z.output<typeof operationPhaseSchema>;
export type OperationProgress = z.output<typeof operationProgressSchema>;
export type OperationSnapshot = z.output<typeof operationSnapshotSchema>;
/** Client-side start input (dryRun may be omitted; the schema defaults it). */
export type OperationStartInput = z.input<typeof startOperationRpc.input>;
/** Parsed start request as the server handler receives it. */
export type OperationStartRequest = z.output<typeof startOperationRpc.input>;
