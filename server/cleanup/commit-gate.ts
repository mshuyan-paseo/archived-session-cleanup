// The single commitGate for irreversible operations. All asynchronous read-only
// checks happen before this call; after the write-ahead await, cancellation,
// stage transition and invoking run() happen in one synchronous section.

import type { ResidualLedger } from "./ledger.ts";
import type { ResidualRef } from "./types.ts";

export type AttemptStage = "admitted" | "committed" | "settled";
export type CommitKind = "PURGE" | "PURGE_BATCH" | "DELETE_PASEO";
export type GateFailureReason = "cancelled" | "guard" | "stale" | "persistence" | "not_allowed";

export interface Attempt {
  id: string;
  operationId: string;
  stage: AttemptStage;
  signal?: AbortSignal;
}

export interface CommitTarget {
  ledgerBacked: boolean;
  ref?: ResidualRef;
}

export type GateResult<T> =
  | { committed: true; result: T }
  | { committed: false; reason: GateFailureReason };

export interface CommitGateInput<T> {
  attempt: Attempt;
  kind: CommitKind;
  targets: readonly CommitTarget[];
  guardValid: boolean;
  ledger?: Pick<ResidualLedger, "transact">;
  /** r3-6: synchronous observer-memory state, re-checked after every prewrite await. */
  isStillAllowed?: () => boolean;
  run: () => Promise<T>;
}

let attemptSequence = 0;

export function createAttempt(options: {
  operationId?: string;
  signal?: AbortSignal;
  id?: string;
} = {}): Attempt {
  attemptSequence += 1;
  return {
    id: options.id ?? `attempt-${Date.now().toString(36)}-${attemptSequence}`,
    operationId: options.operationId ?? "operation",
    stage: "admitted",
    signal: options.signal,
  };
}

export async function commitGate<T>(input: CommitGateInput<T>): Promise<GateResult<T>> {
  const { attempt, kind, targets, guardValid, run } = input;
  if (attempt.stage !== "admitted" || isAborted(attempt.signal)) {
    return { committed: false, reason: "cancelled" };
  }
  if (!guardValid) return { committed: false, reason: "guard" };
  if (input.isStillAllowed && !input.isStillAllowed()) {
    return { committed: false, reason: "not_allowed" };
  }

  const persistent =
    kind === "DELETE_PASEO"
      ? []
      : targets.filter((target) => target.ledgerBacked);
  if (persistent.length > 0) {
    const refs: ResidualRef[] = [];
    for (const target of persistent) {
      if (!target.ref) return { committed: false, reason: "guard" };
      refs.push(target.ref);
    }
    if (!input.ledger) return { committed: false, reason: "persistence" };
    try {
      const result = await input.ledger.transact({
        type: "beginAttempts",
        attemptId: attempt.id,
        refs,
      });
      if (!result.applied) return { committed: false, reason: "stale" };
    } catch {
      return { committed: false, reason: "persistence" };
    }
  }

  const withdrawIntent = async (): Promise<void> => {
    if (persistent.length > 0 && input.ledger) {
      try {
        await input.ledger.transact({ type: "abortAttempts", attemptId: attempt.id });
      } catch {
        // Q remains on disk; startup recovery will only inspect it.
      }
    }
  };
  // ── synchronous critical section ────────────────────────────────────────
  if (isAborted(attempt.signal)) {
    // Cancellation landed while the intent was being written. Never invoke run().
    await withdrawIntent();
    return { committed: false, reason: "cancelled" };
  }
  if (input.isStillAllowed && !input.isStillAllowed()) {
    // r3-6: target was restored/archived/unarchived or resumed while the intent
    // was being persisted. For ALL kinds never call run(); return Q to pending.
    await withdrawIntent();
    return { committed: false, reason: "not_allowed" };
  }
  attempt.stage = "committed";
  const result = await run();
  return { committed: true, result };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
