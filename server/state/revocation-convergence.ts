/**
 * R137 / ASC-3: production convergence for the session observer's deferred
 * resurrection revocations.
 *
 * `SessionObserver` intentionally keeps snapshots/updates/hooks memory-only and
 * schedules ledger revocations asynchronously. A live agent observed while its
 * residual record is still `purging` cannot be revoked yet, so the observer
 * remembers the id in `deferredRevocations`. Previously
 * `flushResurrectionDequeues()` had no production caller, so a deferred id
 * could linger forever after the gate withdrew the row back to `pending`.
 *
 * This helper is the single production driver:
 *  - observation events call `notifyObservation()` → a coalesced, non-blocking
 *    microtask flush (never inside the synchronous snapshot/update callback);
 *  - settled cleanup/repair batches call `notifyBatchSettled()` → the same
 *    coalesced non-blocking flush;
 *  - a bounded periodic timer (`intervalMs`, default 15s, unref'd) retries only
 *    while `observer.hasDeferredRevocations()` is true;
 *  - `dispose()` clears the timer and awaits any in-flight flush so plugin
 *    unload never leaves a dangling promise or unhandled rejection.
 *
 * The helper never starts any deletion/native work: it only drains ledger CAS
 * `revokeForAgent` commands that the observer's existing logic already
 * scheduled or deferred. Failures are sanitized and logged without throwing.
 */

import { sanitizeErrorForLog } from "../../shared/sanitize";

export const RESURRECTION_CONVERGENCE_INTERVAL_MS = 15_000;

export interface ResurrectionConvergenceObserver {
  flushResurrectionDequeues(): Promise<void>;
  hasDeferredRevocations(): boolean;
}

export interface ResurrectionConvergenceOptions {
  observer: ResurrectionConvergenceObserver;
  /** Periodic retry interval; defaults to 15s. Pass 0 to disable the timer (tests). */
  intervalMs?: number;
  logger?: { warn: (...args: unknown[]) => void };
}

export interface ResurrectionConvergence {
  /** Observation/snapshot/update/hook event: schedule a coalesced async flush. */
  notifyObservation(): void;
  /** Cleanup/repair batch settled: schedule a coalesced async flush. */
  notifyBatchSettled(): void;
  /** Await one fresh flush pass now (tests and explicit convergence points). */
  flushNow(): Promise<void>;
  /** Await every scheduled/queued flush pass (never rejects). */
  whenIdle(): Promise<void>;
  /** Clear the timer and await in-flight flush work. */
  dispose(): Promise<void>;
}

export function createResurrectionConvergence(
  options: ResurrectionConvergenceOptions,
): ResurrectionConvergence {
  const observer = options.observer;
  const log = options.logger ?? console;
  const intervalMs = options.intervalMs ?? RESURRECTION_CONVERGENCE_INTERVAL_MS;
  let disposed = false;
  let scheduled = false;
  let active = 0;
  let chain: Promise<void> = Promise.resolve();

  const requestFlush = (): void => {
    if (disposed) return;
    active += 1;
    chain = chain
      .then(async () => {
        try {
          await observer.flushResurrectionDequeues();
        } catch (error) {
          // Observer tasks contain their own failures; this is defense in depth.
          log.warn(
            "[archived-session-cleanup] resurrection revocation convergence failed",
            sanitizeErrorForLog(error),
          );
        }
      })
      .finally(() => {
        active -= 1;
      });
  };

  const scheduleFlush = (): void => {
    if (disposed || scheduled) return;
    scheduled = true;
    // Coalesce bursts and keep callers (gateway observation callbacks, cleanup
    // settlement hooks) strictly non-blocking.
    queueMicrotask(() => {
      scheduled = false;
      if (disposed) return;
      requestFlush();
    });
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (intervalMs > 0) {
    timer = setInterval(() => {
      if (!disposed && observer.hasDeferredRevocations()) requestFlush();
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  }

  async function whenIdle(): Promise<void> {
    for (;;) {
      if (scheduled) {
        await Promise.resolve();
        continue;
      }
      const snapshot = chain;
      await snapshot;
      if (snapshot === chain && !scheduled && active === 0) return;
    }
  }

  return {
    notifyObservation: scheduleFlush,
    notifyBatchSettled: scheduleFlush,
    flushNow: () => {
      requestFlush();
      return whenIdle();
    },
    whenIdle,
    dispose: async () => {
      disposed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await whenIdle();
    },
  };
}
