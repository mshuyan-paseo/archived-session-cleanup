/**
 * Pure in-memory session observer (task G module 3).
 *
 * Maintains a `SessionIndex` of every live Paseo agent's native-session
 * metadata, fed by:
 *   1. the gateway observation (initial/reconnect snapshots + agent_update);
 *   2. two ultra-light read-only hooks (`agent.create.after`,
 *      `agent.open.before`) so a just-created/opened agent is known before the
 *      subscription event arrives.
 *
 * IRON RULE: snapshots, updates and hooks NEVER trigger disk I/O. The single
 * bounded exception is resurrection dequeuing: when a reappearing agentId is
 * actually present in the pending queue (checked through the queue's
 * in-memory map, no read), it is removed — a rare, strictly bounded write,
 * not the former per-event write storm. A full snapshot also PRUNES index
 * entries absent from it (memory only): snapshot absence is never treated as
 * a deletion event and never enqueues anything (P2).
 *
 * On `agent_deleted` / `agent_update(kind: "remove")`:
 *   - a registered suppression (this plugin's own cleanup RPC) is consumed and
 *     nothing is enqueued;
 *   - otherwise the metadata is taken from the index, the entry is removed,
 *     and the residual is enqueued ONLY when the native session is not shared
 *     with another live session (shared-native protection layer 1) AND the
 *     provider adapter supports hardDelete.
 */

import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";

import { extractNativeSessionId, getAdapter as registryGetAdapter, resolveProviderFamily, sameNativeSessionId } from "../adapters/registry";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import type { PaseoAgentRecord } from "../paseo/gateway";
import {
  isSamePendingCleanupGeneration,
  type PendingNativeCleanupItem,
  type PendingNativeCleanupStore,
} from "./pending-native-cleanup-store";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import { createGenerationWarningThrottle } from "./warning-throttle";

export interface ObservedAgentEntry {
  agentId: string;
  provider: string;
  nativeSessionId: string | null;
  cwd: string;
  archivedAt: string | null;
}

export interface SessionObserverDependencies {
  pendingStore: PendingNativeCleanupStore;
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
}

export interface SessionObserver {
  /**
   * Full live snapshot (initial connect / reconnect / resync). Upserts every
   * record, then prunes index entries absent from the snapshot — memory only,
   * never deletion evidence (P2).
   */
  applySnapshot(records: readonly PaseoAgentRecord[]): void;
  /** One agent_update upsert. Memory only. */
  applyUpdate(record: PaseoAgentRecord): void;
  /** Read-only agent.create.after hook. Memory only. */
  noteCreated(agent: PluginHookAgent): void;
  /** Read-only agent.open.before hook. Memory only. */
  noteOpened(request: PluginSessionOpenRequest): void;
  /** Register this plugin's own deletion so its echo is not enqueued. */
  suppressAgentDeletion(agentId: string): void;
  /** Roll back a suppression when the plugin's own deleteAgent call failed. */
  unsuppressAgentDeletion(agentId: string): void;
  /**
   * One-time startup reconciliation after pendingStore.load(): dequeue every
   * indexed agent that is still queued (resurrected while the queue loaded).
   */
  reconcileResurrected(): Promise<void>;
  /**
   * Await every scheduled resurrection dequeue and retry ids whose removal
   * failed while the store still holds them (ASC-01).
   */
  flushResurrectionDequeues(): Promise<void>;
  /** Handle agent_deleted / agent_update remove; may enqueue one residual. */
  handleDeletion(agentId: string): Promise<void>;
  /** Layer-1 shared-native check against the live in-memory index. */
  isNativeSessionShared(provider: string, nativeSessionId: string, excludeAgentId: string): boolean;
  get(agentId: string): ObservedAgentEntry | undefined;
  entries(): readonly ObservedAgentEntry[];
  /**
   * Fix-ASC-Speedup §3: monotonic mutation sequence for the live-list reuse
   * gate. Bumped ONLY by sharing-relevant events (snapshot / update / create /
   * open) — never by `handleDeletion`, so this plugin's own batch cleanup does
   * not invalidate its own live-list cache.
   */
  getMutationSeq(): number;
  /** True only while the gateway observation stream is healthy. */
  isObservationHealthy(): boolean;
  /** Set by the gateway wiring on observation error / disconnect / stop. */
  setObservationHealthy(healthy: boolean): void;
}

export function createSessionObserver(dependencies: SessionObserverDependencies): SessionObserver {
  const pendingStore = dependencies.pendingStore;
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const now = dependencies.now ?? (() => new Date());
  const log = dependencies.logger ?? console;

  const index = new Map<string, ObservedAgentEntry>();
  const suppressed = new Set<string>();
  // Fix-ASC-Speedup §3: live-list reuse gate state.
  let mutationSeq = 0;
  let observationHealthy = false;
  // ASC-01 (dispatch 207-D): resurrection dequeues are serialized on their own
  // chain so callers can await settlement (reconcileResurrected) and a failed
  // removal is remembered for retry instead of being lost to a fire-and-forget
  // `void remove`.
  let dequeueChain: Promise<void> = Promise.resolve();
  /**
   * Z2-211-03: retries are tracked per generation, never by bare agent id. A
   * failure marker only describes the exact residual generation whose removal
   * failed; a newer same-id residual written afterwards must stay untouched.
   */
  const failedDequeues = new Map<string, PendingNativeCleanupItem | null>();
  /**
   * Generations already scheduled on the serial chain. Identical-generation
   * events coalesce (no duplicate remove); a strictly newer generation of the
   * same id is appended as its own guarded task instead of being swallowed.
   */
  const queuedDequeues = new Map<string, Array<PendingNativeCleanupItem | null>>();
  /**
   * ASC-03: per-(session, generation) warning throttle for failed dequeues. The first
   * failure warns immediately, then at most one heartbeat per 60s carries the
   * suppressed count; success or a newer generation resets the state. Bounded LRU.
   */
  const dequeueWarningThrottle = createGenerationWarningThrottle();

  /**
   * Resurrection dequeue: the queue premise is "Paseo record externally
   * deleted". A record that exists again invalidates that premise. The check
   * is a synchronous in-memory lookup; disk is touched only for an id that is
   * actually queued (or whose earlier removal failed and is being retried).
   *
   * Removal runs through the store's own serial queue; these tasks are
   * serialized here too so multiple resurrection events cannot interleave
   * removal attempts. A rejection is logged once (sanitized) and the id stays
   * in `failedDequeues`; the next event, reconcileResurrected() or the flush
   * helper retries it.
   */
  function scheduleResurrectionDequeue(agentId: string, expected: PendingNativeCleanupItem | null): void {
    const queued = queuedDequeues.get(agentId) ?? [];
    const alreadyScheduled = queued.some((pendingExpected) =>
      pendingExpected === null || expected === null
        ? pendingExpected === expected
        : isSamePendingCleanupGeneration(pendingExpected, expected),
    );
    if (alreadyScheduled) return;
    queued.push(expected);
    queuedDequeues.set(agentId, queued);
    const task = dequeueChain.then(async () => {
      try {
        if (!expected) {
          // Nothing was queued when this event was observed; a stale failure
          // marker for a missing entry is obsolete.
          if (failedDequeues.get(agentId) === null) failedDequeues.delete(agentId);
          return;
        }
        // Generation-conditional removal: the store checks the expected entry
        // identity atomically inside its own serial queue. If the old residual
        // was already dequeued or replaced by a newer generation, this is a
        // silent no-op that preserves the new entry in memory and on disk.
        const removed = await pendingStore.remove(agentId, expected);
        if (removed) {
          failedDequeues.delete(agentId);
          dequeueWarningThrottle.resolve(agentId, expected);
        } else {
          const failed = failedDequeues.get(agentId);
          if (failed && isSamePendingCleanupGeneration(failed, expected)) failedDequeues.delete(agentId);
          // No longer the queued generation (already dequeued or replaced): reset its warning state.
          dequeueWarningThrottle.resolve(agentId, expected);
        }
      } catch (error) {
        failedDequeues.set(agentId, expected);
        if (expected) {
          const clock = now().getTime();
          const decision = dequeueWarningThrottle.record(
            agentId,
            expected,
            Number.isFinite(clock) ? clock : Date.now(),
          );
          if (decision.emit) {
            const throttleNote =
              decision.total > 1
                ? ` [throttled: ${decision.suppressedSinceLast} suppressed, total ${decision.total}]`
                : "";
            if (throttleNote) {
              log.warn("[session-observer] resurrection dequeue failed", agentId, sanitizeErrorForLog(error), throttleNote);
            } else {
              log.warn("[session-observer] resurrection dequeue failed", agentId, sanitizeErrorForLog(error));
            }
          }
        }
      } finally {
        const remaining = queuedDequeues.get(agentId);
        if (remaining) {
          const index = remaining.findIndex((pendingExpected) =>
            pendingExpected === null || expected === null
              ? pendingExpected === expected
              : isSamePendingCleanupGeneration(pendingExpected, expected),
          );
          if (index >= 0) remaining.splice(index, 1);
          if (remaining.length === 0) queuedDequeues.delete(agentId);
        }
      }
    });
    // The chain itself never rejects; individual task failures are contained
    // above and surfaced through the warning + retry set.
    dequeueChain = task.then(
      () => undefined,
      () => undefined,
    );
  }

  function maybeDequeueResurrected(agentId: string): void {
    const current = pendingStore.get(agentId);
    if (current) {
      // A live agent invalidates the queue premise for whatever generation is
      // currently stored, so capture that exact generation for this dequeue.
      failedDequeues.delete(agentId);
      scheduleResurrectionDequeue(agentId, current);
    } else if (failedDequeues.has(agentId)) {
      // The failed entry is already gone (or a newer generation is not live);
      // never retry a stale failure marker against something it did not observe.
      failedDequeues.delete(agentId);
      dequeueWarningThrottle.clear(agentId);
    }
  }

  function upsert(record: PaseoAgentRecord): void {
    const existing = index.get(record.id);
    const extracted = extractNativeSessionId(record);
    index.set(record.id, {
      agentId: record.id,
      provider: record.provider,
      nativeSessionId: extracted ?? existing?.nativeSessionId ?? null,
      cwd: record.cwd,
      archivedAt: record.archivedAt,
    });
    maybeDequeueResurrected(record.id);
  }

  function applySnapshot(records: readonly PaseoAgentRecord[]): void {
    mutationSeq += 1;
    observationHealthy = true;
    const seenIds = new Set<string>();
    for (const record of records) {
      upsert(record);
      seenIds.add(record.id);
    }
    // Prune stale entries so a reconnect snapshot cannot leave zombie rows
    // that would false-positive the layer-1 sharing check.
    // P2 IRON RULE: this prune ONLY clears the pure in-memory index. Snapshot
    // absence is NEVER deletion evidence: no handleDeletion, no pendingStore
    // write happens here.
    for (const agentId of [...index.keys()]) {
      if (!seenIds.has(agentId)) index.delete(agentId);
    }
  }

  function applyUpdate(record: PaseoAgentRecord): void {
    mutationSeq += 1;
    upsert(record);
  }

  function noteCreated(agent: PluginHookAgent): void {
    mutationSeq += 1;
    const existing = index.get(agent.id);
    index.set(agent.id, {
      agentId: agent.id,
      provider: agent.provider,
      nativeSessionId: existing?.nativeSessionId ?? null,
      cwd: agent.cwd,
      archivedAt: null,
    });
    maybeDequeueResurrected(agent.id);
  }

  function noteOpened(request: PluginSessionOpenRequest): void {
    mutationSeq += 1;
    const existing = index.get(request.agentId);
    index.set(request.agentId, {
      agentId: request.agentId,
      provider: request.provider,
      nativeSessionId: existing?.nativeSessionId ?? null,
      cwd: request.cwd,
      // Opening alone does not prove unarchive; the subscription upsert carries
      // the authoritative archivedAt. Never erase known state here.
      archivedAt: existing?.archivedAt ?? null,
    });
    maybeDequeueResurrected(request.agentId);
  }

  function suppressAgentDeletion(agentId: string): void {
    suppressed.add(agentId);
  }

  /**
   * Roll back a suppression when the plugin's own deleteAgent call FAILED:
   * the record still exists, so a later genuine external deletion of the same
   * agent must not be swallowed by a leaked marker.
   */
  function unsuppressAgentDeletion(agentId: string): void {
    suppressed.delete(agentId);
  }

  /**
   * Startup reconciliation: whichever of pendingStore.load() and the initial
   * gateway snapshot finishes first, run this once after BOTH are ready so a
   * resurrected session observed before the queue load still gets dequeued.
   * Zero disk I/O when nothing in the index is queued (get is an in-memory
   * lookup; remove runs only for actual hits).
   */
  async function reconcileResurrected(): Promise<void> {
    const ids = new Set<string>([...index.keys(), ...failedDequeues.keys()]);
    for (const agentId of ids) {
      const current = pendingStore.get(agentId);
      const failed = failedDequeues.get(agentId);
      if (index.has(agentId)) {
        // Live again: dequeue the exact generation currently queued.
        if (current) {
          failedDequeues.delete(agentId);
          scheduleResurrectionDequeue(agentId, current);
        } else {
          failedDequeues.delete(agentId);
        }
      } else if (failed !== undefined) {
        // Retry only the exact generation whose removal failed. If a newer
        // same-id residual replaced it, drop the stale marker without touching it.
        if (current && failed !== null && isSamePendingCleanupGeneration(failed, current)) {
          scheduleResurrectionDequeue(agentId, failed);
        } else {
          failedDequeues.delete(agentId);
        }
      }
    }
    // Await the whole serialized dequeue chain (including failures already
    // logged/retried here); a later event may enqueue new tasks afterwards.
    await dequeueChain;
  }

  /**
   * Await settlement of every resurrection dequeue scheduled so far, retrying
   * ids whose earlier removal rejected while the store still reports them.
   */
  async function flushResurrectionDequeues(): Promise<void> {
    await reconcileResurrected();
  }

  function isNativeSessionShared(
    provider: string,
    nativeSessionId: string,
    excludeAgentId: string,
  ): boolean {
    if (!nativeSessionId) return false;
    const family = resolveProviderFamily(provider);
    for (const entry of index.values()) {
      if (entry.agentId === excludeAgentId) continue;
      if (resolveProviderFamily(entry.provider) !== family) continue;
      if (
        entry.nativeSessionId !== null &&
        sameNativeSessionId(family, entry.nativeSessionId, nativeSessionId)
      ) {
        return true;
      }
    }
    return false;
  }

  async function handleDeletion(agentId: string): Promise<void> {
    if (suppressed.has(agentId)) {
      // This plugin's own cleanup RPC deleted the record after cleaning the
      // native session; consume the marker and never enqueue a residual.
      suppressed.delete(agentId);
      index.delete(agentId);
      return;
    }
    const entry = index.get(agentId);
    index.delete(agentId);
    if (!entry || !entry.nativeSessionId) return;
    const adapter = getAdapter(entry.provider);
    if (!adapter?.capabilities.hardDelete) return;
    // Shared-native protection layer 1: another live session still owns this
    // native session — never enqueue it for deletion.
    if (isNativeSessionShared(entry.provider, entry.nativeSessionId, agentId)) return;
    await pendingStore.add({
      agentId: entry.agentId,
      provider: entry.provider,
      nativeSessionId: entry.nativeSessionId,
      cwd: entry.cwd,
      detectedAt: now().toISOString(),
      lastError: null,
    });
  }

  return {
    applySnapshot,
    applyUpdate,
    noteCreated,
    noteOpened,
    suppressAgentDeletion,
    unsuppressAgentDeletion,
    reconcileResurrected,
    flushResurrectionDequeues,
    handleDeletion,
    isNativeSessionShared,
    get: (agentId) => {
      const entry = index.get(agentId);
      return entry ? { ...entry } : undefined;
    },
    entries: () => [...index.values()].map((entry) => ({ ...entry })),
    getMutationSeq: () => mutationSeq,
    isObservationHealthy: () => observationHealthy,
    setObservationHealthy: (healthy) => {
      observationHealthy = healthy;
    },
  };
}
