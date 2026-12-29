import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// ---------------------------------------------------------------------------
// 229-5 (R86): residual ledger references, read-only receipts and notices.
//
// Additive only: every field below is optional on the existing result/audit
// shapes, so an older server (which never sends them) keeps parsing and an
// older client keeps compiling. The ONLY way to confirm cleanup of a persisted
// residual is `residualRefSchema` (`recordId` + `generation`): `recordId`
// carries a random component, so a confirmation captured before a corrupt
// ledger rebuild can never match the rebuilt record.
// ---------------------------------------------------------------------------

/** Stable identity of ONE residual ledger record generation. */
export const residualRefSchema = z.object({
  recordId: z.string().min(1),
  generation: z.number().int().positive(),
});

/** Redacted relative residue label shown to the user (never raw secrets/paths). */
export const residueViewSchema = z.object({
  category: z.string(),
  location: z.string(),
});

/** The only three persisted residual states (no persisted native_clean). */
export const residualStateSchema = z.enum(["pending", "purging", "needs_attention"]);

/**
 * Truthful notice attached when the native session is gone but ancillary data
 * (Antigravity brain/annotations/implicit/presence/jetbox …) still exists.
 * `message` is "会话已删除，仍有附属数据"; `hint` points at 一致性体检.
 */
export const recordNoticeSchema = z.object({
  code: z.literal("deleted_with_ancillary_residue"),
  message: z.string(),
  hint: z.string().default(""),
  categories: z.array(z.string()).default([]),
  residues: z.array(residueViewSchema).default([]),
});

/** Result/receipt vocabulary of the 229-5 record engine (server/cleanup/types.ts). */
export const recordReceiptStatusSchema = z.enum([
  "deleted",
  "verified_absent",
  "reopened",
  "needs_attention",
  "failed",
  "cancelled",
  "skipped",
]);

/**
 * Authoritative per-target receipt returned by the record engine. New servers
 * attach it to cleanup/repair rows and return it from the re-check RPC; older
 * servers omit it and new clients fall back to the legacy status fields.
 */
export const recordReceiptSchema = z.object({
  targetId: z.string(),
  ref: residualRefSchema.optional(),
  status: recordReceiptStatusSchema,
  providerDeleted: z.boolean(),
  paseoDeleted: z.boolean(),
  /**
   * R137 / ASC-1: true when the native provider data was permanently deleted
   * but the Paseo-side finish is cancelled/refused/failed. Archived-cleanup
   * receipts emit it explicitly (true/false); Residual/ephemeral cleanup receipts and older servers may omit it (undefined = not applicable or
   * legacy, never inferred as partial).
   */
  partialDeletion: z.boolean().optional(),
  nativeClean: z.boolean(),
  error: z.string().nullable(),
  /** Machine-readable reason: not_found | stale | state | purging | guard | not_allowed | persistence | residue_present | inspect_retryable | not_needs_attention | refused text … */
  reason: z.string().optional(),
  residues: z.array(residueViewSchema).optional(),
  notice: recordNoticeSchema.optional(),
  attemptId: z.string().optional(),
  recovered: z.boolean().optional(),
});

/** Runtime guard for the confirmation identity (both fields must be valid). */
export function isResidualRef(value: unknown): value is z.output<typeof residualRefSchema> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { recordId?: unknown; generation?: unknown };
  return (
    typeof candidate.recordId === "string" &&
    candidate.recordId.length > 0 &&
    typeof candidate.generation === "number" &&
    Number.isInteger(candidate.generation) &&
    candidate.generation > 0
  );
}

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
  /**
   * R137 / ASC-1: explicit partial-deletion marker. Archived-cleanup service results always emit this boolean; older servers omit it.
   */
  partialDeletion: z.boolean().optional(),
  error: z.string().nullable(),
  /** Pre-extracted before deletion so the audit log never records nulls. */
  provider: z.string().nullable(),
  nativeSessionId: z.string().nullable(),
  /**
   * 229-5: authoritative engine receipt (deleted / failed / needs_attention /
   * cancelled / skipped + redacted reason, blocking residues and ancillary
   * notice). Older servers omit it; legacy `status`/`error` stay populated for
   * display compatibility and fallback.
   */
  receipt: recordReceiptSchema.optional(),
});

export const listArchivedSessions = defineRpc({
  name: "archived-cleanup.list",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    items: z.array(archivedSessionItemSchema),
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
  /**
   * 229-5 additive fields (absent on older servers):
   * - `ref`: ledger identity required to confirm cleanup of this record;
   * - `state`: pending (待清理) | purging (清理中) | needs_attention (需处理);
   * - `reason`: redacted explanation for needs_attention / last failure;
   * - `residueLocations`: redacted relative labels where residue remains.
   * A needs_attention record without `ref` cannot be re-checked or confirmed.
   */
  ref: residualRefSchema.optional(),
  state: residualStateSchema.optional(),
  reason: z.string().nullable().optional(),
  residueLocations: z.array(residueViewSchema).optional(),
});

export const auditCountsSchema = z.object({
  orphanWorkspaceAgents: z.number(),
  crossHostOrphanChildren: z.number(),
  ephemeralOrphans: z.number(),
  uncleanedNativeResiduals: z.number(),
});

/**
 * Result schema of a read-only consistency audit. Kept as a standalone schema
 * (dispatch 240-J-r2 removed the synchronous `archived-cleanup.audit` RPC):
 * the audit is exposed only through the background `op.start` (`kind:"audit"`)
 * snapshot's `auditReport`.
 */
export const consistencyAuditReportSchema = z.object({
  generatedAt: z.string(),
  counts: auditCountsSchema,
  orphanWorkspaceAgents: z.array(orphanWorkspaceAgentSchema),
  crossHostOrphanChildren: z.array(crossHostOrphanChildSchema),
  ephemeralOrphans: z.array(ephemeralOrphanItemSchema),
  uncleanedNativeResiduals: z.array(uncleanedNativeResidualSchema),
  /** Read/scan problems surfaced to the UI instead of being swallowed (G3). */
  warnings: z.array(z.string()).default([]),
});

export const repairResultSchema = z.object({
  category: auditCategorySchema,
  targetId: z.string(),
  action: z.string(),
  status: z.enum(["planned", "repaired", "skipped", "failed"]),
  error: z.string().nullable(),
  /**
   * 229-5: a dry-run preview row for a persisted residual carries the ledger
   * `ref` the user is confirming. Planned rows without a valid `ref` must not
   * be confirmed by new clients (old servers never send it).
   */
  ref: residualRefSchema.optional(),
  /** Ledger state observed by the preview (planned rows are pending). */
  state: residualStateSchema.optional(),
  /** Preview reason for rows that cannot be acted on (needs_attention etc.). */
  reason: z.string().optional(),
  /** Blocking residues observed by the preview (redacted labels). */
  residues: z.array(residueViewSchema).optional(),
  /**
   * 229-5: authoritative executor receipt for an executed row (residual
   * cleanup). Status mapping for the legacy `status` field:
   * deleted/verified_absent → repaired; failed → failed; everything else →
   * skipped. Older servers omit it.
   */
  receipt: recordReceiptSchema.optional(),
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

/**
 * Result schema of a background consistency repair. Kept as a standalone
 * schema (dispatch 240-J-r2 removed the synchronous `archived-cleanup.repair`
 * RPC): repair is exposed only through `op.start` (`kind:"repair"`) and its
 * snapshot's `repairReport`.
 */
export const consistencyRepairReportSchema = z.object({
  dryRun: z.boolean(),
  results: z.array(repairResultSchema),
  /**
   * Current residual generations observed by this run (dry-run previews include them so the
   * client can bind a later confirmation to exactly what the user was shown).
   */
  residualGenerations: z.array(residualGenerationSchema).optional(),
});

/**
 * 229-5 E10: user-triggered "重新检查" for one `needs_attention` ledger record.
 * Read-only inspect only — it NEVER purges anything. The returned receipt tells
 * the client what happened:
 *  - verified_absent: residue verified gone, record removed (notice may be set);
 *  - reopened: residue still present (reason "residue_present") or retryable
 *    unknown (reason "inspect_retryable") → record is pending again, but no
 *    purge was started: the user still has to preview + confirm to delete;
 *  - needs_attention: still blocked, reason/residues updated;
 *  - skipped: not_found / not_needs_attention / state changed → refresh;
 *  - failed: the write or check failed, nothing was deleted.
 */
export const recheckResidualRpc = defineRpc({
  name: "archived-cleanup.residual.recheck",
  permissions: ["daemon.manage"],
  input: residualRefSchema,
  output: z.object({ receipt: recordReceiptSchema }),
});

export type AuditCategory = z.output<typeof auditCategorySchema>;
export type OrphanWorkspaceAgent = z.output<typeof orphanWorkspaceAgentSchema>;
export type CrossHostOrphanChild = z.output<typeof crossHostOrphanChildSchema>;
export type EphemeralOrphanItem = z.output<typeof ephemeralOrphanItemSchema>;
export type UncleanedNativeResidual = z.output<typeof uncleanedNativeResidualSchema>;
export type AuditCounts = z.output<typeof auditCountsSchema>;
export type ConsistencyAuditReport = z.output<typeof consistencyAuditReportSchema>;
export type RepairResult = z.output<typeof repairResultSchema>;
export type ConsistencyRepairReport = z.output<typeof consistencyRepairReportSchema>;
export type ResidualGeneration = z.output<typeof residualGenerationSchema>;
export type ResidualRef = z.output<typeof residualRefSchema>;
export type ResidueView = z.output<typeof residueViewSchema>;
export type ResidualState = z.output<typeof residualStateSchema>;
export type RecordNotice = z.output<typeof recordNoticeSchema>;
export type RecordReceiptStatus = z.output<typeof recordReceiptStatusSchema>;
export type RecordReceipt = z.output<typeof recordReceiptSchema>;
export type ResidualRecheckReport = z.output<typeof recheckResidualRpc.output>;

/**
 * R137 / ASC-1: operation-level summary of an archived cleanup snapshot.
 * Counts are derived from the settled results; the id lists identify exactly
 * which native sessions were deleted and which still need Paseo-side finish.
 */
export const cleanupSummarySchema = z.object({
  submitted: z.number().int().nonnegative(),
  processed: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  providerDeletedCount: z.number().int().nonnegative(),
  paseoDeletedCount: z.number().int().nonnegative(),
  partialDeletionCount: z.number().int().nonnegative(),
  providerDeletedAgentIds: z.array(z.string()),
  partialDeletionAgentIds: z.array(z.string()),
});

export type CleanupSummary = z.output<typeof cleanupSummarySchema>;

/**
 * R137 / ASC-2: read-only startup reconciliation report for a durable archived
 * cleanup `purging` intent. It records what was actually observed; it never
 * authorizes or triggers a deletion by itself.
 */
export const archivedCleanupRecoveryTargetSchema = z.object({
  agentId: z.string(),
  provider: z.string().nullable(),
  nativeSessionId: z.string().nullable(),
  journalState: z.string(),
  journalOutcome: z.string().nullable(),
  providerDeleted: z.boolean(),
  paseoDeleted: z.boolean(),
  partialDeletion: z.boolean(),
  paseoRecordPresent: z.boolean().nullable(),
  nativeInspection: z.enum(["clean", "present", "unknown"]).nullable(),
  assessment: z.enum([
    "completed",
    "partial_deletion",
    "native_present",
    "not_started",
    "no_native_persistence",
    "native_deletion_unconfirmed",
    "paseo_missing_native_present",
    "unknown",
  ]),
  detail: z.string(),
});

export const archivedCleanupRecoverySchema = z.object({
  operationId: z.string(),
  state: z.string(),
  interrupted: z.boolean(),
  reconciledAt: z.string(),
  startedAt: z.string().optional(),
  knownProgress: z.object({
    processed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  targets: z.array(archivedCleanupRecoveryTargetSchema),
  warnings: z.array(z.string()),
});

export type ArchivedCleanupRecovery = z.output<typeof archivedCleanupRecoverySchema>;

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
// `op.cancel` requests cooperative cancellation. Dispatch 240-J removed the
// legacy synchronous cleanup RPC and 240-J-r2 removed the synchronous audit
// and repair RPCs as well: every mutating flow is background-only. The only
// synchronous RPCs left are the read-only archive list and the read-only
// residual recheck (a single inspect).
// ---------------------------------------------------------------------------

/**
 * Upper bound of targets submitted to ONE background operation. The client
 * submits the whole selection at once (no more 25-id client batching); the
 * server-side task is bounded by this cap plus cooperative cancellation, not
 * by the host's 30s RPC timeout.
 */
export const MAX_OPERATION_TARGETS = 2000;

export const operationKindSchema = z.enum(["audit", "repair", "cleanup"]);
export const operationStatusSchema = z.enum(["running", "completed", "cancelled", "failed", "interrupted"]);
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
  auditReport: consistencyAuditReportSchema.nullable(),
  repairReport: consistencyRepairReportSchema.nullable(),
  cleanupResults: z.array(cleanupResultSchema).nullable(),
  /** R137 / ASC-1: aggregate deletion facts for the settled cleanup results. */
  cleanupSummary: cleanupSummarySchema.nullable().optional(),
  /**
   * R137 / ASC-2: present on the synthetic snapshot returned after a restart
   * that found a durable, unfinished archived-cleanup `purging` intent.
   * `status:"interrupted"` is never a live/running task and never blocks a new
   * explicit user cleanup.
   */
  archivedCleanupRecovery: archivedCleanupRecoverySchema.nullable().optional(),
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
 * R137 r2 / R137-3: lightweight server notification that an interrupted
 * archived-cleanup intent has just been read-only reconciled and surfaced on
 * OperationManager. The client treats it as a controlled refresh signal
 * (calls op.status again) instead of trusting event payload state. It is a
 * subscription, not a mutating RPC; no recovery/deletion is authorized here.
 */
export const operationRecoverySubscription = defineSubscription({
  name: "archived-cleanup.op.recovery",
  permissions: ["daemon.manage"],
  input: z.object({}),
  event: z.object({
    type: z.literal("recovery_available"),
    operationId: z.string().min(1),
  }),
});

/**
 * The repair variant is the ONLY transport gate for consistency repair
 * (dispatch 240-J-r2 removed the synchronous RPC). Its irreversible-
 * confirmation gate is re-checked by `runConsistencyRepair` and again at
 * `OperationManager.start` using the same shared bounds validator: every
 * confirmation array (confirmTargetIds / confirmResidualGenerations /
 * confirmResidualRefs) is capped at MAX_OPERATION_TARGETS, every residual ref
 * must be a valid `{recordId, generation}` pair even on previews, only an
 * explicit dryRun:false executes (undefined/omitted is normalized to preview),
 * dryRun:false with an irreversible category requires a non-empty
 * confirmTargetIds list, and residual cleanup additionally requires non-empty
 * valid confirmResidualRefs.
 */
const operationRepairInputSchema = z
  .object({
    kind: z.literal("repair"),
    categories: z.array(auditCategorySchema).min(1),
    dryRun: z.boolean().default(true),
    confirmTargetIds: z.array(z.string()).max(MAX_OPERATION_TARGETS).optional(),
    /** @deprecated 229-5: legacy fingerprints, not a valid residual confirmation identity. */
    confirmResidualGenerations: z.array(residualGenerationSchema).max(MAX_OPERATION_TARGETS).optional(),
    /** 229-5: authoritative residual confirmation identity (`{recordId, generation}`). */
    confirmResidualRefs: z.array(residualRefSchema).max(MAX_OPERATION_TARGETS).optional(),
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
    if (
      value.dryRun === false &&
      value.categories.includes("uncleanedNativeResiduals") &&
      (!value.confirmResidualRefs || value.confirmResidualRefs.length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Residual cleanup requires confirmResidualRefs ({recordId, generation}) from a fresh dry-run preview; refresh and preview again",
        path: ["confirmResidualRefs"],
      });
    }
  });

export const startOperationRpc = defineRpc({
  name: "archived-cleanup.op.start",
  permissions: ["daemon.manage"],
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
  permissions: ["daemon.manage"],
  input: z.object({ operationId: z.string().optional() }),
  output: z.object({ operation: operationSnapshotSchema.nullable() }),
});

export const cancelOperationRpc = defineRpc({
  name: "archived-cleanup.op.cancel",
  permissions: ["daemon.manage"],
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
export type OperationRecoveryEvent = z.output<typeof operationRecoverySubscription.event>;
