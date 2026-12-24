/**
 * Dispatch 224-B / ASC-01: one reusable cooperative-cancellation gate.
 *
 * Extracted from `service.ts` (220-A / ASC-Z2-02-R1) so every flow that starts a new
 * irreversible delete or archive immediately after a read-only async re-check shares the
 * same contract: refuse before the await when already cancelled, and re-check after the
 * await resolves so a cancellation that landed during the window starts no new side
 * effect. Work whose physical effect was already started is outside this gate and may
 * still settle and write its audit trail.
 */
export type CancellationGateResult<T> =
  | { status: "cancelled" }
  | { status: "ok"; value: T };

export interface CancellationGate {
  /** Synchronous pre-check for loops and dispatch points. */
  isCancelled(): boolean;
  /**
   * Runs `operation` only while not cancelled, then re-checks cancellation AFTER it
   * settles. A cancelled outcome tells the caller to discard the read-only result and
   * start nothing; an error thrown by `operation` propagates unchanged.
   */
  recheck<T>(operation: () => Promise<T>): Promise<CancellationGateResult<T>>;
}

export function createCancellationGate(signal?: AbortSignal): CancellationGate {
  const isCancelled = (): boolean => signal?.aborted === true;
  return {
    isCancelled,
    async recheck<T>(operation: () => Promise<T>): Promise<CancellationGateResult<T>> {
      if (isCancelled()) return { status: "cancelled" };
      const value = await operation();
      if (isCancelled()) return { status: "cancelled" };
      return { status: "ok", value };
    },
  };
}
