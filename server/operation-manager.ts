/**
 * Fix-ASC-Timeout: server-side single-flight background operation manager.
 *
 * The Paseo host (plugins/runtime.js REQUEST_TIMEOUT_MS = 30_000, unchanged
 * since 0.21.5) hard-caps
 * every plugin RPC at 30 seconds and never sends a cancellation signal to the
 * plugin, so a long synchronous repair/cleanup RPC was rejected by the host
 * while the plugin kept deleting in the background (false failure + unbounded
 * runaway). The verified long-lived platform contract is that `context.paseo`
 * handed to `server.handle` points at the plugin-level singleton
 * `createPaseoApi(daemonClient)` which stays alive after a single RPC returns
 * until the plugin is unloaded — so the plugin server can host the long work
 * itself:
 *
 *  - `start` validates input + the single-flight mutex, creates the
 *    AbortController and the initial `running` snapshot, kicks off the async
 *    executor and returns a SAFE COPY of the snapshot in <50ms;
 *  - at most ONE running task exists at any time; a second start throws the
 *    explicit Chinese conflict error;
 *  - `status` returns the current/latest snapshot (only ONE is kept in memory
 *    — no unbounded history array);
 *  - `cancel` cooperatively aborts the matching running task: the executor
 *    checks the signal before every next target, lets an already-started
 *    target finish cleanly (including its immediate audit-log write) and
 *    closes as `cancelled` with the partial results preserved;
 *  - background repair/cleanup are not bound by the legacy synchronous RPC
 *    time budgets or batch limits (bounded by MAX_OPERATION_TARGETS +
 *    cancellation instead of the host RPC cap), so a 119-item brain_orphan
 *    confirmation completes in ONE task;
 *  - `dispose` aborts any running task and AWAITS its settlement before the
 *    gateway is disposed, so plugin unload never leaves a dangling promise or
 *    an unhandled rejection.
 */

import type { PaseoApi } from "@getpaseo/client";

import {
  isResidualRef,
  MAX_OPERATION_TARGETS,
  startOperationRpc,
  type OperationProgress,
  type OperationSnapshot,
  type OperationStartRequest,
} from "../shared/contracts";
import { sanitizeDisplayError } from "../shared/sanitize";
import {
  HARD_DELETE_CONFIRM_ERROR,
  RESIDUAL_CONFIRMATION_REQUIRED_ERROR,
  runConsistencyAudit,
  runConsistencyRepair,
  type AuditDependencies,
} from "./audit/reconciler";
import {
  cleanupArchivedSessions,
  type CleanupSessionsDependencies,
} from "./service";

/** Explicit Chinese single-flight conflict error surfaced to the user. */
export const OPERATION_BUSY_ERROR =
  "已有任务正在运行，请等待当前任务完成或取消后再试";

const OPERATION_TARGETS_ERROR = `单次任务目标数不能超过 ${MAX_OPERATION_TARGETS} 项`;

/** 240-J-r2: direct OperationManager callers get the same residual-ref validation as op.start. */
export const RESIDUAL_REF_INVALID_ERROR =
  "Residual cleanup requires valid confirmResidualRefs ({recordId, generation}) from a fresh dry-run preview; refresh and preview again";

/** 229-5: dispose waits at most this long for already-committed work to settle. */
export const OPERATION_DISPOSE_WAIT_MS = 5_000;

export interface OperationExecutionContext {
  paseo: PaseoApi;
  signal: AbortSignal;
  onProgress: (update: Partial<OperationProgress>) => void;
}

export interface OperationManagerOptions {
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
}

export interface OperationManager {
  /** Synchronous <50ms registration; returns a deep copy of the snapshot. */
  start(input: OperationStartRequest, paseo: PaseoApi): OperationSnapshot;
  /** Current/latest snapshot; omitted id returns it, unknown id returns null. */
  status(operationId?: string): OperationSnapshot | null;
  /** Cooperative cancel; terminal snapshots are returned unchanged, no throw. */
  cancel(operationId: string): OperationSnapshot | null;
  /** Abort + await any in-flight task; called BEFORE gateway.dispose(). */
  dispose(): Promise<void>;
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

  // Deep copy so callers can never mutate the live snapshot by reference.
  const copy = (snapshot: OperationSnapshot): OperationSnapshot => structuredClone(snapshot);

  async function execute(
    entry: OperationEntry,
    input: OperationStartRequest,
    paseo: PaseoApi,
  ): Promise<void> {
    const { signal } = entry.controller;
    const snapshot = entry.snapshot;
    const onProgress = (update: Partial<OperationProgress>): void => {
      Object.assign(snapshot.progress, update);
    };
    try {
      if (input.kind === "audit") {
        const report = await runConsistencyAudit(
          options.createAuditDependencies({ paseo, signal, onProgress }),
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
            ...options.createAuditDependencies({ paseo, signal, onProgress }),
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
          ...options.createCleanupDependencies({ paseo, signal, onProgress }),
          signal,
        });
        snapshot.cleanupResults = outcome.results;
      }
      snapshot.status = signal.aborted ? "cancelled" : "completed";
    } catch (error) {
      snapshot.status = signal.aborted ? "cancelled" : "failed";
      // 89-A R3-G1-03: the snapshot error is toasted verbatim by the client — redact + cap it.
      snapshot.error = sanitizeDisplayError(error, "任务执行失败");
    } finally {
      snapshot.finishedAt = now().toISOString();
      snapshot.progress.phase = "finalizing";
    }
  }

  function start(input: OperationStartRequest, paseo: PaseoApi): OperationSnapshot {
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
      const overLimit =
        (input.confirmTargetIds?.length ?? 0) > MAX_OPERATION_TARGETS ||
        (input.confirmResidualGenerations?.length ?? 0) > MAX_OPERATION_TARGETS ||
        (input.confirmResidualRefs?.length ?? 0) > MAX_OPERATION_TARGETS;
      if (overLimit) {
        throw new Error(OPERATION_TARGETS_ERROR);
      }
      if (
        input.confirmResidualRefs !== undefined &&
        !input.confirmResidualRefs.every((ref) => isResidualRef(ref))
      ) {
        throw new Error(RESIDUAL_REF_INVALID_ERROR);
      }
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
      // Adoption contract: a re-entering screen must learn the submitted ids
      // from the snapshot alone, so a cancelled adopted cleanup keeps its
      // remainder continuable (client cleanupIds adoption).
      agentIds: input.kind === "cleanup" ? [...input.agentIds] : null,
    };
    const entry: OperationEntry = { snapshot, controller, settled: Promise.resolve() };
    // execute() never rejects; the settled promise is awaited by dispose().
    entry.settled = execute(entry, input, paseo);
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
    if (!entry) return;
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
  }

  return { start, status, cancel, dispose };
}
