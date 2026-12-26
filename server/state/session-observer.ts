/**
 * Session observer for the v2 residual ledger (dispatch 232-B / 229-5).
 *
 * Maintains a pure in-memory `SessionIndex` of live Paseo agents, fed by the
 * gateway observation (snapshots + agent_update) and the read-only
 * `agent.create.after` / `agent.open.before` hooks.
 *
 * IRON RULE: snapshots, updates and hooks never trigger disk I/O on the normal
 * path. The single bounded exception is resurrection revocation: a live agent
 * invalidates a residual's "Paseo record is gone" premise, so the ledger's
 * `revokeForAgent(agentId, "resurrected")` command is issued — and only when
 * the committed ledger snapshot actually holds a pending/needs_attention
 * record for that agent id. A `purging` record is never revoked (E2/E8/E9).
 *
 * All enqueue / revocation decisions are ledger CAS commands on the v2
 * ledger. The former dequeue chain, per-generation failure/queue maps, opaque
 * in-memory generation tokens and `suppressed` set are gone:
 *   - resurrection revocation is keyed only by agentId, coalesced while a
 *     command is in flight, and a failed write is remembered for an explicit
 *     retry (`reconcileResurrected` / `flushResurrectionDequeues` / next event);
 *     the committed ledger stays unchanged and the live guard keeps refusing;
 *   - this plugin's own `gateway.deleteAgent` echo is absorbed by a one-shot
 *     `markOwnDeletion` receipt that is cleared again when the delete fails.
 *
 * `isStillAllowed` exposes the observer's SYNCHRONOUS memory state to the
 * commitGate, which re-checks it after the prewrite await (r3-6): a target
 * that was restored/unarchived or came back to life while the `purging` intent
 * was being persisted never reaches `run()`.
 */

import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";

import { extractNativeSessionId, getAdapter as registryGetAdapter, resolveProviderFamily, sameNativeSessionId } from "../adapters/registry";
import type { ResidualLedger } from "../cleanup/ledger";
import type { PaseoAgentRecord } from "../paseo/gateway";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import { createGenerationWarningThrottle } from "./warning-throttle";

export interface ObservedAgentEntry {
  agentId: string;
  provider: string;
  nativeSessionId: string | null;
  cwd: string;
  archivedAt: string | null;
}

/**
 * Minimal structural view of an adapter needed by layer-1 protection. The
 * registry returns the concrete provider adapters (which carry either the new
 * lifecycle `hardDelete` flag or the legacy `capabilities.hardDelete`).
 */
interface ObserverAdapter {
  hardDelete?: boolean;
  capabilities?: { hardDelete?: boolean };
}

function supportsHardDelete(adapter: ObserverAdapter | null | undefined): boolean {
  if (!adapter) return false;
  if (adapter.capabilities && typeof adapter.capabilities.hardDelete === "boolean") {
    return adapter.capabilities.hardDelete;
  }
  // New lifecycle adapters: hardDelete === false explicitly disables; true or
  // omitted is handled by the engine's own adapter check.
  return adapter.hardDelete !== false;
}

export interface SessionObserverDependencies {
  /** Committed v2 residual ledger (CAS commands only; never raw item writes). */
  ledger: ResidualLedger;
  getAdapter?: (provider: string) => ObserverAdapter | null;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
}

/** Cleanup target shapes the observer's memory can judge synchronously. */
export type ObserverCleanupTarget =
  | {
      origin: "residual";
      record: { agentId: string; provider?: string; nativeSessionId?: string };
    }
  | {
      origin: "archived";
      record: { id: string; provider?: string; nativeSessionId?: string };
    };

export interface SessionObserver {
  /** Full live snapshot; upserts records and prunes absent index entries (memory only). */
  applySnapshot(records: readonly PaseoAgentRecord[]): void;
  /** One agent_update upsert. Memory only (+ bounded resurrection revocation). */
  applyUpdate(record: PaseoAgentRecord): void;
  /** Read-only agent.create.after hook. */
  noteCreated(agent: PluginHookAgent): void;
  /** Read-only agent.open.before hook. */
  noteOpened(request: PluginSessionOpenRequest): void;
  /**
   * One-shot receipt for this plugin's own confirmed `gateway.deleteAgent`:
   * the matching observation echo is absorbed and never enqueued as a residual.
   */
  markOwnDeletion(agentId: string): void;
  /** Roll the receipt back when the plugin's own deleteAgent call failed. */
  clearOwnDeletion(agentId: string): void;
  /**
   * Startup reconciliation after ledger.load(): every indexed live agent that
   * still has a revocable record gets `revokeForAgent`. Also retries ids whose
   * earlier revocation write failed while they are still live.
   */
  reconcileResurrected(): Promise<void>;
  /** Await settlement of every scheduled revocation, retrying failed live ids. */
  flushResurrectionDequeues(): Promise<void>;
  /** R137 / ASC-3: true while at least one deferred revocation still needs a retry. */
  hasDeferredRevocations(): boolean;
  /** Handle agent_deleted / agent_update remove; may enqueue one residual. */
  handleDeletion(agentId: string): Promise<void>;
  /** Layer-1 shared-native check against the live in-memory index. */
  isNativeSessionShared(provider: string, nativeSessionId: string, excludeAgentId: string): boolean;
  /**
   * Synchronous memory-state check for commitGate (r3-6):
   *  - residual target: allowed only while its owner agentId is absent (not
   *    resurrected/rerun) AND no OTHER live record in observer memory shares
   *    the same native session (family-scoped canonical id comparison);
   *  - archived target: allowed only while the index still knows it as
   *    archived (not unarchived/restored/removed) AND no other live record
   *    shares its native session. The caller may supply provider/nativeSessionId
   *    on the target record; when supplied this synchronous check includes them.
   */
  isStillAllowed(target: ObserverCleanupTarget): boolean;
  get(agentId: string): ObservedAgentEntry | undefined;
  entries(): readonly ObservedAgentEntry[];
  /** Monotonic mutation sequence for the live-list reuse gate (never bumped by handleDeletion). */
  getMutationSeq(): number;
  /** True only while the gateway observation stream is healthy. */
  isObservationHealthy(): boolean;
  setObservationHealthy(healthy: boolean): void;
}

export function createSessionObserver(dependencies: SessionObserverDependencies): SessionObserver {
  const ledger = dependencies.ledger;
  const getAdapter =
    dependencies.getAdapter ??
    ((provider: string): ObserverAdapter | null =>
      registryGetAdapter(provider) as unknown as ObserverAdapter | null);
  const now = dependencies.now ?? (() => new Date());
  const log = dependencies.logger ?? console;

  const index = new Map<string, ObservedAgentEntry>();
  /** One-shot receipts for this plugin's own deletes (consumed by the echo). */
  const ownDeletions = new Set<string>();
  let mutationSeq = 0;
  let observationHealthy = false;

  // New (v2) revocation bookkeeping: plain agent ids only, no generation
  // tokens and no per-generation task arrays.
  let revokeChain: Promise<void> = Promise.resolve();
  const revoking = new Map<string, Promise<void>>();
  const failedRevocations = new Set<string>();
  /** Revocations that found nothing revocable yet (e.g. the row was Q at that moment). */
  const deferredRevocations = new Set<string>();
  const revokeWarningThrottle = createGenerationWarningThrottle();

  function scheduleResurrectionRevoke(agentId: string): void {
    if (revoking.has(agentId)) return;
    const task = revokeChain.then(async () => {
      try {
        const outcome = await ledger.transact({ type: "revokeForAgent", agentId, reason: "resurrected" });
        if (outcome.applied) {
          failedRevocations.delete(agentId);
          deferredRevocations.delete(agentId);
          revokeWarningThrottle.resolve(agentId, agentId);
        } else if (index.has(agentId) && !ledger.hasRevocable(agentId)) {
          // The record was purging at this instant (Q is never revocable). If
          // the gate later withdraws it back to pending, the next flush/event
          // revokes it; the synchronous guard keeps refusing meanwhile.
          deferredRevocations.add(agentId);
        }
      } catch (error) {
        failedRevocations.add(agentId);
        const clock = now().getTime();
        const decision = revokeWarningThrottle.record(
          agentId,
          agentId,
          Number.isFinite(clock) ? clock : Date.now(),
        );
        if (decision.emit) {
          const throttleNote =
            decision.total > 1
              ? ` [throttled: ${decision.suppressedSinceLast} suppressed, total ${decision.total}]`
              : "";
          log.warn(
            "[session-observer] resurrection revoke failed",
            agentId,
            sanitizeErrorForLog(error),
            ...(throttleNote ? [throttleNote] : []),
          );
        }
      } finally {
        revoking.delete(agentId);
      }
    });
    // The chain itself never rejects; individual task failures are contained.
    revokeChain = task.then(
      () => undefined,
      () => undefined,
    );
    revoking.set(agentId, task);
    void task;
  }

  /**
   * A live agent invalidates any revocable residual for the same agent id.
   * Before the ledger is loaded we cannot know what is queued: the startup
   * `reconcileResurrected()` pass after `ledger.load()` covers every index
   * entry, so no disk I/O is issued from an update/hook before that.
   */
  function maybeRevokeResurrected(agentId: string): void {
    if (!ledger.loaded) return;
    const needed = ledger.hasRevocable(agentId);
    if (!needed) {
      failedRevocations.delete(agentId);
      revokeWarningThrottle.resolve(agentId, agentId);
      // R137 / ASC-3: a purging row cannot be revoked yet, but the id must stay
      // in the deferred set until the gate withdraws it back to pending. Any
      // other non-revocable state (already removed) is dropped.
      if (ledger.hasPurgingForAgent(agentId)) deferredRevocations.add(agentId);
      else deferredRevocations.delete(agentId);
      return;
    }
    failedRevocations.delete(agentId);
    deferredRevocations.delete(agentId);
    scheduleResurrectionRevoke(agentId);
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
    maybeRevokeResurrected(record.id);
  }

  function applySnapshot(records: readonly PaseoAgentRecord[]): void {
    mutationSeq += 1;
    observationHealthy = true;
    const seenIds = new Set<string>();
    for (const record of records) {
      upsert(record);
      seenIds.add(record.id);
    }
    // Prune stale in-memory rows (memory only). Snapshot absence is never
    // deletion evidence: no handleDeletion, no ledger enqueue happens here.
    for (const agentId of [...index.keys()]) {
      if (!seenIds.has(agentId)) {
        index.delete(agentId);
        failedRevocations.delete(agentId);
        deferredRevocations.delete(agentId);
        revokeWarningThrottle.resolve(agentId, agentId);
      }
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
    maybeRevokeResurrected(agent.id);
  }

  function noteOpened(request: PluginSessionOpenRequest): void {
    mutationSeq += 1;
    const existing = index.get(request.agentId);
    index.set(request.agentId, {
      agentId: request.agentId,
      provider: request.provider,
      nativeSessionId: existing?.nativeSessionId ?? null,
      cwd: request.cwd,
      // Opening alone does not prove unarchive; never erase known state here.
      archivedAt: existing?.archivedAt ?? null,
    });
    maybeRevokeResurrected(request.agentId);
  }

  function markOwnDeletion(agentId: string): void {
    ownDeletions.add(agentId);
  }

  function clearOwnDeletion(agentId: string): void {
    ownDeletions.delete(agentId);
  }

  async function reconcileResurrected(): Promise<void> {
    for (const agentId of [...index.keys()]) {
      maybeRevokeResurrected(agentId);
    }
    for (const agentId of [...failedRevocations]) {
      if (!index.has(agentId)) {
        failedRevocations.delete(agentId);
        revokeWarningThrottle.resolve(agentId, agentId);
      } else {
        maybeRevokeResurrected(agentId);
      }
    }
    await revokeChain;
  }

  /**
   * Await every revocation scheduled so far. Unlike startup reconciliation it
   * does NOT re-issue commands for other failed ids: a persistent failure is
   * retried by the next live observation event or the explicit
   * `reconcileResurrected()` pass.
   */
  async function flushResurrectionDequeues(): Promise<void> {
    await revokeChain;
    for (const agentId of [...deferredRevocations]) {
      if (!index.has(agentId)) {
        deferredRevocations.delete(agentId);
        continue;
      }
      if (ledger.hasRevocable(agentId)) {
        // The gate withdrew the row back to pending (or the row was re-opened):
        // issue the revocation now. scheduleResurrectionRevoke clears the
        // deferred id once the CAS command is applied.
        failedRevocations.delete(agentId);
        scheduleResurrectionRevoke(agentId);
      } else if (!ledger.hasPurgingForAgent(agentId)) {
        // Neither revocable nor purging: the record is gone/U with no pending
        // work left for this live agent.
        deferredRevocations.delete(agentId);
        revokeWarningThrottle.resolve(agentId, agentId);
      }
      // Still purging: keep the deferred id for the next convergence pass.
    }
    await revokeChain;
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

  function isStillAllowed(target: ObserverCleanupTarget): boolean {
    const agentId = target.origin === "residual" ? target.record.agentId : target.record.id;
    const entry = index.get(agentId);
    if (target.origin === "residual") {
      // Residual premise: the Paseo record is gone. Any live record with this
      // agent id means the session was restored / resumed / rerun.
      if (entry !== undefined) return false;
      const { provider, nativeSessionId } = target.record;
      if (provider && nativeSessionId) {
        // R86 blocking-1: a DIFFERENT live agent may acquire the same native
        // session while the purging intent is being persisted. Owner absence
        // alone is not sufficient; sharing must be re-checked synchronously.
        return !isNativeSessionShared(provider, nativeSessionId, agentId);
      }
      return true;
    }
    // Archived cleanup: the record must still be known as archived. Unarchived
    // (archivedAt null) or vanished from the live observation refuses the run.
    if (entry === undefined || entry.archivedAt === null) return false;
    const { provider, nativeSessionId } = target.record;
    if (provider && nativeSessionId) {
      return !isNativeSessionShared(provider, nativeSessionId, agentId);
    }
    return true;
  }

  async function handleDeletion(agentId: string): Promise<void> {
    if (ownDeletions.has(agentId)) {
      // This plugin's own cleanup RPC deleted the Paseo record after the native
      // side was verified clean; consume the one-shot receipt and never enqueue.
      ownDeletions.delete(agentId);
      index.delete(agentId);
      return;
    }
    const entry = index.get(agentId);
    index.delete(agentId);
    failedRevocations.delete(agentId);
    deferredRevocations.delete(agentId);
    revokeWarningThrottle.resolve(agentId, agentId);
    if (!entry || !entry.nativeSessionId) return;
    const adapter = getAdapter(entry.provider);
    if (!supportsHardDelete(adapter)) return;
    // Layer 1: another live session still owns this native session.
    if (isNativeSessionShared(entry.provider, entry.nativeSessionId, agentId)) return;
    // Ledger command (allocates a new generation; supersedes P/U rows for the
    // same agent id, keeps purging rows). A write failure leaves the intent in
    // the ledger's in-memory pending-enqueue retry list.
    await ledger.transact({
      type: "enqueue",
      item: {
        agentId: entry.agentId,
        provider: entry.provider,
        nativeSessionId: entry.nativeSessionId,
        cwd: entry.cwd,
        detectedAt: now().toISOString(),
        lastError: null,
      },
    });
  }

  return {
    applySnapshot,
    applyUpdate,
    noteCreated,
    noteOpened,
    markOwnDeletion,
    clearOwnDeletion,
    reconcileResurrected,
    flushResurrectionDequeues,
    hasDeferredRevocations: () => deferredRevocations.size > 0,
    handleDeletion,
    isNativeSessionShared,
    isStillAllowed,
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
