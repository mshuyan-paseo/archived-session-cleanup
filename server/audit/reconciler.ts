/**
 * Consistency audit & repair (task G module 5, task K extension).
 *
 * Four issue classes:
 * 1. orphanWorkspaceAgents — unarchived agents in archived/missing workspaces;
 * 2. crossHostOrphanChildren — unarchived local agents whose cross-host parent
 *    is verified archived/missing (unverified parents are never repairable);
 * 3. ephemeralOrphans — strictly-identified ownerless provider shells;
 * 4. uncleanedNativeResiduals — bounded queue of native sessions whose Paseo
 *    record was deleted externally.
 *
 * Audit and repair share ONE real-time snapshot collection
 * (`gateway.listAgents(paseo)` + official workspace membership resolution
 * (`gateway.resolveWorkspaceStatuses`: paginated `paseo.workspaces.list` +
 * managed-connection `listArchivedWorkspaces`) + `pendingStore.list()` +
 * cross-host parent verification), so dry-run previews and executions never
 * diverge. Adapter scan warnings and outer catch warnings are merged into the
 * report. Workspace membership is fail-safe: an unverified workspace is never
 * reported as `workspace_missing` and never becomes a repair target.
 *
 * Shared-native protection keeps its full 3-layer defense:
 *   layer 1 — session-observer refuses to enqueue shared sessions;
 *   layer 2 — the audit filters queued items still shared with live agents AND
 *             any residual whose owning agentId is present in the live list
 *             again (a revived session invalidates the queued "record gone"
 *             premise even though it carries the SAME agentId);
 *   layer 3 — repair checks EVERY irreversible deleteNative call (ephemeral
 *             orphans and uncleanedNativeResiduals share one guard) against
 *             a REAL-TIME live agent list re-read immediately before the
 *             delete (CL-F1 unified pre-delete re-check, the same pattern as
 *             the cleanup batch), skipping shared sessions and failing closed
 *             when the list is unavailable. For residuals the guard also
 *             hard-asserts that the owning agentId is still absent: a revived
 *             same-id live record refuses the delete and revokes the queued
 *             entry (ASC-01, dispatch 207-D). Dispatch 100-A G1-01: the REAL
 *             batch execution paths re-verify too — every brain item before
 *             deleteBrainOrphanBatch, every CLI slice item before
 *             deleteNativeBatch, and every per-item / fallback delete inside
 *             deleteAndAudit — so a sharer appearing AFTER collection (during
 *             the minutes-long brain batch) is still refused, never deleted.
 *             One repair RPC stays bounded (at
 *             most MAX_BATCH_SIZE confirmed targets and the same 20s budget
 *             as a cleanup batch); the client re-runs the audit before the
 *             next batch. Fix-ASC-Timeout: background operations run through
 *             OperationManager with an infinite budget/batch limit and a
 *             cooperative AbortSignal instead of the host's 30s RPC cap.
 * A2-ASC-4: archiving repairs (orphanWorkspaceAgents / crossHostOrphanChildren)
 * are bounded too: at most ARCHIVE_REPAIR_BATCH_LIMIT attempted archives per
 * RPC under the same repairBudgetMs budget (the first attempt is never
 * starved). 89-A R3-G1-04: each archive target reads the live full list through
 * the observation-sequence-gated reader (a cache hit when healthy/quiescent, an
 * automatic refetch on any create/update so descendants CREATED mid-batch are
 * seen, not just refreshed); a failed read fails that target closed. The guard
 * still incrementally refreshes the target's copy entry and every descendant.
 */

import type { PaseoApi } from "@getpaseo/client";

import {
  MAX_BATCH_SIZE,
  type AuditCategory,
  type ConsistencyAuditReport,
  type ConsistencyRepairReport,
  type EphemeralOrphanItem,
  isManualOnlyOrphanReason,
  type OperationProgress,
  type RepairResult,
  type ResidualGeneration,
} from "../../shared/contracts";
import {
  allAdapters,
  createNativeSessionOwnership,
  extractNativeSessionId,
  getAdapter as registryGetAdapter,
  resolveProviderFamily,
  sameNativeSessionId,
} from "../adapters/registry";
import { createClaudeProjectsIndex } from "../adapters/claude";
import { createDshSessionsIndex } from "../adapters/dsh";
import {
  ANTIGRAVITY_CLI_BATCH_SIZE,
  antigravityAdapter,
  deleteBrainOrphanBatch,
  type BrainBatchItemResult,
} from "../adapters/antigravity";
import type { NativeTarget, ProviderLifecycleAdapter } from "../adapters/types";
import { errorToMessage, sanitizeDisplayError, sanitizeDisplayText } from "../../shared/sanitize";
import {
  createLiveListReader,
  type LiveListGuard,
  type LiveListReader,
} from "../live-list";
import type {
  PaseoAgentRecord,
  PaseoGateway,
  WorkspaceMembershipStatus,
} from "../paseo/gateway";
import type { ProviderLaunchResolver } from "../provider-launch";
import type { SafeArchiveOutcome } from "../safety/archive-guard";
import { createCancellationGate } from "../cancellation-gate";
import {
  isSamePendingCleanupGeneration,
  type PendingNativeCleanupItem,
  type PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import { resolvePaseoHome } from "../storage";
import { appendDeletionAuditEntry, type DeletionAuditEntry } from "./audit-log";
import { sanitizeErrorForLog } from "../../shared/sanitize";
// 89-A R3-G1-03: sanitizeDisplayError / sanitizeDisplayText (imported above) converge every
// user-visible result.error / report.warning on the same redact + cap core as the audit trail.
import {
  collectCrossHostOrphanChildren,
  type CrossHostChildrenDependencies,
  type CrossHostChildrenResult,
} from "./cross-host-children";

export interface AuditDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
  pendingStore: PendingNativeCleanupStore;
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  adapters?: readonly ProviderLifecycleAdapter[];
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Provider storage root override for tests. */
  home?: string;
  /**
   * Guarded archiving supplied by `index.server.ts` from the manual-repair
   * safety guard (`archiveAgentSafely`: refresh + fail-closed status guard +
   * real-time descendant protection). A bare `ref.archive()` must never be
   * injected. A2-ASC-4: the repair batch passes its ONE batch-prefetched
   * real-time full agent list as the second argument; the guard keeps the
   * per-target refresh and descendant protection either way.
   */
  archiveAgent?: (
    agentId: string,
    prefetchedAgents?: PaseoAgentRecord[],
  ) => Promise<SafeArchiveOutcome>;
  /** Task K: Paseo-config executable resolution for provider CLI deletes. */
  launchResolver?: ProviderLaunchResolver;
  /** Task K: cross-host orphan classification override for tests. */
  collectCrossHostChildren?: (
    dependencies: CrossHostChildrenDependencies,
  ) => Promise<CrossHostChildrenResult>;
  now?: () => Date;
  /** Audit sink override for tests; defaults to the persistent audit log. */
  appendAudit?: (entry: DeletionAuditEntry) => Promise<void>;
  /**
   * v0.6.0: injectable hard-delete batch time budget; defaults to 20s
   * (Fix-ASC-Timeout: the host hard-caps every RPC at 30s). Background
   * operations pass Number.POSITIVE_INFINITY.
   */
  repairBudgetMs?: number;
  /** Fix-ASC-Timeout: cooperative cancellation for background operations. */
  signal?: AbortSignal;
  /** Fix-ASC-Timeout: live progress updates for background operations. */
  onProgress?: (update: Partial<OperationProgress>) => void;
  /**
   * Fix-ASC-Timeout: hard-delete batch cap override; defaults to
   * REPAIR_BATCH_LIMIT. Background operations pass Number.POSITIVE_INFINITY
   * (bounded by MAX_OPERATION_TARGETS + cancellation instead).
   */
  hardDeleteBatchLimit?: number;
  /** Fix-ASC-Timeout: archive batch cap override; defaults to ARCHIVE_REPAIR_BATCH_LIMIT. */
  archiveBatchLimit?: number;
  /**
   * Fix-ASC-Speedup §3: observation-sequence gate for reusing the live full
   * agent list across a repair task's pre-delete re-checks (119 reads -> 1–2).
   * Without it (every legacy fixture) each re-check real-fetches, unchanged.
   */
  liveListGuard?: LiveListGuard;
}

export const HARD_DELETE_CONFIRM_ERROR =
  "Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation";

/**
 * 218-A / ASC-Z2-01: refusal shown (and audited as the skipped row's error) when the residual
 * queue generation the user previewed/confirmed is no longer the generation currently stored.
 * The target is never deleted or dequeued across generations; the user must re-preview.
 */
export const RESIDUAL_GENERATION_CHANGED_ERROR =
  "残留条目已换代，请重新预览后再确认删除";

/** Stable residual identity: provider + nativeSessionId + detectedAt (lastError excluded). */
export function isSameResidualGeneration(
  snapshot: Pick<PendingNativeCleanupItem, "provider" | "nativeSessionId" | "detectedAt">,
  other: Pick<PendingNativeCleanupItem, "provider" | "nativeSessionId" | "detectedAt">,
): boolean {
  return (
    snapshot.provider === other.provider &&
    snapshot.nativeSessionId === other.nativeSessionId &&
    snapshot.detectedAt === other.detectedAt
  );
}

const LIVE_LIST_UNAVAILABLE_ERROR =
  "Live Paseo agent list unavailable; refusing hard delete (fail-closed)";

/**
 * P2-E: when the live agent list is unavailable, ownership/sharing cannot be
 * verified, so a dry-run preview must NOT advertise these targets as "planned"
 * (which would mislead the user into confirming). They are surfaced as skipped
 * with the concrete blocker, mirroring the fail-closed execution path.
 */
const LIVE_LIST_UNAVAILABLE_PREVIEW =
  "Live Paseo agent list unavailable; cannot verify ownership, preview withheld (fail-closed)";

/**
 * v0.6.0: one SYNCHRONOUS repair RPC executes at most MAX_BATCH_SIZE confirmed
 * hard deletes (the same cap as a cleanup batch) and stops starting new deletes
 * once the budget is spent, so a single call can never become an unbounded
 * mega-call (200 items x 30s provider CLI worst case).
 *
 * Fix-ASC-Timeout: the Paseo host (plugins/runtime.js REQUEST_TIMEOUT_MS =
 * 30_000) hard-caps every plugin RPC at 30 seconds and never cancels the plugin
 * side. The former 90_000 budget always outlived that cap, so a direct legacy
 * caller could be rejected by the host while the plugin kept deleting in the
 * background. 20s leaves a 10s margin for snapshot collection, validation and
 * transport. The budget clock starts at the FUNCTION ENTRY (before
 * collectConsistencySnapshot) so the opening scan counts too. Background
 * operations (OperationManager) pass Number.POSITIVE_INFINITY and rely on
 * cooperative cancellation + MAX_OPERATION_TARGETS instead.
 */
export const DEFAULT_REPAIR_BUDGET_MS = 20_000;
export const REPAIR_BATCH_LIMIT = MAX_BATCH_SIZE;
const REPAIR_BUDGET_EXHAUSTED = "Repair batch time budget exhausted; rerun the repair to continue";

/**
 * A2-ASC-4: one repair RPC attempts at most this many guarded archives
 * (orphanWorkspaceAgents + crossHostOrphanChildren combined), sharing the
 * repairBudgetMs wall-clock budget with the hard-delete gate. Archiving is
 * reversible, but every attempt costs a live refresh + archive RPC, so the
 * bound keeps a single repair call from becoming an unbounded mega-call.
 * The first attempt is always made (never starved); beyond the bound the
 * remaining targets are skipped with a clear continue hint.
 */
export const ARCHIVE_REPAIR_BATCH_LIMIT = 50;
const ARCHIVE_REPAIR_BUDGET_EXHAUSTED =
  "Archive repair batch time budget exhausted; rerun the repair to continue";

/**
 * Layer 2/3 helper: is this native session still owned by a live agent?
 *
 * ASC-01 (dispatch 207-D): ANY live record whose native session id matches is
 * a holder — including a record carrying the residual owner's own agentId.
 * The queued residual's premise is that its archived Paseo record is gone;
 * that historical self entry is absent from the live list, so a same-id
 * record observed there is a revived/active session that must block cleanup.
 * `_excludeAgentId` is retained in the signature for the residual call sites
 * and for documentation of the target kind; it must never skip a live record.
 * Ownerless ephemeral shells omit it entirely. Id spellings are canonicalized
 * through the adapter registry (`sameNativeSessionId`), so dsh's optional
 * `session-` prefix never splits the comparison (G2-B).
 */
export function isNativeSessionSharedWithLiveAgents(
  provider: string,
  nativeSessionId: string,
  _excludeAgentId: string | undefined,
  agents: readonly PaseoAgentRecord[],
): boolean {
  const family = resolveProviderFamily(provider);
  return agents.some((agent) => {
    if (resolveProviderFamily(agent.provider) !== family) return false;
    const agentNativeId = extractNativeSessionId(agent);
    return agentNativeId !== null && sameNativeSessionId(family, agentNativeId, nativeSessionId);
  });
}

/**
 * Synthetic Paseo record id for an ownerless ephemeral shell: the shell has no
 * real Paseo agent record, so `deleteNative` needs a labelled record. This id
 * is ONLY a label for the delete call — ownership/sharing decisions never use
 * it (the guard's ownerless branch treats ANY live holder as a sharer).
 */
function ephemeralRecordId(nativeSessionId: string): string {
  return `ephemeral-${nativeSessionId}`;
}

/** Outcome of the pre-delete live re-check shared by EVERY irreversible delete. */
type HardDeleteLiveGuard =
  | { ok: true }
  | { ok: false; status: "failed" | "skipped"; error: string; resurrected?: true };

/** Static refusal for a residual whose owner agentId is live again (ASC-01). */
export const RESIDUAL_RESURRECTED_ERROR =
  "Residual session was resurrected; refusing native delete";

/**
 * Shared-native protection layer 3 (defense in depth), the ONE guard every
 * irreversible `deleteNative` path goes through — `ephemeralOrphans` and
 * `uncleanedNativeResiduals` alike, so the protection is symmetric. The live
 * agent list is re-read in REAL TIME immediately before each delete
 * (`gateway.listAgents`, full pagination — CL-F1 unified pre-delete
 * re-check): fail closed when that read fails, skip when another live agent
 * still owns the native session, so a sharer appearing mid-batch is seen.
 * Ownerless targets (ephemeral shells) OMIT `excludeAgentId`, so the sharing
 * check excludes nobody and ANY live holder counts as a sharer. Residuals
 * pass their owning agent id: that owner must still be ABSENT from the fresh
 * list — if the same agentId exists again (revived active session) the guard
 * refuses with `resurrected: true` before any shared-holder check. The caller
 * settles (push + audit + queued-entry revocation) with its own targetId
 * semantics; the guard never deletes.
 */
async function verifyLiveBeforeHardDelete(
  dependencies: AuditDependencies,
  target: { provider: string; nativeSessionId: string; excludeAgentId?: string },
  liveList?: LiveListReader,
): Promise<HardDeleteLiveGuard> {
  let agents: PaseoAgentRecord[];
  try {
    agents = liveList
      ? await liveList.read()
      : await dependencies.gateway.listLocalAgents();
  } catch {
    return { ok: false, status: "failed", error: LIVE_LIST_UNAVAILABLE_ERROR };
  }
  if (
    target.excludeAgentId !== undefined &&
    agents.some((agent) => agent.id === target.excludeAgentId)
  ) {
    return {
      ok: false,
      status: "skipped",
      error: RESIDUAL_RESURRECTED_ERROR,
      resurrected: true,
    };
  }
  if (
    isNativeSessionSharedWithLiveAgents(
      target.provider,
      target.nativeSessionId,
      target.excludeAgentId,
      agents,
    )
  ) {
    return {
      ok: false,
      status: "skipped",
      error: "Native session is shared with another active Paseo agent",
    };
  }
  return { ok: true };
}

interface ConsistencySnapshot {
  report: ConsistencyAuditReport;
  agents: PaseoAgentRecord[];
  /** False when the real-time agent list failed: hard deletes must refuse. */
  agentsAvailable: boolean;
}

/**
 * The ONE real-time snapshot collection shared by audit and repair.
 *
 * Fix-ASC-Timeout: `options.categories` scopes the expensive scans to the
 * selected repair categories (a 119-item brain_orphan repair no longer pays
 * for workspace resolution, cross-host parent verification and the pending
 * queue load on every run). `options.signal` cooperatively skips the remaining
 * phases once cancellation is requested; the caller stops before executing
 * any target against a partial snapshot.
 */
async function collectConsistencySnapshot(
  dependencies: AuditDependencies,
  options?: { categories?: ReadonlySet<AuditCategory>; signal?: AbortSignal; liveList?: LiveListReader },
): Promise<ConsistencySnapshot> {
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const adapters = dependencies.adapters ?? allAdapters;
  const now = dependencies.now ?? (() => new Date());
  const warnings: string[] = [];
  const categories = options?.categories;
  const signal = options?.signal ?? dependencies.signal;
  const wants = (category: AuditCategory): boolean => !categories || categories.has(category);
  const aborted = (): boolean => signal?.aborted === true;

  let agents: PaseoAgentRecord[] = [];
  let agentsAvailable = true;
  try {
    agents = options?.liveList
      ? await options.liveList.read()
      : await dependencies.gateway.listLocalAgents();
  } catch (error) {
    agentsAvailable = false;
    warnings.push(
      `Paseo agent list failed: ${sanitizeDisplayError(error, "unknown error")}; audit results may be incomplete`,
    );
  }

  // W3: official workspace membership replaces the former read-only
  // `projects/workspaces.json` projection. Only the UNIQUE workspace ids
  // referenced by non-archived agents are resolved; `active` and `unknown`
  // memberships never produce orphans (unknown already carries a warning).
  let workspaceStatuses = new Map<string, WorkspaceMembershipStatus>();
  const orphanWorkspaceAgents: ConsistencyAuditReport["orphanWorkspaceAgents"] = [];
  if (!aborted() && wants("orphanWorkspaceAgents")) {
    const referencedWorkspaceIds = [
      ...new Set(
        agents
          .filter((agent) => !agent.archivedAt && agent.workspaceId)
          .map((agent) => agent.workspaceId as string),
      ),
    ];
    try {
      const resolution = await dependencies.gateway.resolveWorkspaceStatuses(
        dependencies.paseo,
        referencedWorkspaceIds,
      );
      workspaceStatuses = resolution.statuses;
      warnings.push(...resolution.warnings);
    } catch (error) {
      // Defensive fail-safe: even an unexpected resolver failure must withhold
      // workspace orphans instead of misclassifying them as missing.
      warnings.push(
        `workspace membership resolution failed: ${sanitizeDisplayError(error, "unknown error")}; workspace orphans withheld (fail-safe)`,
      );
    }
    for (const agent of agents) {
      if (agent.archivedAt || !agent.workspaceId) continue;
      const status = workspaceStatuses.get(agent.workspaceId);
      if (status !== "archived" && status !== "missing") continue;
      orphanWorkspaceAgents.push({
        agentId: agent.id,
        provider: agent.provider,
        title: agent.title ?? null,
        workspaceId: agent.workspaceId,
        reason: status === "archived" ? "workspace_archived" : "workspace_missing",
      });
    }
  }

  // Task K: cross-host orphan children. Classification is read-only and
  // fail-safe: an unavailable hosts directory or parent host yields warnings
  // and `unverified` items, never a repairable orphan.
  const crossHostOrphanChildren: ConsistencyAuditReport["crossHostOrphanChildren"] = [];
  if (!aborted() && wants("crossHostOrphanChildren")) {
    const collectCrossHost =
      dependencies.collectCrossHostChildren ?? collectCrossHostOrphanChildren;
    const crossHostResult = await collectCrossHost({
      paseo: dependencies.paseo,
      gateway: dependencies.gateway,
      agents,
    });
    crossHostOrphanChildren.push(...crossHostResult.items);
    warnings.push(...crossHostResult.warnings.map(sanitizeDisplayText));
  }

  // v0.6.0: ownership is scoped per provider family (canonical id spelling),
  // so an unrelated provider that reuses the same raw session id never hides
  // another family's real orphan.
  const ephemeralOrphans: EphemeralOrphanItem[] = [];
  if (!aborted() && wants("ephemeralOrphans")) {
    const activeNativeSessionIds = createNativeSessionOwnership(agents);
    for (const adapter of adapters) {
      if (aborted()) break;
      if (!adapter.capabilities.detectEphemeral || !adapter.scanEphemeralOrphans) continue;
      try {
        const scanResult = await adapter.scanEphemeralOrphans({
          activeNativeSessionIds,
          env: dependencies.env,
          home: dependencies.home,
        });
        ephemeralOrphans.push(...scanResult.items);
        // Merge adapter-reported warnings (locked/corrupt DB, missing module...), redacted + capped
        // before they reach the user-visible audit panel (89-A R3-G1-03).
        warnings.push(...scanResult.warnings.map(sanitizeDisplayText));
      } catch (error) {
        // A provider scan must never break the whole audit, but it must be
        // visible to the user (G3).
        warnings.push(
          `provider "${adapter.id}" ephemeral scan failed: ${sanitizeDisplayError(error, "unknown error")}`,
        );
      }
    }
  }

  let pendingItems: ReturnType<PendingNativeCleanupStore["list"]> = [];
  if (!aborted() && wants("uncleanedNativeResiduals")) {
    try {
      await dependencies.pendingStore.load();
      pendingItems = dependencies.pendingStore.list();
    } catch (error) {
      warnings.push(
        `pending cleanup queue load failed: ${sanitizeDisplayError(error, "unknown error")}`,
      );
    }
  }
  // Shared-native protection layer 2: a queued residual still owned by another
  // live Paseo agent must never surface as a cleanup target. ASC-01: a
  // residual whose owning agentId exists again in the live list (a revived
  // session, even with the SAME agentId) is equally excluded — its archived
  // historical record is gone, so any present record owns the native data.
  // When the live list is unavailable, sharing cannot be verified: items stay
  // visible alongside the degraded-snapshot warning, but repair refuses to
  // delete (fail-closed).
  const uncleanedNativeResiduals: ConsistencyAuditReport["uncleanedNativeResiduals"] = [];
  for (const item of pendingItems) {
    if (
      agentsAvailable &&
      (agents.some((agent) => agent.id === item.agentId) ||
        isNativeSessionSharedWithLiveAgents(item.provider, item.nativeSessionId, item.agentId, agents))
    ) {
      continue;
    }
    uncleanedNativeResiduals.push({
      agentId: item.agentId,
      provider: item.provider,
      nativeSessionId: item.nativeSessionId,
      detectedAt: item.detectedAt,
      lastError: item.lastError,
    });
  }

  const report: ConsistencyAuditReport = {
    generatedAt: now().toISOString(),
    counts: {
      orphanWorkspaceAgents: orphanWorkspaceAgents.length,
      crossHostOrphanChildren: crossHostOrphanChildren.length,
      ephemeralOrphans: ephemeralOrphans.length,
      uncleanedNativeResiduals: uncleanedNativeResiduals.length,
    },
    orphanWorkspaceAgents,
    crossHostOrphanChildren,
    ephemeralOrphans,
    uncleanedNativeResiduals,
    warnings,
  };
  return { report, agents, agentsAvailable };
}

/** Read-only consistency audit across the four invariant classes. */
export async function runConsistencyAudit(
  dependencies: AuditDependencies,
): Promise<ConsistencyAuditReport> {
  dependencies.onProgress?.({ phase: "scanning", detail: "正在收集体检快照…" });
  const snapshot = await collectConsistencySnapshot(dependencies, {
    signal: dependencies.signal,
  });
  dependencies.onProgress?.({ phase: "finalizing" });
  return snapshot.report;
}

/**
 * Safe, idempotent repair per selected category. `dryRun: true` only reports
 * the planned actions and performs no Paseo/provider mutations.
 *
 * Irreversible categories (`ephemeralOrphans`, `uncleanedNativeResiduals`)
 * are refused at the function entry without a non-empty `confirmTargetIds`
 * (even when zero items are pending), delete only explicitly confirmed
 * targets, and append every execution to the persistent audit log. Every
 * executed archiving repair (orphan-workspace and cross-host) is appended too,
 * including the workspace id for orphan-workspace agents. Dry runs never write
 * and audited repair outcomes are unchanged. Orphan archiving goes through the
 * injected fail-closed safety guard.
 */
export async function runConsistencyRepair(
  input: {
    categories: AuditCategory[];
    dryRun: boolean;
    confirmTargetIds?: string[];
    /** 218-A / ASC-Z2-01: optional generation fingerprints from the preview the user confirmed. */
    confirmResidualGenerations?: ResidualGeneration[];
  },
  dependencies: AuditDependencies,
): Promise<ConsistencyRepairReport> {
  // Entry-level synchronous gate (outside every loop): an illegal irreversible
  // call is refused even when the current snapshot has zero pending targets.
  const irreversibleSelected =
    input.categories.includes("ephemeralOrphans") ||
    input.categories.includes("uncleanedNativeResiduals");
  if (
    input.dryRun === false &&
    irreversibleSelected &&
    (!input.confirmTargetIds || input.confirmTargetIds.length === 0)
  ) {
    throw new Error(HARD_DELETE_CONFIRM_ERROR);
  }

  const now = dependencies.now ?? (() => new Date());
  const signal = dependencies.signal;
  // 224-B / ASC-01: ONE shared cancellation gate for every read-only guard await that
  // precedes a NEW delete/archive. Cancellation landing during the await discards the
  // read-only result and starts no side effect; already-started work still settles.
  const cancellationGate = createCancellationGate(signal);
  const onProgress = dependencies.onProgress;
  // Fix-ASC-Timeout: the budget clock starts at the FUNCTION ENTRY so the
  // opening snapshot collection counts against the same 20s synchronous budget
  // (the former start-after-snapshot clock let the scan run unbudgeted).
  const repairStartedAt = now().getTime();
  onProgress?.({ phase: "scanning", detail: "正在收集一致性快照…" });

  // Fix-ASC-Speedup §3: one gated live-list reader shared by the entry snapshot
  // and every pre-delete re-check (119 full reads -> 1–2 when healthy/quiescent).
  // Without a guard (legacy fixtures) it real-fetches every call, unchanged.
  // G1-05: the reader routes through the opted-in managed connection so
  // projectless sharers protect every hard delete.
  const liveList = createLiveListReader(
    dependencies.gateway,
    dependencies.liveListGuard,
    () => now().getTime(),
  );

  // Same snapshot collection as the audit: no dryRun/execution divergence.
  // Fix-ASC-Timeout: only the selected categories are scanned.
  const snapshot = await collectConsistencySnapshot(dependencies, {
    categories: new Set(input.categories),
    signal,
    liveList,
  });
  const report = snapshot.report;
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const repairBudgetMs = dependencies.repairBudgetMs ?? DEFAULT_REPAIR_BUDGET_MS;
  const hardDeleteBatchLimit = dependencies.hardDeleteBatchLimit ?? REPAIR_BATCH_LIMIT;
  const archiveBatchLimit = dependencies.archiveBatchLimit ?? ARCHIVE_REPAIR_BATCH_LIMIT;
  const results: RepairResult[] = [];
  // One directory walk per repair run for adapters that scan opaque directories.
  const claudeProjects = createClaudeProjectsIndex();
  // Fix-ASC-Speedup §4: one DSH directory-listing cache per repair run.
  const dshSessions = createDshSessionsIndex();

  const confirmIds = new Set(input.confirmTargetIds ?? []);
  const confirmedResiduals = new Map<string, ResidualGeneration>();
  for (const fingerprint of input.confirmResidualGenerations ?? []) {
    confirmedResiduals.set(fingerprint.agentId, fingerprint);
  }

  // Fix-ASC-Timeout: progress counts only ACTIONABLE targets — dry-run previews
  // count every previewed item; execution counts confirmed hard deletes and
  // repairable archives, never the "Not in confirmTargetIds" / unverified-parent
  // skip rows, so the user-visible total never mixes in unrelated skips.
  const progressTargets = new Map<AuditCategory, Set<string>>();
  let progressTotal = 0;
  for (const category of input.categories) {
    const ids = new Set<string>();
    if (category === "orphanWorkspaceAgents") {
      for (const item of report.orphanWorkspaceAgents) ids.add(item.agentId);
    } else if (category === "crossHostOrphanChildren") {
      for (const item of report.crossHostOrphanChildren) {
        if (input.dryRun || item.classification === "orphan") ids.add(item.agentId);
      }
    } else if (category === "ephemeralOrphans") {
      for (const item of report.ephemeralOrphans) {
        if (input.dryRun || confirmIds.has(item.nativeSessionId)) ids.add(item.nativeSessionId);
      }
    } else if (category === "uncleanedNativeResiduals") {
      for (const item of report.uncleanedNativeResiduals) {
        if (input.dryRun || confirmIds.has(item.agentId)) ids.add(item.agentId);
      }
    }
    progressTargets.set(category, ids);
    progressTotal += ids.size;
  }
  let processed = 0;
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;

  // A cancelled scan never executes against a partial snapshot.
  if (signal?.aborted) {
    onProgress?.({ phase: "finalizing" });
    return { dryRun: input.dryRun, results };
  }
  onProgress?.({
    phase: "running",
    total: progressTotal,
    processed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    detail: null,
  });

  const appendAudit =
    dependencies.appendAudit ??
    ((entry: DeletionAuditEntry) => appendDeletionAuditEntry(entry, { paseoHome }));
  const audit = async (entry: Omit<DeletionAuditEntry, "timestamp" | "source">): Promise<void> => {
    try {
      await appendAudit({
        timestamp: now().toISOString(),
        source: "consistency_repair",
        ...entry,
      });
    } catch (error) {
      console.warn("[archived-session-cleanup] audit log write failed", sanitizeErrorForLog(error));
    }
  };

  const push = (
    category: AuditCategory,
    targetId: string,
    action: string,
    status: RepairResult["status"],
    error: string | null = null,
  ) => results.push({ category, targetId, action, status, error });
  const pushWithProgress = (
    category: AuditCategory,
    targetId: string,
    action: string,
    status: RepairResult["status"],
    error: string | null = null,
  ) => {
    push(category, targetId, action, status, error);
    if (progressTargets.get(category)?.has(targetId)) {
      processed += 1;
      if (status === "repaired" || status === "planned") succeeded += 1;
      else if (status === "skipped") skipped += 1;
      else failed += 1;
      onProgress?.({
        processed,
        succeeded,
        skipped,
        failed,
        detail: `已处理 ${processed} / ${progressTotal} 项`,
      });
    }
  };

  // v0.6.0 hard-delete batch gate: every executed irreversible delete passes
  // here BEFORE touching the provider. Dry runs and reversible archiving are
  // not counted; the first target is always attempted (never swallowed).
  let hardDeletesStarted = 0;
  const hardDeleteGate = (): string | null => {
    if (hardDeletesStarted >= hardDeleteBatchLimit) {
      return `Repair batch limit of ${hardDeleteBatchLimit} targets reached; rerun the repair to continue`;
    }
    if (hardDeletesStarted > 0 && now().getTime() - repairStartedAt >= repairBudgetMs) {
      return REPAIR_BUDGET_EXHAUSTED;
    }
    return null;
  };

  // A2-ASC-4: the archive gate mirrors the hard-delete gate on the SAME
  // clock/budget: at most ARCHIVE_REPAIR_BATCH_LIMIT attempted archives, no
  // new attempt once the shared budget is spent, first attempt never starved.
  let archiveAttemptsStarted = 0;
  const archiveGate = (): string | null => {
    if (archiveAttemptsStarted >= archiveBatchLimit) {
      return `Archive repair batch limit of ${archiveBatchLimit} targets reached; rerun the repair to continue`;
    }
    if (archiveAttemptsStarted > 0 && now().getTime() - repairStartedAt >= repairBudgetMs) {
      return ARCHIVE_REPAIR_BUDGET_EXHAUSTED;
    }
    return null;
  };

  // 89-A R3-G1-04: each archive target reads the live full list through the SAME
  // observation-sequence-gated reader the hard-delete channels use (createLiveListReader above).
  // A quiescent healthy stream hits the sequence-gated cache (zero extra RPC within the TTL); a
  // session create/update — e.g. a descendant spawning a running child MID-BATCH — an unhealthy
  // observation or TTL expiry automatically refetches, so the guard sees descendants created
  // AFTER the batch started instead of a stale batch-first snapshot (the old one-time prefetch
  // never saw them). A read failure fails the target closed — never archive against an absent
  // list. Each target gets its own shallow copy so the guard's in-place descendant refresh and
  // archive marks never corrupt the reader's shared cache.
  const archiveRepairSelected =
    !input.dryRun &&
    dependencies.archiveAgent !== undefined &&
    (input.categories.includes("orphanWorkspaceAgents") ||
      input.categories.includes("crossHostOrphanChildren"));
  const readArchiveList = async (): Promise<
    { status: "cancelled" } | { status: "ok"; agents: PaseoAgentRecord[] | null }
  > => {
    if (!archiveRepairSelected) return { status: "ok", agents: null };
    const checked = await cancellationGate.recheck(async () => {
      try {
        return (await liveList.read()).map((agent) => ({ ...agent }));
      } catch {
        return null;
      }
    });
    if (checked.status === "cancelled") return { status: "cancelled" };
    return { status: "ok", agents: checked.value };
  };

  for (const category of input.categories) {
    // Fix-ASC-Timeout: cooperative cancellation — stop before the next target;
    // an already-started target finishes (including its audit write) first.
    if (signal?.aborted) break;
    if (category === "orphanWorkspaceAgents") {
      for (const item of report.orphanWorkspaceAgents) {
        if (signal?.aborted) break;
        const action = "归档所属工作区已归档或缺失的会话";
        if (input.dryRun) {
          pushWithProgress(category, item.agentId, action, "planned");
          continue;
        }
        // Pre-extract the native identity from the shared snapshot so the
        // audit keeps the real id after the record is archived.
        const orphanRecord = snapshot.agents.find((agent) => agent.id === item.agentId);
        const nativeSessionId = orphanRecord ? extractNativeSessionId(orphanRecord) : null;
        if (!dependencies.archiveAgent) {
          pushWithProgress(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        const archiveGateReason = archiveGate();
        if (archiveGateReason) {
          pushWithProgress(category, item.agentId, action, "skipped", archiveGateReason);
          continue;
        }
        // 89-A R3-G1-04: gated live read per target (cache hit when quiescent; refetch on any
        // mutation so descendants created mid-batch are seen). A failed read fails closed.
        const archiveRead = await readArchiveList();
        if (archiveRead.status === "cancelled") break;
        const liveAgents = archiveRead.agents;
        if (!liveAgents) {
          pushWithProgress(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        archiveAttemptsStarted += 1;
        try {
          const outcome = await dependencies.archiveAgent(item.agentId, liveAgents);
          if (outcome.status === "archived") {
            pushWithProgress(category, item.agentId, action, "repaired");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId,
              workspaceId: item.workspaceId,
              status: "repaired",
              error: null,
            });
          } else {
            pushWithProgress(category, item.agentId, action, "skipped", outcome.reason);
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId,
              workspaceId: item.workspaceId,
              status: "skipped",
              error: outcome.reason,
            });
          }
        } catch (error) {
          const message = sanitizeDisplayError(error, "Archive failed");
          pushWithProgress(category, item.agentId, action, "failed", message);
          await audit({
            category,
            targetId: item.agentId,
            provider: item.provider,
            nativeSessionId,
            workspaceId: item.workspaceId,
            status: "failed",
            error: message,
          });
        }
      }
    } else if (category === "crossHostOrphanChildren") {
      for (const item of report.crossHostOrphanChildren) {
        if (signal?.aborted) break;
        const action = "归档跨主机孤儿子会话";
        // Pre-extract the native identity from the shared snapshot so the
        // audit keeps the real id even after the record is archived.
        const childRecord = snapshot.agents.find((agent) => agent.id === item.agentId);
        const nativeSessionId = childRecord ? extractNativeSessionId(childRecord) : null;
        // Unverified parents are never repairable — preview and execution both
        // surface them as skipped with the concrete verification blocker.
        if (item.classification !== "orphan") {
          pushWithProgress(category, item.agentId, action, "skipped", `parent unverified (${item.reason}); not repairable`);
          continue;
        }
        if (input.dryRun) {
          pushWithProgress(category, item.agentId, action, "planned");
          continue;
        }
        if (!dependencies.archiveAgent) {
          pushWithProgress(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        const archiveGateReason = archiveGate();
        if (archiveGateReason) {
          pushWithProgress(category, item.agentId, action, "skipped", archiveGateReason);
          continue;
        }
        // 89-A R3-G1-04: gated live read per target (cache hit when quiescent; refetch on any
        // mutation so descendants created mid-batch are seen). A failed read fails closed.
        const archiveRead = await readArchiveList();
        if (archiveRead.status === "cancelled") break;
        const liveAgents = archiveRead.agents;
        if (!liveAgents) {
          pushWithProgress(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        archiveAttemptsStarted += 1;
        try {
          const outcome = await dependencies.archiveAgent(item.agentId, liveAgents);
          if (outcome.status === "archived") {
            pushWithProgress(category, item.agentId, action, "repaired");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId,
              status: "repaired",
              error: null,
            });
          } else {
            pushWithProgress(category, item.agentId, action, "skipped", outcome.reason);
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId,
              status: "skipped",
              error: outcome.reason,
            });
          }
        } catch (error) {
          const message = sanitizeDisplayError(error, "Archive failed");
          pushWithProgress(category, item.agentId, action, "failed", message);
          await audit({
            category,
            targetId: item.agentId,
            provider: item.provider,
            nativeSessionId,
            status: "failed",
            error: message,
          });
        }
      }
    } else if (category === "ephemeralOrphans") {
      const adapterDeps = {
        env: dependencies.env,
        home: dependencies.home,
        launchResolver: dependencies.launchResolver,
        claudeProjects,
        dshSessions,
      };
      const targetFor = (item: EphemeralOrphanItem): NativeTarget => ({
        record: {
          id: ephemeralRecordId(item.nativeSessionId),
          provider: item.provider,
          cwd: paseoHome,
          archivedAt: null,
          persistence: { provider: item.provider, sessionId: item.nativeSessionId },
          // CL-F4: manual-only Antigravity orphans (brain/jetbox) are routed to
          // their guarded root-contained rm path instead of the agy CLI.
          metadata: isManualOnlyOrphanReason(item.reason)
            ? { cleanupOrphanReason: item.reason }
            : null,
        },
        nativeSessionId: item.nativeSessionId,
      });
      const auditItem = (
        item: EphemeralOrphanItem,
        status: "deleted" | "missing" | "skipped" | "failed",
        error: string | null,
      ) =>
        audit({
          category,
          targetId: item.nativeSessionId,
          provider: item.provider,
          nativeSessionId: item.nativeSessionId,
          status,
          error,
        });
      // The proven per-item delete + immediate audit + progress, shared by the
      // legacy loop and every batch fallback (never a fabricated outcome).
      const deleteAndAudit = async (
        item: EphemeralOrphanItem,
        adapter: ProviderLifecycleAdapter,
      ): Promise<void> => {
        const action = `删除临时空壳孤儿（${item.reason}）`;
        // G1-01 ③: the per-item path and every CLI batch fallback re-verify in
        // real time IMMEDIATELY before the irreversible deleteNative, so a
        // sharer appearing during the batch execution is still seen. The
        // legacy non-batch loop keeps its own pre-check (it gates
        // hardDeletesStarted before counting); with the observation-gated
        // reader this second read is a cache hit while quiescent.
        const checked = await cancellationGate.recheck(() =>
          verifyLiveBeforeHardDelete(
            dependencies,
            { provider: item.provider, nativeSessionId: item.nativeSessionId },
            liveList,
          ),
        );
        if (checked.status === "cancelled") return;
        const guard = checked.value;
        if (!guard.ok) {
          pushWithProgress(category, item.nativeSessionId, action, guard.status, guard.error);
          await auditItem(item, guard.status, guard.error);
          return;
        }
        try {
          const result = await adapter.deleteNative(targetFor(item), adapterDeps);
          if (result === "missing") {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", "Already gone");
            await auditItem(item, "missing", null);
          } else if (result === "unsupported") {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
            await auditItem(item, "skipped", "Provider deletion unsupported");
          } else {
            pushWithProgress(category, item.nativeSessionId, action, "repaired");
            await auditItem(item, "deleted", null);
          }
        } catch (error) {
          const message = sanitizeDisplayError(error, "Deletion failed");
          pushWithProgress(category, item.nativeSessionId, action, "failed", message);
          await auditItem(item, "failed", message);
        }
      };
      const settleNativeOutcome = async (
        item: EphemeralOrphanItem,
        outcome: "deleted" | "missing" | "unsupported",
      ): Promise<void> => {
        const action = `删除临时空壳孤儿（${item.reason}）`;
        if (outcome === "missing") {
          pushWithProgress(category, item.nativeSessionId, action, "skipped", "Already gone");
          await auditItem(item, "missing", null);
        } else if (outcome === "unsupported") {
          pushWithProgress(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
          await auditItem(item, "skipped", "Provider deletion unsupported");
        } else {
          pushWithProgress(category, item.nativeSessionId, action, "repaired");
          await auditItem(item, "deleted", null);
        }
      };

      // Fix-ASC-Speedup §1/§2: the real Antigravity adapter exposes a batch
      // interface — group confirmed zero-step shells into one CLI batch and
      // brain orphans into one shared-SQLite bounded-concurrency delete. Mock
      // adapters (no deleteNativeBatch) keep the proven per-item loop below.
      const batchAdapter = getAdapter("antigravity");
      const useBatch = !input.dryRun && batchAdapter?.deleteNativeBatch !== undefined;
      if (useBatch) {
        // Fix-ASC-Polish §2: the synchronous finite budget also gates the batch
        // EXECUTION phase (background tasks pass Infinity and run to completion).
        const budgetExhausted = (): boolean =>
          Number.isFinite(repairBudgetMs) &&
          hardDeletesStarted > 0 &&
          now().getTime() - repairStartedAt >= repairBudgetMs;
        const skipBudget = (items: readonly EphemeralOrphanItem[]): void => {
          for (const item of items) {
            const action = `删除临时空壳孤儿（${item.reason}）`;
            pushWithProgress(category, item.nativeSessionId, action, "skipped", REPAIR_BUDGET_EXHAUSTED);
          }
        };
        const cliTargets: NativeTarget[] = [];
        const cliItems: EphemeralOrphanItem[] = [];
        const brainIds: string[] = [];
        const brainItems: EphemeralOrphanItem[] = [];
        const perItem: Array<{ item: EphemeralOrphanItem; adapter: ProviderLifecycleAdapter }> = [];
        // G1-ASC-04: count queued targets separately during collection so a
        // slow scan never flips hardDeletesStarted > 0 before the first real
        // delete attempt runs (first target never starved).
        let hardDeletesQueued = 0;
        const collectionGate = (): string | null => {
          if (hardDeletesStarted + hardDeletesQueued >= hardDeleteBatchLimit) {
            return `Repair batch limit of ${hardDeleteBatchLimit} targets reached; rerun the repair to continue`;
          }
          if (hardDeletesStarted > 0 && now().getTime() - repairStartedAt >= repairBudgetMs) {
            return REPAIR_BUDGET_EXHAUSTED;
          }
          return null;
        };
        for (const item of report.ephemeralOrphans) {
          if (signal?.aborted) break;
          const action = `删除临时空壳孤儿（${item.reason}）`;
          if (!snapshot.agentsAvailable) {
            pushWithProgress(category, item.nativeSessionId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
            continue;
          }
          if (!confirmIds.has(item.nativeSessionId)) {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", "Not in confirmTargetIds; skipped");
            continue;
          }
          const adapter = getAdapter(item.provider);
          if (!adapter?.capabilities.hardDelete) {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
            continue;
          }
          const gate = collectionGate();
          if (gate) {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", gate);
            continue;
          }
          const checked = await cancellationGate.recheck(() =>
            verifyLiveBeforeHardDelete(
              dependencies,
              { provider: item.provider, nativeSessionId: item.nativeSessionId },
              liveList,
            ),
          );
          if (checked.status === "cancelled") break;
          const guard = checked.value;
          if (!guard.ok) {
            pushWithProgress(category, item.nativeSessionId, action, guard.status, guard.error);
            await auditItem(item, guard.status, guard.error);
            continue;
          }
          hardDeletesQueued += 1;
          // Fix-ASC-Polish §2: the directly-imported deleteBrainOrphanBatch hits
          // the REAL disk, so it is only used when the resolved adapter IS the
          // real antigravityAdapter. A mock getAdapter routes brain orphans to
          // the per-item path (mock deleteNative) instead of touching real disk.
          if (adapter.id === "antigravity" && item.reason === "brain_orphan" && batchAdapter === antigravityAdapter) {
            brainIds.push(item.nativeSessionId);
            brainItems.push(item);
          } else if (adapter.id === "antigravity" && !isManualOnlyOrphanReason(item.reason)) {
            cliTargets.push(targetFor(item));
            cliItems.push(item);
          } else {
            perItem.push({ item, adapter });
          }
        }
        // brain_orphan: ONE shared read-only SQLite verification + bounded concurrency.
        if (brainIds.length > 0 && !signal?.aborted) {
          if (budgetExhausted()) {
            skipBudget(brainItems);
          } else {
            // G1-01 ①: collection-time re-checks go stale while the batch runs
            // (119 brain directories can take minutes). Re-verify EVERY brain
            // target in real time immediately before the batch executes; a
            // newly appeared sharer is excluded (settle + audit) and never
            // reaches the disk delete. The disk signature re-verification
            // inside the batch stays as defense in depth.
            const safeBrainItems: EphemeralOrphanItem[] = [];
            for (const item of brainItems) {
              if (signal?.aborted) break;
              const action = `删除临时空壳孤儿（${item.reason}）`;
              const checked = await cancellationGate.recheck(() =>
                verifyLiveBeforeHardDelete(
                  dependencies,
                  { provider: item.provider, nativeSessionId: item.nativeSessionId },
                  liveList,
                ),
              );
              if (checked.status === "cancelled") break;
              const guard = checked.value;
              if (!guard.ok) {
                pushWithProgress(category, item.nativeSessionId, action, guard.status, guard.error);
                await auditItem(item, guard.status, guard.error);
                continue;
              }
              safeBrainItems.push(item);
            }
            if (safeBrainItems.length > 0 && !signal?.aborted) {
              hardDeletesStarted += safeBrainItems.length;
              const brainById = new Map(safeBrainItems.map((item) => [item.nativeSessionId, item]));
              const settledBrainIds = new Set<string>();
              // G1-02: a fail-closed batch refusal (locked/unreadable store, a
              // reappeared summary row) settles the unsettled brain items
              // per-item failed (sanitized display funnel) and CONTINUES the
              // CLI / per-item categories — symmetric with the CLI batch
              // fallback below. The fail-closed judgment is unchanged: nothing
              // that failed verification is deleted.
              try {
                await deleteBrainOrphanBatch(
                  safeBrainItems.map((item) => item.nativeSessionId),
                  adapterDeps,
                  {
                    signal,
                    onResult: async (result: BrainBatchItemResult) => {
                      const item = brainById.get(result.id);
                      if (!item) return;
                      settledBrainIds.add(result.id);
                      if (result.status === "failed") {
                        const action = `删除临时空壳孤儿（${item.reason}）`;
                        const error = result.error == null ? null : sanitizeDisplayText(result.error);
                        pushWithProgress(category, item.nativeSessionId, action, "failed", error);
                        await auditItem(item, "failed", error);
                      } else {
                        await settleNativeOutcome(item, result.status);
                      }
                    },
                  },
                );
              } catch (error) {
                const message = sanitizeDisplayText(errorToMessage(error));
                for (const item of safeBrainItems) {
                  if (settledBrainIds.has(item.nativeSessionId)) continue;
                  const action = `删除临时空壳孤儿（${item.reason}）`;
                  pushWithProgress(category, item.nativeSessionId, action, "failed", message);
                  await auditItem(item, "failed", message);
                }
              }
            }
          }
        }
        // zero-step CLI batch: <=25 ids per call, signal checked between slices.
        for (let start = 0; start < cliTargets.length; start += ANTIGRAVITY_CLI_BATCH_SIZE) {
          if (signal?.aborted) break;
          if (budgetExhausted()) {
            skipBudget(cliItems.slice(start));
            break;
          }
          const sliceTargets = cliTargets.slice(start, start + ANTIGRAVITY_CLI_BATCH_SIZE);
          const sliceItems = cliItems.slice(start, start + ANTIGRAVITY_CLI_BATCH_SIZE);
          // G1-01 ②: re-verify EVERY slice target in real time immediately
          // before the batch CLI call (the same pattern as the cleanup batch,
          // service.ts G1-07). A target claimed since collection is excluded
          // (settle + audit); an emptied slice skips the CLI call entirely.
          const safeTargets: NativeTarget[] = [];
          const safeItems: EphemeralOrphanItem[] = [];
          for (let index = 0; index < sliceItems.length; index += 1) {
            if (signal?.aborted) break;
            const item = sliceItems[index]!;
            const action = `删除临时空壳孤儿（${item.reason}）`;
            const checked = await cancellationGate.recheck(() =>
              verifyLiveBeforeHardDelete(
                dependencies,
                { provider: item.provider, nativeSessionId: item.nativeSessionId },
                liveList,
              ),
            );
            if (checked.status === "cancelled") break;
            const guard = checked.value;
            if (!guard.ok) {
              pushWithProgress(category, item.nativeSessionId, action, guard.status, guard.error);
              await auditItem(item, guard.status, guard.error);
              continue;
            }
            safeTargets.push(sliceTargets[index]!);
            safeItems.push(item);
          }
          if (safeTargets.length === 0 || signal?.aborted) continue;
          hardDeletesStarted += safeTargets.length;
          let outcomes = new Map<string, "deleted" | "missing" | "unsupported">();
          try {
            outcomes = await batchAdapter!.deleteNativeBatch!(safeTargets, adapterDeps);
          } catch {
            outcomes = new Map();
          }
          for (const item of safeItems) {
            const outcome = outcomes.get(item.nativeSessionId);
            if (outcome !== undefined) {
              // G1-ASC-01: targets already settled by deleteNativeBatch MUST
              // finish settle + audit even if abort or budget expiry landed
              // during the batch CLI call.
              await settleNativeOutcome(item, outcome);
              continue;
            }
            // Only unsettled items that would start a new fallback delete are
            // gated by abort / budget. Use `continue` so later settled items
            // in the same slice still finish.
            if (signal?.aborted) continue;
            if (budgetExhausted()) {
              skipBudget([item]);
              continue;
            }
            const adapter = getAdapter(item.provider);
            if (adapter) await deleteAndAudit(item, adapter);
          }
        }
        // jetbox + non-antigravity confirmed targets: proven per-item path.
        for (let index = 0; index < perItem.length; index += 1) {
          if (signal?.aborted) break;
          if (budgetExhausted()) {
            skipBudget(perItem.slice(index).map((entry) => entry.item));
            break;
          }
          const { item, adapter } = perItem[index]!;
          hardDeletesStarted += 1;
          await deleteAndAudit(item, adapter);
        }
      } else {
        for (const item of report.ephemeralOrphans) {
          if (signal?.aborted) break;
          const action = `删除临时空壳孤儿（${item.reason}）`;
          if (input.dryRun) {
            pushWithProgress(
              category,
              item.nativeSessionId,
              action,
              snapshot.agentsAvailable ? "planned" : "skipped",
              snapshot.agentsAvailable ? null : LIVE_LIST_UNAVAILABLE_PREVIEW,
            );
            continue;
          }
          if (!snapshot.agentsAvailable) {
            pushWithProgress(category, item.nativeSessionId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
            continue;
          }
          if (!confirmIds.has(item.nativeSessionId)) {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", "Not in confirmTargetIds; skipped");
            continue;
          }
          const adapter = getAdapter(item.provider);
          if (!adapter?.capabilities.hardDelete) {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
            continue;
          }
          const gate = hardDeleteGate();
          if (gate) {
            pushWithProgress(category, item.nativeSessionId, action, "skipped", gate);
            continue;
          }
          // Layer 3: the SAME pre-delete live re-check residuals use (symmetric
          // guard). The shell is ownerless: omit excludeAgentId so ANY live
          // holder of this native session counts as a sharer.
          const checked = await cancellationGate.recheck(() =>
            verifyLiveBeforeHardDelete(
              dependencies,
              { provider: item.provider, nativeSessionId: item.nativeSessionId },
              liveList,
            ),
          );
          if (checked.status === "cancelled") break;
          const guard = checked.value;
          if (!guard.ok) {
            pushWithProgress(category, item.nativeSessionId, action, guard.status, guard.error);
            await auditItem(item, guard.status, guard.error);
            continue;
          }
          hardDeletesStarted += 1;
          await deleteAndAudit(item, adapter);
        }
      }
    } else if (category === "uncleanedNativeResiduals") {
      for (const item of report.uncleanedNativeResiduals) {
        if (signal?.aborted) break;
        const action = "清理原生会话残余";
        if (input.dryRun) {
          pushWithProgress(
            category,
            item.agentId,
            action,
            snapshot.agentsAvailable ? "planned" : "skipped",
            snapshot.agentsAvailable ? null : LIVE_LIST_UNAVAILABLE_PREVIEW,
          );
          continue;
        }
        if (!snapshot.agentsAvailable) {
          // v0.6.0: the pre-delete guard can only fail closed here, so stop
          // before the queue/adapter work instead of repeating a doomed check.
          pushWithProgress(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        if (!confirmIds.has(item.agentId)) {
          pushWithProgress(category, item.agentId, action, "skipped", "Not in confirmTargetIds; skipped");
          continue;
        }
        // 218-A / ASC-Z2-01: bind the confirmation to the exact residual generation. A
        // fingerprint sent from the dry-run preview the user saw must still match this
        // execution snapshot; a same-id newer generation is refused, never deleted.
        const confirmedFingerprint = confirmedResiduals.get(item.agentId);
        if (confirmedFingerprint && !isSameResidualGeneration(item, confirmedFingerprint)) {
          pushWithProgress(category, item.agentId, action, "skipped", RESIDUAL_GENERATION_CHANGED_ERROR);
          continue;
        }
        const entry = dependencies.pendingStore.get(item.agentId);
        if (!entry) {
          pushWithProgress(category, item.agentId, action, "skipped", "Residual already dequeued");
          continue;
        }
        // Even a legacy plain confirmTargetIds call is bound server-side to this audit
        // snapshot: the queue entry read now must be the same generation as the snapshot item.
        if (!isSameResidualGeneration(item, entry)) {
          pushWithProgress(category, item.agentId, action, "skipped", RESIDUAL_GENERATION_CHANGED_ERROR);
          continue;
        }
        const adapter = getAdapter(item.provider);
        if (!adapter?.capabilities.hardDelete) {
          pushWithProgress(category, item.agentId, action, "skipped", "Provider deletion unsupported");
          continue;
        }
        const gate = hardDeleteGate();
        if (gate) {
          pushWithProgress(category, item.agentId, action, "skipped", gate);
          continue;
        }
        // Layer 3: the shared pre-delete live check (same guard as ephemeral).
        const checked = await cancellationGate.recheck(() =>
          verifyLiveBeforeHardDelete(dependencies, {
            provider: entry.provider,
            nativeSessionId: entry.nativeSessionId,
            excludeAgentId: entry.agentId,
          }, liveList),
        );
        if (checked.status === "cancelled") break;
        const guard = checked.value;
        if (!guard.ok) {
          if (guard.resurrected) {
            // ASC-01: the owner is live again. Revoke the queued residual with
            // an AWAITED removal (never fire-and-forget) so the dangerous
            // entry disappears from memory/disk. If persistence fails the
            // store keeps it retryable and the warning is sanitized; the
            // live-list guard above stays fail-closed on every later pass.
            try {
              // Z2-211-03: revoke only the exact generation captured before the
              // live guard ran; a newer same-id residual queued meanwhile stays.
              await dependencies.pendingStore.remove(item.agentId, entry);
            } catch (error) {
              console.warn(
                "[archived-session-cleanup] resurrection revocation failed",
                item.agentId,
                sanitizeErrorForLog(error),
              );
            }
          }
          pushWithProgress(category, item.agentId, action, guard.status, guard.error);
          await audit({
            category,
            targetId: item.agentId,
            provider: item.provider,
            nativeSessionId: entry.nativeSessionId,
            status: guard.status,
            error: guard.error,
          });
          continue;
        }
        // The live guard awaited above: re-read the queue and require the EXACT captured
        // generation before any irreversible delete. A newer same-id residual queued meanwhile is
        // left untouched and the user is told to preview again.
        const currentEntry = dependencies.pendingStore.get(item.agentId);
        if (
          !currentEntry ||
          !isSamePendingCleanupGeneration(currentEntry, entry) ||
          !isSameResidualGeneration(item, currentEntry)
        ) {
          pushWithProgress(category, item.agentId, action, "skipped", RESIDUAL_GENERATION_CHANGED_ERROR);
          continue;
        }
        hardDeletesStarted += 1;
        try {
          const result = await adapter.deleteNative(
            {
              record: {
                id: entry.agentId,
                provider: entry.provider,
                cwd: entry.cwd,
                archivedAt: null,
                persistence: { provider: entry.provider, sessionId: entry.nativeSessionId },
              },
              nativeSessionId: entry.nativeSessionId,
            },
            { env: dependencies.env, home: dependencies.home, launchResolver: dependencies.launchResolver, claudeProjects, dshSessions },
          );
          if (result === "unsupported") {
            await dependencies.pendingStore.setError(item.agentId, "Provider deletion unsupported", entry);
            pushWithProgress(category, item.agentId, action, "skipped", "Provider deletion unsupported");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId: entry.nativeSessionId,
              status: "skipped",
              error: "Provider deletion unsupported",
            });
          } else {
            // deleted/missing: the residual is gone — dequeue immediately. Only
            // the exact generation this deleteNative call cleaned is eligible;
            // a newer same-id generation queued meanwhile must remain queued.
            await dependencies.pendingStore.remove(item.agentId, entry);
            pushWithProgress(category, item.agentId, action, "repaired");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId: entry.nativeSessionId,
              status: result === "missing" ? "missing" : "deleted",
              error: null,
            });
          }
        } catch (error) {
          // Dispatch 51-A G1-05 / 89-A R3-G1-03: redact before the error reaches the durable queue,
          // the UI row and the audit log — one shared display funnel (the queue/store and audit also
          // redact defensively; this keeps them consistent).
          const message = sanitizeDisplayError(error, "Deletion failed");
          // Failure keeps the item queued with the real error for the next pass.
          // Generation-conditional: a newer same-id residual never inherits this old error.
          await dependencies.pendingStore.setError(item.agentId, message, entry);
          pushWithProgress(category, item.agentId, action, "failed", message);
          await audit({
            category,
            targetId: item.agentId,
            provider: item.provider,
            nativeSessionId: entry.nativeSessionId,
            status: "failed",
            error: message,
          });
        }
      }
    }
  }

  onProgress?.({ phase: "finalizing" });
  // 218-A / ASC-Z2-01: expose the residual generations observed by this run so the client can
  // bind the subsequent confirmation to exactly what the dry-run preview showed.
  const residualGenerations = input.categories.includes("uncleanedNativeResiduals")
    ? report.uncleanedNativeResiduals.map((item) => ({
        agentId: item.agentId,
        provider: item.provider,
        nativeSessionId: item.nativeSessionId,
        detectedAt: item.detectedAt,
      }))
    : undefined;
  return {
    dryRun: input.dryRun,
    results,
    ...(residualGenerations && residualGenerations.length > 0 ? { residualGenerations } : {}),
  };
}
