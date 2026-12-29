/**
 * Fix-ASC-Timeout: server-side single-flight background operation manager.
 *
 * The Paseo host (plugins/runtime.js REQUEST_TIMEOUT_MS = 30_000, unchanged
 * since 0.21.5) hard-caps
 * every plugin RPC at 30 seconds and never sends a cancellation signal to the
 * plugin, so a long synchronous repair/cleanup RPC was rejected by the host
 * while the plugin kept deleting in the background (false failure + unbounded
 * runaway). The plugin server hosts the long work itself on a LONG-LIVED
 * service identity PaseoApi:
 *  - Paseo 0.23.0+: `server.paseo` (the plugin's service-account API, alive
 *    for the whole contribution). A handler's `context.paseo` is CALLER-SCOPED
 *    and is disposed as soon as the RPC handler promise settles — it must
 *    never be stored or handed to a background task (R218 / D-A5 / S-A1).
 *  - Paseo 0.22.4 (transitional, no `server.paseo`): the original plugin-level
 *    singleton captured once from the long-lived archive hook / legacy RPC
 *    context is kept until every host is upgraded.
 * The manager resolves its service API through `getPaseo` (injected by
 * `index.server.ts`) and `start` accepts NO caller API at all:
 *
 *  - `start` validates input + the single-flight mutex, creates the
 *    AbortController and the initial `running` snapshot, kicks off the async
 *    executor and returns a SAFE COPY of the snapshot in <50ms;
 *  - at most ONE running task exists at any time; a second start throws the
 *    explicit Chinese conflict error;
 *  - `status` returns the current/latest snapshot (only ONE is kept in memory
 *    — no unbounded history array);
 *  - `cancel` cooperatively aborts the matching running task: the executor
 *    checks the signal before every next target, work that already passed a
 *    commit gate continues to its truthful settlement (including its immediate
 *    audit-log write), and the snapshot closes as `cancelled` with the partial
 *    results preserved;
 *  - background repair/cleanup are not bound by the legacy synchronous RPC
 *    time budgets or batch limits (bounded by MAX_OPERATION_TARGETS +
 *    cancellation instead of the host RPC cap), so a 119-item brain_orphan
 *    confirmation completes in ONE task;
 *  - `dispose` aborts any running task and waits at most
 *    OPERATION_DISPOSE_WAIT_MS (5 seconds) for already-admitted work to settle
 *    before the gateway is disposed. This is a BOUNDED shutdown wait, not a
 *    guarantee of lossless shutdown: on timeout it logs a sanitized warning,
 *    never kills a child and never writes a fake terminal state. Durable
 *    `purging` intents stay on disk — v2 ledger rows for residuals and the
 *    `archived-cleanup-intent.json` journal for archived cleanup — so the next
 *    startup can read-only recover/reconcile (never auto-delete) the leftover
 *    work (R137 / ASC-2).
 */

import type { PaseoApi } from "@getpaseo/client";

import {
  MAX_OPERATION_TARGETS,
  startOperationRpc,
  type OperationProgress,
  type OperationSnapshot,
  type OperationStartRequest,
} from "../shared/contracts";
import type { ArchivedCleanupRecovery } from "../shared/contracts";
import { sanitizeDisplayError, sanitizeErrorForLog } from "../shared/sanitize";
import {
  HARD_DELETE_CONFIRM_ERROR,
  OPERATION_TARGETS_ERROR,
  RESIDUAL_CONFIRMATION_REQUIRED_ERROR,
  RESIDUAL_REF_INVALID_ERROR,
  runConsistencyAudit,
  runConsistencyRepair,
  validateRepairConfirmationBounds,
  type AuditDependencies,
} from "./audit/reconciler";
import {
  cleanupArchivedSessions,
  type CleanupSessionsDependencies,
} from "./service";

/** Explicit Chinese single-flight conflict error surfaced to the user. */
export const OPERATION_BUSY_ERROR =
  "已有任务正在运行，请等待当前任务完成或取消后再试";

// 240-J-r3: shared with the runConsistencyRepair third defense layer.
export { OPERATION_TARGETS_ERROR, RESIDUAL_REF_INVALID_ERROR };

/** 229-5: dispose waits at most this long for already-committed work to settle. */
export const OPERATION_DISPOSE_WAIT_MS = 5_000;

export interface OperationExecutionContext {
  /** Long-lived service API resolved by the manager for this background task. */
  paseo: PaseoApi;
  signal: AbortSignal;
  onProgress: (update: Partial<OperationProgress>) => void;
  /** R137 / ASC-2: snapshot/operation id, persisted in durable cleanup intents. */
  operationId: string;
}

export interface OperationManagerOptions {
  /**
   * R218 / D-A5 / S-A1: resolves the long-lived plugin service API for the
   * background task (`server.paseo` on 0.23.0+, the transitional 0.22.4
   * capture when absent). Never an RPC caller-scoped `context.paseo`.
   */
  getPaseo: () => PaseoApi;
  /**
   * Builds the audit/repair engine dependencies for one task (gateway,
   * pendingStore, guarded archiveAgent, launchResolver, env…). Supplied by
   * `index.server.ts` with the production wiring for the background
   * audit/repair operations; tests inject mock engines through this seam.
   */
  createAuditDependencies: (context: OperationExecutionContext) => AuditDependencies;
  /**
   * Builds the cleanup engine dependencies for one task, including the
   * per-item `onResult` audit-log writer (immediate, never end-batched).
   */
  createCleanupDependencies: (context: OperationExecutionContext) => CleanupSessionsDependencies;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Injectable id factory for deterministic tests. */
  createId?: () => string;
  /**
   * R137 / ASC-3: called after any background operation reaches a terminal
   * snapshot (non-blocking; failures are sanitized and swallowed). Production
   * wires observer resurrection-dequeue convergence here.
   */
  onOperationSettled?: (snapshot: OperationSnapshot) => void | Promise<void>;
}

export interface OperationManager {
  /** Synchronous <50ms registration; returns a deep copy of the snapshot. */
  start(input: OperationStartRequest): OperationSnapshot;
  /** Current/latest snapshot; omitted id returns it, unknown id returns null. */
  status(operationId?: string): OperationSnapshot | null;
  /** Cooperative cancel; terminal snapshots are returned unchanged, no throw. */
  cancel(operationId: string): OperationSnapshot | null;
  /** Abort + await any in-flight task; called BEFORE gateway.dispose(). */
  dispose(): Promise<void>;
  /**
   * R137 / ASC-2: surface a read-only reconciled interrupted archived cleanup
   * as a synthetic `status:"interrupted"` snapshot. It never blocks a new
   * explicit cleanup and is never presented as a running task.
   *
   * R137 r2 / R137-1: accepted only before this process has admitted any real
   * operation. Once a real operation has been accepted (running OR terminal),
   * the monotonic operation epoch permanently blocks late startup recovery
   * from overwriting the newer snapshot/results/summary.
   */
  reportRecoveredArchivedCleanup(recovery: ArchivedCleanupRecovery): boolean;
  /**
   * R137 r2 / R137-3: subscribe to accepted recovery landings so the server
   * can push a controlled refresh signal to connected clients. Returns an
   * idempotent unsubscribe used by subscription cleanup/dispose.
   */
  subscribeRecoveredArchivedCleanup(listener: (snapshot: OperationSnapshot) => void): () => void;
}

interface OperationEntry {
  snapshot: OperationSnapshot;
  controller: AbortController;
  /** Never rejects: execute() settles every outcome into the snapshot. */
  settled: Promise<void>;
}

export function createOperationManager(options: OperationManagerOptions): OperationManager {
  const now = options.now ?? (() => new Date());
  let sequence = 0;
  const createId =
    options.createId ?? (() => `op-${now().getTime().toString(36)}-${(sequence += 1)}`);
  let current: OperationEntry | null = null;
  let disposed = false;
  /**
   * R137 r2 / R137-1: monotonic count of real operations admitted by this
   * manager instance. Startup recovery is only valid while this is still 0;
   * a terminal new operation keeps the lock (unlike checking status==="running").
   */
  let acceptedOperationEpoch = 0;
  const recoveryListeners = new Set<(snapshot: OperationSnapshot) => void>();

  // Deep copy so callers can never mutate the live snapshot by reference.
  const copy = (snapshot: OperationSnapshot): OperationSnapshot => structuredClone(snapshot);

  async function execute(
    entry: OperationEntry,
    input: OperationStartRequest,
  ): Promise<void> {
    const { signal } = entry.controller;
    const snapshot = entry.snapshot;
    const onProgress = (update: Partial<OperationProgress>): void => {
      Object.assign(snapshot.progress, update);
    };
    try {
      // Resolved from the long-lived service identity, never from the caller's
      // short-lived RPC handler context.
      const paseo = options.getPaseo();
      if (input.kind === "audit") {
        const report = await runConsistencyAudit(
          options.createAuditDependencies({ paseo, signal, onProgress, operationId: snapshot.id }),
        );
        // A cancelled scan is partial: never surface it as a finished report.
        if (!signal.aborted) snapshot.auditReport = report;
      } else if (input.kind === "repair") {
        const report = await runConsistencyRepair(
          {
            categories: input.categories,
            dryRun: input.dryRun,
            confirmTargetIds: input.confirmTargetIds,
            confirmResidualGenerations: input.confirmResidualGenerations,
            confirmResidualRefs: input.confirmResidualRefs,
          },
          {
            ...options.createAuditDependencies({ paseo, signal, onProgress, operationId: snapshot.id }),
            signal,
            // Background repair is the only repair path (240-J-r2 removed the
            // synchronous RPC): it has no wall-clock or count budget; the
            // upper bound is MAX_OPERATION_TARGETS + cooperative cancellation.
          },
        );
        // Partial results stay attached on cancel/failure for the UI + re-audit.
        snapshot.repairReport = report;
      } else {
        const outcome = await cleanupArchivedSessions(input.agentIds, {
          ...options.createCleanupDependencies({ paseo, signal, onProgress, operationId: snapshot.id }),
          signal,
        });
        snapshot.cleanupResults = outcome.results;
        snapshot.cleanupSummary = outcome.summary;
      }
      snapshot.status = signal.aborted ? "cancelled" : "completed";
    } catch (error) {
      snapshot.status = signal.aborted ? "cancelled" : "failed";
      // 89-A R3-G1-03: the snapshot error is toasted verbatim by the client — redact + cap it.
      snapshot.error = sanitizeDisplayError(error, "任务执行失败");
    } finally {
      snapshot.finishedAt = now().toISOString();
      snapshot.progress.phase = "finalizing";
      if (options.onOperationSettled) {
        try {
          const outcome = options.onOperationSettled(copy(snapshot));
          if (outcome && typeof (outcome as PromiseLike<void>).then === "function") {
            void Promise.resolve(outcome).catch((error) => {
              console.warn(
                "[archived-session-cleanup] onOperationSettled hook failed",
                sanitizeErrorForLog(error),
              );
            });
          }
        } catch (error) {
          console.warn(
            "[archived-session-cleanup] onOperationSettled hook failed",
            sanitizeErrorForLog(error),
          );
        }
      }
    }
  }

  function start(input: OperationStartRequest): OperationSnapshot {
    if (disposed) throw new Error("插件已停止，无法启动新任务");
    if (current && current.snapshot.status === "running") {
      throw new Error(OPERATION_BUSY_ERROR);
    }
    // Entry-level confirmation gate, identical to runConsistencyRepair and the
    // op.start transport schema: an illegal irreversible call is refused
    // synchronously, before any snapshot exists. Since 240-J-r2 removed the
    // synchronous audit/repair RPCs this is the only repair entry point.
    if (input.kind === "repair") {
      const irreversible =
        input.categories.includes("ephemeralOrphans") ||
        input.categories.includes("uncleanedNativeResiduals");
      if (
        input.dryRun === false &&
        irreversible &&
        (!input.confirmTargetIds || input.confirmTargetIds.length === 0)
      ) {
        throw new Error(HARD_DELETE_CONFIRM_ERROR);
      }
      validateRepairConfirmationBounds(input);
      // 229-5: residual cleanup is confirmed only by recordId+generation refs.
      if (
        input.dryRun === false &&
        input.categories.includes("uncleanedNativeResiduals") &&
        (!input.confirmResidualRefs || input.confirmResidualRefs.length === 0)
      ) {
        throw new Error(RESIDUAL_CONFIRMATION_REQUIRED_ERROR);
      }
    }
    if (input.kind === "cleanup") {
      if (input.agentIds.length === 0 || input.agentIds.length > MAX_OPERATION_TARGETS) {
        throw new Error(OPERATION_TARGETS_ERROR);
      }
    }
    // Defense in depth for direct (non-RPC) callers: parse through the SAME
    // op.start contract the host applies, normalizing defaults (e.g. repair
    // dryRun:true) and enforcing every remaining input constraint.
    const parsedInput = startOperationRpc.input.safeParse(input);
    if (!parsedInput.success) throw parsedInput.error;
    input = parsedInput.data;

    const controller = new AbortController();
    // All validation passed: this real operation is now admitted. From this
    // point on, a late startup recovery report can never overwrite current.
    acceptedOperationEpoch += 1;
    const snapshot: OperationSnapshot = {
      id: createId(),
      kind: input.kind,
      status: "running",
      startedAt: now().toISOString(),
      finishedAt: null,
      cancelRequested: false,
      progress: {
        phase: "scanning",
        processed: 0,
        total: null,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        detail: null,
      },
      error: null,
      ...(input.kind === "repair" ? { categories: input.categories, dryRun: input.dryRun } : {}),
      auditReport: null,
      repairReport: null,
      cleanupResults: null,
      cleanupSummary: null,
      // Adoption contract: a re-entering screen must learn the submitted ids
      // from the snapshot alone, so a cancelled adopted cleanup keeps its
      // remainder continuable (client cleanupIds adoption).
      agentIds: input.kind === "cleanup" ? [...input.agentIds] : null,
    };
    const entry: OperationEntry = { snapshot, controller, settled: Promise.resolve() };
    // execute() never rejects; the settled promise is awaited by dispose().
    entry.settled = execute(entry, input);
    current = entry;
    return copy(snapshot);
  }

  function status(operationId?: string): OperationSnapshot | null {
    if (!current) return null;
    if (operationId !== undefined && current.snapshot.id !== operationId) return null;
    return copy(current.snapshot);
  }

  function cancel(operationId: string): OperationSnapshot | null {
    if (current && current.snapshot.id === operationId) {
      if (current.snapshot.status === "running") {
        current.snapshot.cancelRequested = true;
        current.controller.abort();
      }
      return copy(current.snapshot);
    }
    // Unknown id: answer with the current/latest snapshot (or null), no throw.
    return current ? copy(current.snapshot) : null;
  }

  async function dispose(): Promise<void> {
    disposed = true;
    const entry = current;
    if (!entry) {
      recoveryListeners.clear();
      return;
    }
    if (entry.snapshot.status === "running") {
      entry.snapshot.cancelRequested = true;
      entry.controller.abort();
    }
    // 229-5: cancellation never retracts work that already passed commitGate.
    // Wait at most OPERATION_DISPOSE_WAIT_MS for it to settle; on timeout do
    // NOT kill the child or write a fake terminal state — the durable intent
    // (`purging`) stays on disk and read-only startup recovery converges it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      entry.settled.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), OPERATION_DISPOSE_WAIT_MS);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      console.warn(
        "[archived-session-cleanup] operation dispose timed out after 5s; already-committed work keeps settling and its persisted intent stays recoverable",
      );
    }
    recoveryListeners.clear();
  }

  function reportRecoveredArchivedCleanup(recovery: ArchivedCleanupRecovery): boolean {
    // R137 r2 / R137-1: a real operation accepted by this process owns the
    // snapshot forever — running OR terminal. A late startup recovery must
    // never replace cleanupResults/cleanupSummary (or any terminal snapshot).
    if (disposed || acceptedOperationEpoch > 0) return false;
    const snapshot: OperationSnapshot = {
      id: recovery.operationId,
      kind: "cleanup",
      status: "interrupted",
      startedAt: recovery.startedAt ?? recovery.reconciledAt,
      finishedAt: null,
      cancelRequested: false,
      progress: {
        phase: "finalizing",
        processed: recovery.knownProgress.processed,
        total: recovery.knownProgress.total,
        succeeded: recovery.knownProgress.succeeded,
        skipped: recovery.knownProgress.skipped,
        failed: recovery.knownProgress.failed,
        detail: "上次清理被中断，已完成只读对账（不会自动删除）",
      },
      error: null,
      auditReport: null,
      repairReport: null,
      cleanupResults: null,
      cleanupSummary: null,
      agentIds: recovery.targets.map((target) => target.agentId),
      archivedCleanupRecovery: recovery,
    };
    current = { snapshot, controller: new AbortController(), settled: Promise.resolve() };
    for (const listener of [...recoveryListeners]) {
      try {
        listener(copy(snapshot));
      } catch (error) {
        console.warn(
          "[archived-session-cleanup] recovered archived cleanup listener failed",
          sanitizeErrorForLog(error),
        );
      }
    }
    return true;
  }

  function subscribeRecoveredArchivedCleanup(
    listener: (snapshot: OperationSnapshot) => void,
  ): () => void {
    recoveryListeners.add(listener);
    return () => {
      recoveryListeners.delete(listener);
    };
  }

  return {
    start,
    status,
    cancel,
    dispose,
    reportRecoveredArchivedCleanup,
    subscribeRecoveredArchivedCleanup,
  };
}
