/**
 * Consistency audit & repair (dispatch 232-B / 229-5 integrated).
 *
 * Four issue classes (unchanged):
 * 1. orphanWorkspaceAgents — unarchived agents in archived/missing workspaces;
 * 2. crossHostOrphanChildren — unarchived local agents whose cross-host parent
 *    is verified archived/missing;
 * 3. ephemeralOrphans — strictly-identified ownerless provider shells;
 * 4. uncleanedNativeResiduals — the committed v2 residual ledger.
 *
 * Audit and repair share ONE real-time snapshot. Reversible archiving keeps its
 * existing guarded flow (cancellation gate, live-list reader).
 * EVERY irreversible native deletion is delegated to the RecordEngine:
 *   - residuals: `engine.cleanupResidual(recordId, generation)` — the preview
 *     and the confirmation are bound to `{recordId, generation}` references;
 *     the old provider/nativeSessionId/detectedAt fingerprint and the
 *     `confirmTargetIds`-driven residual path are gone;
 *   - ephemeral shells: `engine.cleanupEphemeral(target)` — derived, never
 *     ledger-backed, but the same single commitGate and post-purge inspect.
 * Shared-native protection is kept in full:
 *   layer 1 — session-observer revokes pending/U records on resurrection and
 *             never enqueues shared sessions;
 *   layer 2 — the audit hides ledger records whose owner is live again or whose
 *             native session is shared with any live agent;
 *   layer 3 — engine guards re-read the real-time live list immediately before
 *             any gate (fail-closed on read failure), and the observer's
 *             synchronous memory state is re-checked after the intent write.
 * A `needs_attention` record is surfaced with its redacted reason/locations and
 * can only be re-opened through the read-only recheck RPC (never auto-purged).
 */

import type { PaseoApi } from "@getpaseo/client";

import {
  isResidualRef,
  MAX_OPERATION_TARGETS,
  type AuditCategory,
  type ConsistencyAuditReport,
  type ConsistencyRepairReport,
  type EphemeralOrphanItem,
  type OperationProgress,
  type RepairResult,
  type ResidualGeneration,
} from "../../shared/contracts";
import {
  allAdapters,
  createNativeSessionOwnership,
  extractNativeSessionId,
  resolveProviderFamily,
  sameNativeSessionId,
} from "../adapters/registry";
import type { LifecycleAdapter } from "../adapters/types";
import { createLiveListReader, type LiveListGuard, type LiveListReader } from "../live-list";
import type {
  PaseoAgentRecord,
  PaseoGateway,
  WorkspaceMembershipStatus,
} from "../paseo/gateway";
import type { SafeArchiveOutcome } from "../safety/archive-guard";
import { createCancellationGate } from "../cancellation-gate";
import type { ResidualLedger } from "../cleanup/ledger";
import type { RecordEngine } from "../cleanup/record-engine";
import type { ArchivedRecord, RecordReceipt as EngineRecordReceipt, ResidualRecord } from "../cleanup/types";
import { resolvePaseoHome } from "../storage";
import { appendDeletionAuditEntry, type DeletionAuditEntry } from "./audit-log";
import { sanitizeDisplayError, sanitizeDisplayText, sanitizeErrorForLog } from "../../shared/sanitize";
import {
  collectCrossHostOrphanChildren,
  type CrossHostChildrenDependencies,
  type CrossHostChildrenResult,
} from "./cross-host-children";

/** The irreversible engine surface the repair path is allowed to call. */
export type RepairEnginePort = Pick<RecordEngine, "cleanupResidual" | "cleanupEphemeral">;

export interface AuditDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
  /** Committed v2 residual ledger (the only residual source of truth). */
  ledger: ResidualLedger;
  /** Engine that owns every irreversible native deletion (residual + ephemeral). */
  engine: RepairEnginePort;
  /** Provider adapters used ONLY for the read-only ephemeral scan. */
  adapters?: readonly LifecycleAdapter[];
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Provider storage root override for tests. */
  home?: string;
  archiveAgent?: (
    agentId: string,
    prefetchedAgents?: PaseoAgentRecord[],
  ) => Promise<SafeArchiveOutcome>;
  collectCrossHostChildren?: (
    dependencies: CrossHostChildrenDependencies,
  ) => Promise<CrossHostChildrenResult>;
  now?: () => Date;
  /** Audit sink override for tests; defaults to the persistent audit log. */
  appendAudit?: (entry: DeletionAuditEntry) => Promise<void>;
  signal?: AbortSignal;
  onProgress?: (update: Partial<OperationProgress>) => void;
  liveListGuard?: LiveListGuard;
}

export const HARD_DELETE_CONFIRM_ERROR =
  "Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation";

/** Shared op.start / OperationManager / runConsistencyRepair array cap error. */
export const OPERATION_TARGETS_ERROR = `单次任务目标数不能超过 ${MAX_OPERATION_TARGETS} 项`;

/** 240-J-r2/r3: shared by OperationManager.start and the runConsistencyRepair entry. */
export const RESIDUAL_REF_INVALID_ERROR =
  "Residual cleanup requires valid confirmResidualRefs ({recordId, generation}) from a fresh dry-run preview; refresh and preview again";

export interface RepairConfirmationBounds {
  confirmTargetIds?: readonly string[];
  confirmResidualGenerations?: readonly unknown[];
  confirmResidualRefs?: readonly unknown[];
}

/**
 * 240-J-r3: ONE validation helper shared by the transport-facing
 * OperationManager entry and the direct runConsistencyRepair entry. It caps
 * every confirmation array at MAX_OPERATION_TARGETS and rejects malformed
 * residual refs / invalid generations even on dry-run previews.
 */
export function validateRepairConfirmationBounds(input: RepairConfirmationBounds): void {
  const overLimit =
    (input.confirmTargetIds?.length ?? 0) > MAX_OPERATION_TARGETS ||
    (input.confirmResidualGenerations?.length ?? 0) > MAX_OPERATION_TARGETS ||
    (input.confirmResidualRefs?.length ?? 0) > MAX_OPERATION_TARGETS;
  if (overLimit) throw new Error(OPERATION_TARGETS_ERROR);
  if (
    input.confirmResidualRefs !== undefined &&
    !input.confirmResidualRefs.every((ref) => isResidualRef(ref))
  ) {
    throw new Error(RESIDUAL_REF_INVALID_ERROR);
  }
}

/** 229-5: authoritative residual confirmation requires preview refs. */
export const RESIDUAL_CONFIRMATION_REQUIRED_ERROR =
  "Residual cleanup requires confirmResidualRefs ({recordId, generation}) from a fresh dry-run preview; refresh and preview again";

export const RESIDUAL_RESURRECTED_ERROR =
  "Residual session was resurrected; refusing native delete";

const LIVE_LIST_UNAVAILABLE_ERROR =
  "Live Paseo agent list unavailable; refusing hard delete (fail-closed)";
const LIVE_LIST_UNAVAILABLE_PREVIEW =
  "Live Paseo agent list unavailable; cannot verify ownership, preview withheld (fail-closed)";

/**
 * Layer-2 helper (kept exported for the audit report and unit tests): is this
 * native session still owned by a live agent? Any live holder counts —
 * including a same-id revived record (ASC-01). Family-scoped canonical compare.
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

interface ConsistencySnapshot {
  report: ConsistencyAuditReport;
  agents: PaseoAgentRecord[];
  agentsAvailable: boolean;
}

async function collectConsistencySnapshot(
  dependencies: AuditDependencies,
  options?: { categories?: ReadonlySet<AuditCategory>; signal?: AbortSignal; liveList?: LiveListReader },
): Promise<ConsistencySnapshot> {
  const adapters = dependencies.adapters ?? allAdapters;
  const now = dependencies.now ?? (() => new Date());
  const warnings: string[] = [];
  const categories = options?.categories;
  const signal = options?.signal ?? dependencies.signal;
  const wants = (category: AuditCategory): boolean => !categories || categories.has(category);
  const aborted = (): boolean => signal?.aborted === true;

  let agents: PaseoAgentRecord[] = [];
  let agentsAvailable = true;
  const orphanWorkspaceAgents: ConsistencyAuditReport["orphanWorkspaceAgents"] = [];
  const crossHostOrphanChildren: ConsistencyAuditReport["crossHostOrphanChildren"] = [];
  const ephemeralOrphans: EphemeralOrphanItem[] = [];
  const uncleanedNativeResiduals: ConsistencyAuditReport["uncleanedNativeResiduals"] = [];
  // 240-J-r3: one early-return builder used after every abort check; a
  // cancelled scan returns only fully completed categories (never a partial
  // in-flight workspace/host/adapter result) and OperationManager additionally
  // discards cancelled audit reports entirely.
  const finish = (): ConsistencySnapshot => ({
    report: {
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
    },
    agents,
    agentsAvailable,
  });

  if (aborted()) return finish();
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
  if (aborted()) return finish();

  let workspaceStatuses = new Map<string, WorkspaceMembershipStatus>();
  if (wants("orphanWorkspaceAgents")) {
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
        signal,
      );
      if (aborted()) return finish();
      workspaceStatuses = resolution.statuses;
      warnings.push(...resolution.warnings);
    } catch (error) {
      if (aborted()) return finish();
      warnings.push(
        `workspace membership resolution failed: ${sanitizeDisplayError(error, "unknown error")}; workspace orphans withheld (fail-safe)`,
      );
    }
    for (const agent of agents) {
      if (aborted()) return finish();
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
  if (aborted()) return finish();

  if (wants("crossHostOrphanChildren")) {
    const collectCrossHost =
      dependencies.collectCrossHostChildren ?? collectCrossHostOrphanChildren;
    const crossHostResult = await collectCrossHost({
      paseo: dependencies.paseo,
      gateway: dependencies.gateway,
      agents,
      signal,
    });
    if (aborted()) return finish();
    crossHostOrphanChildren.push(...crossHostResult.items);
    warnings.push(...crossHostResult.warnings.map(sanitizeDisplayText));
  }
  if (aborted()) return finish();

  if (wants("ephemeralOrphans")) {
    const activeNativeSessionIds = createNativeSessionOwnership(agents);
    for (const adapter of adapters) {
      if (aborted()) return finish();
      if (!adapter.capabilities.detectEphemeral || !adapter.scanEphemeralOrphans) continue;
      try {
        const scanResult = await adapter.scanEphemeralOrphans({
          activeNativeSessionIds,
          env: dependencies.env,
          home: dependencies.home,
        });
        if (aborted()) return finish();
        ephemeralOrphans.push(...scanResult.items);
        warnings.push(...scanResult.warnings.map(sanitizeDisplayText));
      } catch (error) {
        if (aborted()) return finish();
        warnings.push(
          `provider "${adapter.id}" ephemeral scan failed: ${sanitizeDisplayError(error, "unknown error")}`,
        );
      }
    }
  }
  if (aborted()) return finish();

  // 229-5: the v2 ledger is the ONLY residual source. Every committed record
  // (pending / purging / needs_attention) is listed with its ref/state/reason
  // unless layer-2 protection excludes it (owner live again or native shared).
  if (wants("uncleanedNativeResiduals")) {
    try {
      await dependencies.ledger.load();
      if (aborted()) return finish();
      const records = dependencies.ledger.committed().records;
      for (const record of records) {
        if (aborted()) return finish();
        if (
          agentsAvailable &&
          (agents.some((agent) => agent.id === record.agentId) ||
            isNativeSessionSharedWithLiveAgents(
              record.provider,
              record.nativeSessionId,
              record.agentId,
              agents,
            ))
        ) {
          continue;
        }
        uncleanedNativeResiduals.push({
          agentId: record.agentId,
          provider: record.provider,
          nativeSessionId: record.nativeSessionId,
          detectedAt: record.detectedAt,
          lastError: record.lastError,
          ref: { recordId: record.recordId, generation: record.generation },
          state: record.state,
          reason: record.reason,
          residueLocations: structuredClone(record.residueLocations),
        });
      }
    } catch (error) {
      if (aborted()) return finish();
      warnings.push(
        `residual ledger load failed: ${sanitizeDisplayError(error, "unknown error")}`,
      );
    }
  }
  return finish();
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

type RepairExtra = Partial<Pick<RepairResult, "ref" | "state" | "reason" | "residues" | "receipt">>;

function residualLegacyStatus(receipt: EngineRecordReceipt): RepairResult["status"] {
  if (receipt.status === "deleted" || receipt.status === "verified_absent") return "repaired";
  if (receipt.status === "failed") return "failed";
  return "skipped";
}

function residualAuditStatus(receipt: EngineRecordReceipt): DeletionAuditEntry["status"] {
  switch (receipt.status) {
    case "deleted":
      return "deleted";
    case "verified_absent":
      return "repaired";
    case "failed":
    case "needs_attention":
      return "failed";
    default:
      return "skipped";
  }
}

export async function runConsistencyRepair(
  input: {
    categories: AuditCategory[];
    dryRun: boolean;
    confirmTargetIds?: string[];
    confirmResidualGenerations?: ResidualGeneration[];
    confirmResidualRefs?: Array<{ recordId: string; generation: number }>;
  },
  dependencies: AuditDependencies,
): Promise<ConsistencyRepairReport> {
  // Entry-level synchronous gates (outside every loop).
  // 240-J-r3: only an explicit Boolean false means execution. Any other value
  // from a direct JS caller (undefined, null, 0, omitted) is a dry-run preview,
  // and every branch / return below uses this ONE normalized local.
  const dryRun = input.dryRun !== false;
  const irreversibleSelected =
    input.categories.includes("ephemeralOrphans") ||
    input.categories.includes("uncleanedNativeResiduals");
  if (
    !dryRun &&
    irreversibleSelected &&
    (!input.confirmTargetIds || input.confirmTargetIds.length === 0)
  ) {
    throw new Error(HARD_DELETE_CONFIRM_ERROR);
  }
  // Third defense layer (240-J-r3): same caps and residual-ref validation as
  // OperationManager.start / op.start, enforced even for direct callers and previews.
  validateRepairConfirmationBounds(input);
  if (
    !dryRun &&
    input.categories.includes("uncleanedNativeResiduals") &&
    (!input.confirmResidualRefs || input.confirmResidualRefs.length === 0)
  ) {
    throw new Error(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
  }

  const now = dependencies.now ?? (() => new Date());
  const signal = dependencies.signal;
  const cancellationGate = createCancellationGate(signal);
  const onProgress = dependencies.onProgress;
  onProgress?.({ phase: "scanning", detail: "正在收集一致性快照…" });

  const liveList = createLiveListReader(
    dependencies.gateway,
    dependencies.liveListGuard,
    () => now().getTime(),
  );
  const snapshot = await collectConsistencySnapshot(dependencies, {
    categories: new Set(input.categories),
    signal,
    liveList,
  });
  const report = snapshot.report;
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const results: RepairResult[] = [];
  const confirmIds = new Set(input.confirmTargetIds ?? []);

  // Authoritative residual confirmation set: deduplicated refs in input order.
  const confirmedRefs: Array<{ recordId: string; generation: number }> = [];
  const seenRefs = new Set<string>();
  for (const ref of input.confirmResidualRefs ?? []) {
    const key = `${ref.recordId}\u0000${ref.generation}`;
    if (seenRefs.has(key)) continue;
    seenRefs.add(key);
    confirmedRefs.push({ recordId: ref.recordId, generation: ref.generation });
  }

  const progressTargets = new Map<AuditCategory, Set<string>>();
  let progressTotal = 0;
  for (const category of input.categories) {
    const keys = new Set<string>();
    if (category === "orphanWorkspaceAgents") {
      for (const item of report.orphanWorkspaceAgents) keys.add(item.agentId);
    } else if (category === "crossHostOrphanChildren") {
      for (const item of report.crossHostOrphanChildren) {
        if (dryRun || item.classification === "orphan") keys.add(item.agentId);
      }
    } else if (category === "ephemeralOrphans") {
      for (const item of report.ephemeralOrphans) {
        if (dryRun || confirmIds.has(item.nativeSessionId)) keys.add(item.nativeSessionId);
      }
    } else if (category === "uncleanedNativeResiduals") {
      if (dryRun) {
        for (const item of report.uncleanedNativeResiduals) {
          keys.add(item.ref ? item.ref.recordId : item.agentId);
        }
      } else {
        for (const ref of confirmedRefs) keys.add(ref.recordId);
      }
    }
    progressTargets.set(category, keys);
    progressTotal += keys.size;
  }
  let processed = 0;
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;

  if (signal?.aborted) {
    onProgress?.({ phase: "finalizing" });
    return { dryRun, results };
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
        // R137 / ASC-1: every new durable row spells out the deletion facts;
        // rows for archive-only repairs are explicitly false for all three.
        providerDeleted: entry.providerDeleted ?? false,
        paseoDeleted: entry.paseoDeleted ?? false,
        partialDeletion: entry.partialDeletion ?? false,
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
    extra: RepairExtra = {},
  ): void => {
    results.push({ category, targetId, action, status, error, ...extra });
  };
  const pushWithProgress = (
    category: AuditCategory,
    targetId: string,
    action: string,
    status: RepairResult["status"],
    error: string | null = null,
    extra: RepairExtra = {},
    progressKey: string = targetId,
  ): void => {
    push(category, targetId, action, status, error, extra);
    if (progressTargets.get(category)?.has(progressKey)) {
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

  const archiveRepairSelected =
    !dryRun &&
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
    if (signal?.aborted) break;
    if (category === "orphanWorkspaceAgents") {
      for (const item of report.orphanWorkspaceAgents) {
        if (signal?.aborted) break;
        const action = "归档所属工作区已归档或缺失的会话";
        if (dryRun) {
          pushWithProgress(category, item.agentId, action, "planned");
          continue;
        }
        const orphanRecord = snapshot.agents.find((agent) => agent.id === item.agentId);
        const nativeSessionId = orphanRecord ? extractNativeSessionId(orphanRecord) : null;
        if (!dependencies.archiveAgent) {
          pushWithProgress(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        const archiveRead = await readArchiveList();
        if (archiveRead.status === "cancelled") break;
        const liveAgents = archiveRead.agents;
        if (!liveAgents) {
          pushWithProgress(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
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
        const childRecord = snapshot.agents.find((agent) => agent.id === item.agentId);
        const nativeSessionId = childRecord ? extractNativeSessionId(childRecord) : null;
        if (item.classification !== "orphan") {
          pushWithProgress(category, item.agentId, action, "skipped", `parent unverified (${item.reason}); not repairable`);
          continue;
        }
        if (dryRun) {
          pushWithProgress(category, item.agentId, action, "planned");
          continue;
        }
        if (!dependencies.archiveAgent) {
          pushWithProgress(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        const archiveRead = await readArchiveList();
        if (archiveRead.status === "cancelled") break;
        const liveAgents = archiveRead.agents;
        if (!liveAgents) {
          pushWithProgress(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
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
      const auditEphemeral = async (
        item: EphemeralOrphanItem,
        status: DeletionAuditEntry["status"],
        error: string | null,
        receipt?: EngineRecordReceipt,
      ): Promise<void> =>
        audit({
          category,
          targetId: item.nativeSessionId,
          provider: item.provider,
          nativeSessionId: item.nativeSessionId,
          status,
          error,
          ...(receipt?.attemptId ? { attemptId: receipt.attemptId } : {}),
          ...(receipt?.residues ? { residues: receipt.residues } : {}),
          // R86-R2 [必修-2] / I10: the engine receipt and the durable audit row
          // must agree on ancillary residue. The notice carries only the
          // adapter's relative sanitized residue labels (no absolute paths);
          // it is persisted through the same appendDeletionAuditEntry channel.
          ...(receipt?.notice ? { notice: receipt.notice } : {}),
          ...(receipt ? { verdict: receipt.status } : {}),
          ...(receipt
            ? {
                providerDeleted: receipt.providerDeleted,
                paseoDeleted: receipt.paseoDeleted,
                partialDeletion: receipt.partialDeletion === true,
              }
            : {}),
        });
      for (const item of report.ephemeralOrphans) {
        if (signal?.aborted) break;
        const action = `删除临时空壳孤儿（${item.reason}）`;
        if (dryRun) {
          pushWithProgress(
            category,
            item.nativeSessionId,
            action,
            snapshot.agentsAvailable ? "planned" : "skipped",
            snapshot.agentsAvailable ? null : LIVE_LIST_UNAVAILABLE_PREVIEW,
          );
          continue;
        }
        if (!confirmIds.has(item.nativeSessionId)) {
          pushWithProgress(category, item.nativeSessionId, action, "skipped", "Not in confirmTargetIds; skipped");
          continue;
        }
        const receipt = await dependencies.engine.cleanupEphemeral(
          {
            provider: item.provider,
            nativeSessionId: item.nativeSessionId,
            reason: item.reason,
            detail: item.detail,
          },
          { signal },
        );
        let legacyStatus: RepairResult["status"];
        let legacyError: string | null = receipt.error;
        let auditStatus: DeletionAuditEntry["status"];
        if (receipt.status === "deleted") {
          legacyStatus = "repaired";
          legacyError = null;
          auditStatus = "deleted";
        } else if (receipt.status === "verified_absent") {
          legacyStatus = "skipped";
          legacyError = "Already gone";
          auditStatus = "missing";
        } else if (receipt.status === "failed") {
          legacyStatus = "failed";
          auditStatus = "failed";
        } else {
          legacyStatus = "skipped";
          legacyError = receipt.error ?? receipt.reason ?? null;
          auditStatus = "skipped";
        }
        const safeLegacyError = legacyError == null ? null : sanitizeDisplayText(legacyError);
        pushWithProgress(
          category,
          item.nativeSessionId,
          action,
          legacyStatus,
          safeLegacyError,
          {
            ...(receipt.reason ? { reason: receipt.reason } : {}),
            ...(receipt.residues ? { residues: receipt.residues } : {}),
            receipt,
          },
        );
        await auditEphemeral(item, auditStatus, safeLegacyError, receipt);
      }
    } else if (category === "uncleanedNativeResiduals") {
      const action = "清理原生会话残余";
      if (dryRun) {
        for (const item of report.uncleanedNativeResiduals) {
          if (signal?.aborted) break;
          const ref = item.ref;
          const progressKey = ref ? ref.recordId : item.agentId;
          const extra: RepairExtra = {
            ...(ref ? { ref } : {}),
            ...(item.state ? { state: item.state } : {}),
            ...(item.reason ? { reason: item.reason } : {}),
            ...(item.residueLocations ? { residues: item.residueLocations } : {}),
          };
          if (!snapshot.agentsAvailable) {
            pushWithProgress(category, item.agentId, action, "skipped", LIVE_LIST_UNAVAILABLE_PREVIEW, extra, progressKey);
            continue;
          }
          if (item.state === "needs_attention") {
            pushWithProgress(
              category,
              item.agentId,
              action,
              "skipped",
              item.reason ?? "记录需处理，请先重新检查",
              extra,
              progressKey,
            );
            continue;
          }
          if (item.state === "purging") {
            pushWithProgress(category, item.agentId, action, "skipped", "记录正在清理中，请等待结算或重新检查", extra, progressKey);
            continue;
          }
          // pending (or a legacy row without state from an older server): planned
          // preview row carrying the authoritative ref for confirmation.
          pushWithProgress(category, item.agentId, action, "planned", null, extra, progressKey);
        }
      } else {
        // Authoritative target set = confirmed refs (never confirmTargetIds).
        for (const ref of confirmedRefs) {
          if (signal?.aborted) break;
          let snapshotRecord: ResidualRecord | undefined;
          try {
            snapshotRecord = dependencies.ledger
              .committed()
              .records.find(
                (record) => record.recordId === ref.recordId && record.generation === ref.generation,
              );
          } catch {
            snapshotRecord = undefined;
          }
          // Layer 2 (execution): a record whose owner is live again or whose
          // native session is held by any live agent (projectless included) is
          // withheld before any engine call — the confirmation ref cannot
          // override the live sharing/resurrection protection. The engine's
          // real-time guard remains defense in depth behind this pre-filter.
          if (snapshotRecord && snapshot.agentsAvailable) {
            const ownerLive = snapshot.agents.some((agent) => agent.id === snapshotRecord!.agentId);
            const sharedLive =
              !ownerLive &&
              isNativeSessionSharedWithLiveAgents(
                snapshotRecord.provider,
                snapshotRecord.nativeSessionId,
                snapshotRecord.agentId,
                snapshot.agents,
              );
            if (ownerLive || sharedLive) {
              // R86 suggestion-1: never silently drop a confirmed target that
              // layer 2 protects. Keep the ledger untouched and call no engine
              // method, but emit an explicit skipped result + audit line and
              // advance processed/skipped progress so the UI cannot report a
              // successful "repair complete" for work that never ran.
              const reason = ownerLive ? "resurrected" : "provider_shared";
              const message = ownerLive
                ? "所属会话已恢复活跃，跳过删除"
                : "原生会话仍被其他活跃会话共享，跳过删除";
              pushWithProgress(
                category,
                snapshotRecord.agentId,
                action,
                "skipped",
                message,
                { ref, state: snapshotRecord.state, reason },
                ref.recordId,
              );
              await audit({
                category,
                targetId: snapshotRecord.agentId,
                provider: snapshotRecord.provider,
                nativeSessionId: snapshotRecord.nativeSessionId,
                status: "skipped",
                error: message,
                recordId: ref.recordId,
                generation: ref.generation,
                verdict: "skipped",
              });
              continue;
            }
          }
          const fallbackTargetId = snapshotRecord?.agentId ?? ref.recordId;
          const receipt = await dependencies.engine.cleanupResidual(ref.recordId, ref.generation, { signal });
          const legacyStatus = residualLegacyStatus(receipt);
          const safeError = receipt.error == null ? null : sanitizeDisplayText(receipt.error);
          const targetId =
            receipt.targetId && receipt.targetId !== ref.recordId
              ? receipt.targetId
              : fallbackTargetId;
          const extra: RepairExtra = {
            ref: receipt.ref ?? ref,
            ...(receipt.reason ? { reason: receipt.reason } : {}),
            ...(receipt.residues ? { residues: receipt.residues } : {}),
            receipt,
          };
          pushWithProgress(category, targetId, action, legacyStatus, safeError, extra, ref.recordId);
          // Audit uses the ledger identity captured before/at execution; the
          // lookup after settlement may be gone (that is the point).
          let audited: { agentId: string; provider: string; nativeSessionId: string } | undefined = snapshotRecord;
          if (!audited) {
            try {
              audited = dependencies.ledger
                .committed()
                .records.find((record) => record.recordId === ref.recordId);
            } catch {
              audited = undefined;
            }
          }
          await audit({
            category,
            targetId: receipt.targetId || fallbackTargetId,
            provider: audited?.provider ?? null,
            nativeSessionId: audited?.nativeSessionId ?? null,
            status: residualAuditStatus(receipt),
            error: safeError,
            recordId: ref.recordId,
            generation: ref.generation,
            ...(receipt.attemptId ? { attemptId: receipt.attemptId } : {}),
            verdict: receipt.status,
            ...(receipt.notice ? { notice: receipt.notice } : {}),
            ...(receipt.residues ? { residues: receipt.residues } : {}),
            providerDeleted: receipt.providerDeleted,
            paseoDeleted: receipt.paseoDeleted,
            partialDeletion: receipt.partialDeletion === true,
          });
        }
      }
    }
  }

  onProgress?.({ phase: "finalizing" });
  // Legacy display field retained for old clients; the authoritative identity
  // is each result row's `ref` / `receipt`.
  const residualGenerations = input.categories.includes("uncleanedNativeResiduals")
    ? report.uncleanedNativeResiduals.map((item) => ({
        agentId: item.agentId,
        provider: item.provider,
        nativeSessionId: item.nativeSessionId,
        detectedAt: item.detectedAt,
      }))
    : undefined;
  return {
    dryRun,
    results,
    ...(residualGenerations && residualGenerations.length > 0 ? { residualGenerations } : {}),
  };
}

// Keep the archived-record shape exported to the composition root helpers.
export type { ArchivedRecord };
