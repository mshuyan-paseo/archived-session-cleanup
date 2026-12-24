/**
 * Dispatch 224-B / ASC-03: bounded per-generation warning throttle for repeated
 * persistence failures of one queued residual.
 *
 * State is keyed by session (agentId) and carries the exact queued generation it
 * belongs to (the store's opaque generation token when present, otherwise the
 * immutable generation-bearing fields). The first failure warns immediately; further
 * failures of the same generation are emitted at most once per interval (60s) and
 * carry how many were suppressed; a successful dequeue or a newer generation resets
 * the state. The key table is an LRU bounded at maxKeys (64) so long-running failures
 * across many sessions cannot grow memory without bound.
 */
import {
  isSamePendingCleanupGeneration,
  type PendingNativeCleanupItem,
} from "./pending-native-cleanup-store";

export const WARNING_THROTTLE_INTERVAL_MS = 60_000;
export const WARNING_THROTTLE_MAX_KEYS = 64;

export interface WarningThrottleDecision {
  /** True when this failure should be logged now. */
  emit: boolean;
  /** Failures suppressed since the previous emitted warning of this generation. */
  suppressedSinceLast: number;
  /** Total failures observed for this generation in the current streak. */
  total: number;
}

export interface GenerationWarningThrottle {
  record(agentId: string, expected: PendingNativeCleanupItem, nowMs: number): WarningThrottleDecision;
  /** Clear the state when this exact generation was dequeued or is no longer current. */
  resolve(agentId: string, expected: PendingNativeCleanupItem): void;
  clear(agentId?: string): void;
}

interface ThrottleState {
  expected: PendingNativeCleanupItem;
  lastEmittedAt: number;
  suppressed: number;
  total: number;
}

export function createGenerationWarningThrottle(options: {
  intervalMs?: number;
  maxKeys?: number;
} = {}): GenerationWarningThrottle {
  const intervalMs =
    typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs)
      ? Math.max(0, options.intervalMs)
      : WARNING_THROTTLE_INTERVAL_MS;
  const maxKeys =
    typeof options.maxKeys === "number" && Number.isFinite(options.maxKeys)
      ? Math.max(1, Math.floor(options.maxKeys))
      : WARNING_THROTTLE_MAX_KEYS;
  const states = new Map<string, ThrottleState>();

  const touch = (agentId: string, state: ThrottleState): void => {
    states.delete(agentId);
    states.set(agentId, state);
    while (states.size > maxKeys) {
      const oldest = states.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
  };

  return {
    record(agentId, expected, nowMs) {
      const existing = states.get(agentId);
      if (!existing || !isSamePendingCleanupGeneration(existing.expected, expected)) {
        const fresh: ThrottleState = { expected, lastEmittedAt: nowMs, suppressed: 0, total: 1 };
        touch(agentId, fresh);
        return { emit: true, suppressedSinceLast: 0, total: 1 };
      }
      touch(agentId, existing);
      existing.total += 1;
      if (nowMs - existing.lastEmittedAt >= intervalMs) {
        const suppressedSinceLast = existing.suppressed;
        existing.suppressed = 0;
        existing.lastEmittedAt = nowMs;
        return { emit: true, suppressedSinceLast, total: existing.total };
      }
      existing.suppressed += 1;
      return { emit: false, suppressedSinceLast: 0, total: existing.total };
    },
    resolve(agentId, expected) {
      const existing = states.get(agentId);
      if (existing && isSamePendingCleanupGeneration(existing.expected, expected)) {
        states.delete(agentId);
      }
    },
    clear(agentId) {
      if (agentId === undefined) states.clear();
      else states.delete(agentId);
    },
  };
}
