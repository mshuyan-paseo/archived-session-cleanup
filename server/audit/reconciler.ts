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
 *   layer 2 — the audit filters queued items still shared with live agents;
 *   layer 3 — repair checks EVERY irreversible deleteNative call (ephemeral
 *             orphans and uncleanedNativeResiduals share one guard) against
 *             a REAL-TIME live agent list re-read immediately before the
 *             delete (CL-F1 unified pre-delete re-check, the same pattern as
 *             the cleanup batch), skipping shared sessions and failing closed
 *             when the list is unavailable. One repair RPC stays bounded (at
 *             most MAX_BATCH_SIZE confirmed targets and the same 90s budget
 *             as a cleanup batch); the client re-runs the audit before the
 *             next batch.
 * A2-ASC-4: archiving repairs (orphanWorkspaceAgents / crossHostOrphanChildren)
 * are bounded too: at most ARCHIVE_REPAIR_BATCH_LIMIT attempted archives per
 * RPC under the same repairBudgetMs budget (the first attempt is never
 * starved), and the batch prefetches ONE real-time full agent list that the
 * archive guard shares across targets (kept current after every successful
 * archive) instead of fetching per target. A failed prefetch fails the
 * archive targets closed.
 */

import type { PaseoApi } from "@getpaseo/client";

import {
  MAX_BATCH_SIZE,
  type AuditCategory,
  type ConsistencyAuditReport,
  type ConsistencyRepairReport,
  type EphemeralOrphanItem,
  isManualOnlyOrphanReason,
  type RepairResult,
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
import type { ProviderLifecycleAdapter } from "../adapters/types";
import { errorMessage } from "../adapters/util";
import type {
  PaseoAgentRecord,
  PaseoGateway,
  WorkspaceMembershipStatus,
} from "../paseo/gateway";
import type { ProviderLaunchResolver } from "../provider-launch";
import type { SafeArchiveOutcome } from "../safety/archive-guard";
import type { PendingNativeCleanupStore } from "../state/pending-native-cleanup-store";
import { resolvePaseoHome } from "../storage";
import { appendDeletionAuditEntry, type DeletionAuditEntry } from "./audit-log";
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
  /** v0.6.0: injectable hard-delete batch time budget; defaults to 90s. */
  repairBudgetMs?: number;
}

const HARD_DELETE_CONFIRM_ERROR =
  "Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation";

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
 * v0.6.0: one repair RPC executes at most MAX_BATCH_SIZE confirmed hard
 * deletes (the same cap as a cleanup batch) and stops starting new deletes once
 * the 90s budget is spent, so a single call can never become an unbounded
 * mega-call (200 items x 30s provider CLI worst case).
 */
export const DEFAULT_REPAIR_BUDGET_MS = 90_000;
export const REPAIR_BATCH_LIMIT = MAX_BATCH_SIZE;
const REPAIR_BUDGET_EXHAUSTED = "Repair batch time budget exhausted; rerun the repair to continue";
const REPAIR_BATCH_LIMIT_REACHED = `Repair batch limit of ${MAX_BATCH_SIZE} targets reached; rerun the repair to continue`;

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
const ARCHIVE_REPAIR_BATCH_LIMIT_REACHED = `Archive repair batch limit of ${ARCHIVE_REPAIR_BATCH_LIMIT} targets reached; rerun the repair to continue`;

/**
 * Layer 2/3 helper: is this native session still owned by another live agent?
 * `excludeAgentId` is the owning Paseo agent id to ignore (residuals). Pass
 * `undefined` for an OWNERLESS target (ephemeral shell): no agent is excluded,
 * so ANY live holder of the native session counts as a sharer — the decision
 * never depends on a synthetic-id string convention. Id spellings are
 * canonicalized through the adapter registry (`sameNativeSessionId`), so
 * dsh's optional `session-` prefix never splits the comparison (G2-B).
 */
export function isNativeSessionSharedWithLiveAgents(
  provider: string,
  nativeSessionId: string,
  excludeAgentId: string | undefined,
  agents: readonly PaseoAgentRecord[],
): boolean {
  const family = resolveProviderFamily(provider);
  return agents.some((agent) => {
    if (excludeAgentId !== undefined && agent.id === excludeAgentId) return false;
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
  | { ok: false; status: "failed" | "skipped"; error: string };

/**
 * Shared-native protection layer 3 (defense in depth), the ONE guard every
 * irreversible `deleteNative` path goes through — `ephemeralOrphans` and
 * `uncleanedNativeResiduals` alike, so the protection is symmetric. The live
 * agent list is re-read in REAL TIME immediately before each delete
 * (`gateway.listAgents`, full pagination — CL-F1 unified pre-delete
 * re-check): fail closed when that read fails, skip when another live agent
 * still owns the native session, so a sharer appearing mid-batch is seen.
 * Ownerless targets (ephemeral shells) OMIT `excludeAgentId`, so the sharing
 * check excludes nobody and ANY live holder counts as a sharer; residuals pass
 * their owning agent id. The caller settles (push + audit) with its own
 * targetId semantics; the guard never deletes.
 */
async function verifyLiveBeforeHardDelete(
  dependencies: AuditDependencies,
  target: { provider: string; nativeSessionId: string; excludeAgentId?: string },
): Promise<HardDeleteLiveGuard> {
  let agents: PaseoAgentRecord[];
  try {
    agents = await dependencies.gateway.listAgents(dependencies.paseo);
  } catch {
    return { ok: false, status: "failed", error: LIVE_LIST_UNAVAILABLE_ERROR };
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

/** The ONE real-time snapshot collection shared by audit and repair. */
async function collectConsistencySnapshot(
  dependencies: AuditDependencies,
): Promise<ConsistencySnapshot> {
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const adapters = dependencies.adapters ?? allAdapters;
  const now = dependencies.now ?? (() => new Date());
  const warnings: string[] = [];

  let agents: PaseoAgentRecord[] = [];
  let agentsAvailable = true;
  try {
    agents = await dependencies.gateway.listAgents(dependencies.paseo);
  } catch (error) {
    agentsAvailable = false;
    warnings.push(
      `Paseo agent list failed: ${errorMessage(error, "unknown error")}; audit results may be incomplete`,
    );
  }

  // W3: official workspace membership replaces the former read-only
  // `projects/workspaces.json` projection. Only the UNIQUE workspace ids
  // referenced by non-archived agents are resolved; `active` and `unknown`
  // memberships never produce orphans (unknown already carries a warning).
  const referencedWorkspaceIds = [
    ...new Set(
      agents
        .filter((agent) => !agent.archivedAt && agent.workspaceId)
        .map((agent) => agent.workspaceId as string),
    ),
  ];
  let workspaceStatuses = new Map<string, WorkspaceMembershipStatus>();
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
      `workspace membership resolution failed: ${errorMessage(error, "unknown error")}; workspace orphans withheld (fail-safe)`,
    );
  }

  const orphanWorkspaceAgents: ConsistencyAuditReport["orphanWorkspaceAgents"] = [];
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

  // Task K: cross-host orphan children. Classification is read-only and
  // fail-safe: an unavailable hosts directory or parent host yields warnings
  // and `unverified` items, never a repairable orphan.
  const collectCrossHost =
    dependencies.collectCrossHostChildren ?? collectCrossHostOrphanChildren;
  const crossHostResult = await collectCrossHost({
    paseo: dependencies.paseo,
    gateway: dependencies.gateway,
    agents,
  });
  const crossHostOrphanChildren = crossHostResult.items;
  warnings.push(...crossHostResult.warnings);

  // v0.6.0: ownership is scoped per provider family (canonical id spelling),
  // so an unrelated provider that reuses the same raw session id never hides
  // another family's real orphan.
  const activeNativeSessionIds = createNativeSessionOwnership(agents);
  const ephemeralOrphans: EphemeralOrphanItem[] = [];
  for (const adapter of adapters) {
    if (!adapter.capabilities.detectEphemeral || !adapter.scanEphemeralOrphans) continue;
    try {
      const scanResult = await adapter.scanEphemeralOrphans({
        activeNativeSessionIds,
        env: dependencies.env,
        home: dependencies.home,
      });
      ephemeralOrphans.push(...scanResult.items);
      // Merge adapter-reported warnings (locked/corrupt DB, missing module...).
      warnings.push(...scanResult.warnings);
    } catch (error) {
      // A provider scan must never break the whole audit, but it must be
      // visible to the user (G3).
      warnings.push(
        `provider "${adapter.id}" ephemeral scan failed: ${errorMessage(error, "unknown error")}`,
      );
    }
  }

  let pendingItems: ReturnType<PendingNativeCleanupStore["list"]> = [];
  try {
    await dependencies.pendingStore.load();
    pendingItems = dependencies.pendingStore.list();
  } catch (error) {
    warnings.push(
      `pending cleanup queue load failed: ${errorMessage(error, "unknown error")}`,
    );
  }
  // Shared-native protection layer 2: a queued residual still owned by another
  // live Paseo agent must never surface as a cleanup target. When the live list
  // is unavailable, sharing cannot be verified: items stay visible alongside
  // the degraded-snapshot warning, but repair refuses to delete (fail-closed).
  const uncleanedNativeResiduals: ConsistencyAuditReport["uncleanedNativeResiduals"] = [];
  for (const item of pendingItems) {
    if (
      agentsAvailable &&
      isNativeSessionSharedWithLiveAgents(item.provider, item.nativeSessionId, item.agentId, agents)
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
  return (await collectConsistencySnapshot(dependencies)).report;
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
  input: { categories: AuditCategory[]; dryRun: boolean; confirmTargetIds?: string[] },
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

  // Same snapshot collection as the audit: no dryRun/execution divergence.
  const snapshot = await collectConsistencySnapshot(dependencies);
  const report = snapshot.report;
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);
  const now = dependencies.now ?? (() => new Date());
  const repairBudgetMs = dependencies.repairBudgetMs ?? DEFAULT_REPAIR_BUDGET_MS;
  const results: RepairResult[] = [];
  // One directory walk per repair run for adapters that scan opaque directories.
  const claudeProjects = createClaudeProjectsIndex();

  const confirmIds = new Set(input.confirmTargetIds ?? []);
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
      console.warn("[archived-session-cleanup] audit log write failed", error);
    }
  };

  const push = (
    category: AuditCategory,
    targetId: string,
    action: string,
    status: RepairResult["status"],
    error: string | null = null,
  ) => results.push({ category, targetId, action, status, error });

  // v0.6.0 hard-delete batch gate: every executed irreversible delete passes
  // here BEFORE touching the provider. Dry runs and reversible archiving are
  // not counted; the first target is always attempted (never swallowed).
  const repairStartedAt = now().getTime();
  let hardDeletesStarted = 0;
  const hardDeleteGate = (): string | null => {
    if (hardDeletesStarted >= REPAIR_BATCH_LIMIT) return REPAIR_BATCH_LIMIT_REACHED;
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
    if (archiveAttemptsStarted >= ARCHIVE_REPAIR_BATCH_LIMIT) {
      return ARCHIVE_REPAIR_BATCH_LIMIT_REACHED;
    }
    if (archiveAttemptsStarted > 0 && now().getTime() - repairStartedAt >= repairBudgetMs) {
      return ARCHIVE_REPAIR_BUDGET_EXHAUSTED;
    }
    return null;
  };

  // ONE real-time full list per executed archive batch, shared by every
  // guarded archive instead of a per-target fetch inside the guard. A failed
  // prefetch fails the archive targets closed — never archive against a
  // stale or absent list.
  const archiveRepairSelected =
    !input.dryRun &&
    dependencies.archiveAgent !== undefined &&
    (input.categories.includes("orphanWorkspaceAgents") ||
      input.categories.includes("crossHostOrphanChildren"));
  let prefetchedAgents: PaseoAgentRecord[] | undefined;
  let archiveListUnavailable = false;
  if (archiveRepairSelected) {
    try {
      prefetchedAgents = await dependencies.gateway.listAgents(dependencies.paseo);
    } catch {
      archiveListUnavailable = true;
    }
  }

  for (const category of input.categories) {
    if (category === "orphanWorkspaceAgents") {
      for (const item of report.orphanWorkspaceAgents) {
        const action = "归档所属工作区已归档或缺失的会话";
        if (input.dryRun) {
          push(category, item.agentId, action, "planned");
          continue;
        }
        // Pre-extract the native identity from the shared snapshot so the
        // audit keeps the real id after the record is archived.
        const orphanRecord = snapshot.agents.find((agent) => agent.id === item.agentId);
        const nativeSessionId = orphanRecord ? extractNativeSessionId(orphanRecord) : null;
        if (!dependencies.archiveAgent) {
          push(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        if (archiveListUnavailable) {
          push(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        const archiveGateReason = archiveGate();
        if (archiveGateReason) {
          push(category, item.agentId, action, "skipped", archiveGateReason);
          continue;
        }
        archiveAttemptsStarted += 1;
        try {
          const outcome = await dependencies.archiveAgent(item.agentId, prefetchedAgents);
          if (outcome.status === "archived") {
            push(category, item.agentId, action, "repaired");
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
            push(category, item.agentId, action, "skipped", outcome.reason);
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
          const message = errorMessage(error, "Archive failed");
          push(category, item.agentId, action, "failed", message);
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
        const action = "归档跨主机孤儿子会话";
        // Pre-extract the native identity from the shared snapshot so the
        // audit keeps the real id even after the record is archived.
        const childRecord = snapshot.agents.find((agent) => agent.id === item.agentId);
        const nativeSessionId = childRecord ? extractNativeSessionId(childRecord) : null;
        // Unverified parents are never repairable — preview and execution both
        // surface them as skipped with the concrete verification blocker.
        if (item.classification !== "orphan") {
          push(category, item.agentId, action, "skipped", `parent unverified (${item.reason}); not repairable`);
          continue;
        }
        if (input.dryRun) {
          push(category, item.agentId, action, "planned");
          continue;
        }
        if (!dependencies.archiveAgent) {
          push(category, item.agentId, action, "failed", "Paseo archive API unavailable");
          continue;
        }
        if (archiveListUnavailable) {
          push(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        const archiveGateReason = archiveGate();
        if (archiveGateReason) {
          push(category, item.agentId, action, "skipped", archiveGateReason);
          continue;
        }
        archiveAttemptsStarted += 1;
        try {
          const outcome = await dependencies.archiveAgent(item.agentId, prefetchedAgents);
          if (outcome.status === "archived") {
            push(category, item.agentId, action, "repaired");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId,
              status: "repaired",
              error: null,
            });
          } else {
            push(category, item.agentId, action, "skipped", outcome.reason);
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
          const message = errorMessage(error, "Archive failed");
          push(category, item.agentId, action, "failed", message);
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
      for (const item of report.ephemeralOrphans) {
        const action = `删除临时空壳孤儿（${item.reason}）`;
        if (input.dryRun) {
          push(
            category,
            item.nativeSessionId,
            action,
            snapshot.agentsAvailable ? "planned" : "skipped",
            snapshot.agentsAvailable ? null : LIVE_LIST_UNAVAILABLE_PREVIEW,
          );
          continue;
        }
        if (!snapshot.agentsAvailable) {
          push(category, item.nativeSessionId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        if (!confirmIds.has(item.nativeSessionId)) {
          push(category, item.nativeSessionId, action, "skipped", "Not in confirmTargetIds; skipped");
          continue;
        }
        const adapter = getAdapter(item.provider);
        if (!adapter?.capabilities.hardDelete) {
          push(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
          continue;
        }
        const gate = hardDeleteGate();
        if (gate) {
          push(category, item.nativeSessionId, action, "skipped", gate);
          continue;
        }
        // Layer 3: the SAME pre-delete live re-check residuals use (symmetric guard).
        // The shell is ownerless: omit excludeAgentId so the guard's ownerless
        // branch treats ANY live holder of this native session as a sharer.
        const guard = await verifyLiveBeforeHardDelete(dependencies, {
          provider: item.provider,
          nativeSessionId: item.nativeSessionId,
        });
        if (!guard.ok) {
          push(category, item.nativeSessionId, action, guard.status, guard.error);
          await audit({
            category,
            targetId: item.nativeSessionId,
            provider: item.provider,
            nativeSessionId: item.nativeSessionId,
            status: guard.status,
            error: guard.error,
          });
          continue;
        }
        hardDeletesStarted += 1;
        try {
          const result = await adapter.deleteNative(
            {
              record: {
                id: ephemeralRecordId(item.nativeSessionId),
                provider: item.provider,
                cwd: paseoHome,
                archivedAt: null,
                persistence: { provider: item.provider, sessionId: item.nativeSessionId },
                // CL-F4: manual-only Antigravity orphans (brain/jetbox) are
                // routed to their guarded root-contained rm path instead of
                // `agy conversations clean` (which returns "not found" for
                // ids without a summary row). The adapter re-verifies the
                // FULL orphan signature before deleting anything.
                metadata: isManualOnlyOrphanReason(item.reason)
                  ? { cleanupOrphanReason: item.reason }
                  : null,
              },
              nativeSessionId: item.nativeSessionId,
            },
            { env: dependencies.env, home: dependencies.home, launchResolver: dependencies.launchResolver, claudeProjects },
          );
          if (result === "missing") {
            push(category, item.nativeSessionId, action, "skipped", "Already gone");
            await audit({
              category,
              targetId: item.nativeSessionId,
              provider: item.provider,
              nativeSessionId: item.nativeSessionId,
              status: "missing",
              error: null,
            });
          } else if (result === "unsupported") {
            push(category, item.nativeSessionId, action, "skipped", "Provider deletion unsupported");
            await audit({
              category,
              targetId: item.nativeSessionId,
              provider: item.provider,
              nativeSessionId: item.nativeSessionId,
              status: "skipped",
              error: "Provider deletion unsupported",
            });
          } else {
            push(category, item.nativeSessionId, action, "repaired");
            await audit({
              category,
              targetId: item.nativeSessionId,
              provider: item.provider,
              nativeSessionId: item.nativeSessionId,
              status: "deleted",
              error: null,
            });
          }
        } catch (error) {
          const message = errorMessage(error, "Deletion failed");
          push(category, item.nativeSessionId, action, "failed", message);
          await audit({
            category,
            targetId: item.nativeSessionId,
            provider: item.provider,
            nativeSessionId: item.nativeSessionId,
            status: "failed",
            error: message,
          });
        }
      }
    } else if (category === "uncleanedNativeResiduals") {
      for (const item of report.uncleanedNativeResiduals) {
        const action = "清理原生会话残余";
        if (input.dryRun) {
          push(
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
          push(category, item.agentId, action, "failed", LIVE_LIST_UNAVAILABLE_ERROR);
          continue;
        }
        if (!confirmIds.has(item.agentId)) {
          push(category, item.agentId, action, "skipped", "Not in confirmTargetIds; skipped");
          continue;
        }
        const entry = dependencies.pendingStore.get(item.agentId);
        if (!entry) {
          push(category, item.agentId, action, "skipped", "Residual already dequeued");
          continue;
        }
        const adapter = getAdapter(item.provider);
        if (!adapter?.capabilities.hardDelete) {
          push(category, item.agentId, action, "skipped", "Provider deletion unsupported");
          continue;
        }
        const gate = hardDeleteGate();
        if (gate) {
          push(category, item.agentId, action, "skipped", gate);
          continue;
        }
        // Layer 3: the shared pre-delete live check (same guard as ephemeral).
        const guard = await verifyLiveBeforeHardDelete(dependencies, {
          provider: entry.provider,
          nativeSessionId: entry.nativeSessionId,
          excludeAgentId: entry.agentId,
        });
        if (!guard.ok) {
          push(category, item.agentId, action, guard.status, guard.error);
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
            { env: dependencies.env, home: dependencies.home, launchResolver: dependencies.launchResolver, claudeProjects },
          );
          if (result === "unsupported") {
            await dependencies.pendingStore.setError(item.agentId, "Provider deletion unsupported");
            push(category, item.agentId, action, "skipped", "Provider deletion unsupported");
            await audit({
              category,
              targetId: item.agentId,
              provider: item.provider,
              nativeSessionId: entry.nativeSessionId,
              status: "skipped",
              error: "Provider deletion unsupported",
            });
          } else {
            // deleted/missing: the residual is gone — dequeue immediately.
            await dependencies.pendingStore.remove(item.agentId);
            push(category, item.agentId, action, "repaired");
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
          const message = errorMessage(error, "Deletion failed");
          // Failure keeps the item queued with the real error for the next pass.
          await dependencies.pendingStore.setError(item.agentId, message);
          push(category, item.agentId, action, "failed", message);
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

  return { dryRun: input.dryRun, results };
}
