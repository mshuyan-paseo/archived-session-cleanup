/**
 * Dispatch 224-B / ASC-03 (migrated to the v2 ledger): bounded per-key warning
 * throttle for repeated persistence failures of one ledger command (e.g. the
 * observer's resurrection revocation).
 *
 * State is keyed by session (agentId) and the exact ledger identity the failure
 * belongs to (recordId/generation or a stable command key). The first failure
 * warns immediately; further failures of the same key are emitted at most once
 * per interval (60s) and carry how many were suppressed. A success (or a newer
 * key) resets the state. The key table is an LRU bounded at maxKeys (64) so
 * long-running failures across many sessions cannot grow memory without bound.
 *
 * The v1 store's opaque in-memory generation tokens are gone; this module no
 * no longer imports anything from the removed v1 queue store.
 */

export const WARNING_THROTTLE_INTERVAL_MS = 60_000;
export const WARNING_THROTTLE_MAX_KEYS = 64;

export interface WarningThrottleDecision {
  /** True when this failure should be logged now. */
  emit: boolean;
  /** Failures suppressed since the previous emitted warning of this key. */
  suppressedSinceLast: number;
  /** Total failures observed for this key in the current streak. */
  total: number;
}

/** Identity of one ledger failure streak. Plain value; no hidden memory token. */
export type WarningThrottleKey = string | number;

export interface GenerationWarningThrottle {
  record(agentId: string, key: WarningThrottleKey, nowMs: number): WarningThrottleDecision;
  /** Clear the state when this exact key succeeded or is no longer current. */
  resolve(agentId: string, key: WarningThrottleKey): void;
  clear(agentId?: string): void;
}

interface ThrottleState {
  key: WarningThrottleKey;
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
    record(agentId, key, nowMs) {
      const existing = states.get(agentId);
      if (!existing || existing.key !== key) {
        const fresh: ThrottleState = { key, lastEmittedAt: nowMs, suppressed: 0, total: 1 };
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
    resolve(agentId, key) {
      const existing = states.get(agentId);
      if (existing && existing.key === key) {
        states.delete(agentId);
      }
    },
    clear(agentId) {
      if (agentId === undefined) states.clear();
      else states.delete(agentId);
    },
  };
}
