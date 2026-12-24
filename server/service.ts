/**
 * Archived-session RPC services (task G module 5).
 *
 * Every LOCAL read goes through `gateway.listLocalAgents()` (G1-05: the
 * opted-in managed connection, full pagination) — no direct disk reads.
 * Deletion goes through
 * `gateway.deleteAgent`, which resolves only after the daemon's `agent_deleted`
 * ack, so the former 3s/100ms disk-polling existence check is gone. Provider
 * and native session ids are pre-extracted BEFORE deletion and carried in each
 * result for the audit log.
 *
 * v0.6.0: the unarchive (restore) flow was removed by decision (批注 5). The
 * plugin only deletes and archives; Paseo core owns unarchiving.
 *
 * Fix-ASC-Speedup §5: the serial per-item loop is replaced by a provider-aware
 * scheduler that keeps the SAME safety contract (per-item read-only
 * `ref.refresh()` + gated live-list sharing check, immediate per-item audit,
 * input-order results, synchronous budget/cancellation) while collapsing the
 * expensive work:
 *  - Antigravity archived sessions are pre-filtered (refresh + sharing) and
 *    deleted through ONE batched `agy conversations clean --yes <id...>` per
 *    <=25 slice (`antigravityAdapter.deleteNativeBatch`, with read-only pre/post
 *    verification; any target it cannot confirm-gone stays UNSETTLED and returns
 *    to the caller's live re-check — M2, dispatch 137-A, no internal physical
 *    delete); only native-confirmed records then delete their Paseo record with
 *    bounded concurrency.
 *  - File-based providers (dsh with a batch `dshSessions` index, claude with a
 *    batch `claudeProjects` index) and records without persistence run with
 *    bounded concurrency `CLEANUP_CONCURRENCY = 4`.
 *  - External-CLI providers (codex / opencode / unknown) stay single-lane
 *    serial to avoid provider database write-lock contention.
 *  - The sharing-check full list is read through ONE observation-sequence-gated
 *    `createLiveListReader` shared across the task (119 per-item full fetches
 *    collapse to 1–2 when the observation stream is healthy and unchanged);
 *    without a `liveListGuard` every read real-fetches (100% backward compatible).
 */

import type { PaseoApi } from "@getpaseo/client";

import type { CleanupResult, OperationProgress } from "../shared/contracts";
import { antigravityAdapter, ANTIGRAVITY_CLI_BATCH_SIZE } from "./adapters/antigravity";
import { createClaudeProjectsIndex } from "./adapters/claude";
import { createDshSessionsIndex } from "./adapters/dsh";
import {
  deleteProviderSession,
  extractNativeSessionId,
  resolveProviderFamily,
} from "./adapters/registry";
import type { AdapterDependencies, DshSessionsIndex, NativeTarget } from "./adapters/types";
import { sanitizeDisplayError, sanitizeDisplayText } from "../shared/sanitize";
import {
  cleanupArchivedAgent,
  isSharedNativeSession,
  recheckLiveBeforeDelete,
  type ArchivedAgentRecord,
} from "./cleanup";
import { createLiveListReader, type LiveListGuard } from "./live-list";
import { createCancellationGate } from "./cancellation-gate";
import type { PaseoGateway } from "./paseo/gateway";
import type { ProviderLaunchResolver } from "./provider-launch";

/**
 * G1-05: the `paseo` parameter is retained for contract compatibility; the
 * archived list is an integrity-critical local read and rides the opted-in
 * managed connection so archived projectless sessions are observable.
 */
export async function listArchivedSessions(_paseo: PaseoApi, gateway: PaseoGateway) {
  const records = await gateway.listLocalAgents();
  return records
    .filter((record) => record.archivedAt)
    .sort((left, right) => String(right.archivedAt).localeCompare(String(left.archivedAt)))
    .map((record) => ({
      agentId: record.id,
      provider: record.provider,
      title: record.title ?? null,
      cwd: record.cwd,
      archivedAt: record.archivedAt!,
    }));
}

/**
 * A2-4.2: total wall-clock budget of ONE cleanup batch. The scheduler stops
 * starting new items once the budget is exhausted so a single RPC can never
 * become an unbounded mega-call (200 items x 30s provider CLI worst case).
 *
 * Fix-ASC-Timeout: the Paseo host (plugins/runtime.js REQUEST_TIMEOUT_MS =
 * 30_000) hard-caps every plugin RPC at 30 seconds and never cancels the plugin
 * side. The former 90_000 budget always outlived that cap; 20s leaves a 10s
 * margin for the opening list read, validation and transport so a direct
 * legacy caller never hits the host timeout. The clock starts at the FUNCTION
 * ENTRY (before gateway.listAgents). Background operations (OperationManager)
 * pass Number.POSITIVE_INFINITY and rely on cooperative cancellation instead.
 */
export const DEFAULT_CLEANUP_BUDGET_MS = 20_000;

/**
 * Fix-ASC-Speedup §5: bounded concurrency for the independent file-based /
 * no-persistence deletes and for the post-batch Antigravity Paseo deletes.
 * External-CLI providers (codex/opencode) stay serial regardless.
 */
export const CLEANUP_CONCURRENCY = 4;

export interface CleanupBatchOutcome {
  /** Completed part of the batch (including instant not_found/not_archived). */
  results: CleanupResult[];
  /** True when the time budget stopped the loop before the last item. */
  truncated: boolean;
  /** Never-started ids, in input order; empty when the batch completed. */
  remainingIds: string[];
}

export interface CleanupSessionsDependencies {
  paseo: PaseoApi;
  gateway: PaseoGateway;
  /** A2-4.2: injectable batch time budget; defaults to 20s. */
  budgetMs?: number;
  /** A2-4.2: injectable millisecond clock for deterministic budget tests. */
  now?: () => number;
  /** Injectable for tests; defaults to the adapter registry facade. */
  deleteProviderSession?: (
    record: ArchivedAgentRecord,
  ) => Promise<"deleted" | "missing" | "unsupported">;
  /**
   * Registered right before `gateway.deleteAgent` so the observer never
   * enqueues a residual for this plugin's own confirmed cleanup.
   */
  suppressAgentDeletion?: (agentId: string) => void;
  /**
   * Rolled back when `gateway.deleteAgent` fails: the record still exists, so
   * a later genuine external deletion must not be swallowed by a leaked marker.
   */
  unsuppressAgentDeletion?: (agentId: string) => void;
  /** Task K: Paseo-config executable resolution for provider CLI deletes. */
  launchResolver?: ProviderLaunchResolver;
  /**
   * G2-C: environment forwarded to provider deletion so the dsh adapter
   * resolves DSH_HOME like dsh-orchestrator. Injectable for tests; defaults
   * to process.env.
   */
  env?: NodeJS.ProcessEnv;
  /** Fix-ASC-Timeout: cooperative cancellation for background operations. */
  signal?: AbortSignal;
  /** Fix-ASC-Timeout: live progress updates for background operations. */
  onProgress?: (update: Partial<OperationProgress>) => void;
  /**
   * Fix-ASC-Timeout: called the moment EACH item settles (including instant
   * not_found/not_archived and fail-closed re-check refusals) so the caller
   * can append its audit-log.jsonl entry immediately — never batched at the
   * end, so a mid-run cancel/crash keeps every already-executed record.
   */
  onResult?: (result: CleanupResult) => Promise<void> | void;
  /**
   * Fix-ASC-Speedup §3: observation-sequence guard enabling the shared gated
   * live-list reader. Without it (every legacy fixture) the sharing-check full
   * list is real-fetched per item — 100% backward compatible.
   */
  liveListGuard?: LiveListGuard;
  /**
   * Fix-ASC-Speedup §4: shared per-batch DSH directory listing cache. Created
   * once per batch when not injected so deleting many DSH sessions never
   * re-`readdir`s the whole sessions/projcache tree per item.
   */
  dshSessions?: DshSessionsIndex;
}

export async function cleanupArchivedSessions(
  agentIds: string[],
  dependencies: CleanupSessionsDependencies,
): Promise<CleanupBatchOutcome> {
  const { paseo, gateway } = dependencies;
  const budgetMs = dependencies.budgetMs ?? DEFAULT_CLEANUP_BUDGET_MS;
  const now = dependencies.now ?? (() => Date.now());
  // Fix-ASC-Timeout: the budget clock starts at the function entry so the
  // opening full-list read counts against the same synchronous budget.
  const startedAt = now();
  dependencies.onProgress?.({ phase: "scanning", detail: "正在读取会话列表…" });
  // One directory walk per batch for adapters that scan opaque directories.
  const claudeProjects = createClaudeProjectsIndex();
  const dshSessions = dependencies.dshSessions ?? createDshSessionsIndex();
  const adapterDeps: AdapterDependencies = {
    env: dependencies.env ?? process.env,
    launchResolver: dependencies.launchResolver,
    claudeProjects,
    dshSessions,
  };
  const deleteProvider =
    dependencies.deleteProviderSession ??
    ((record: ArchivedAgentRecord) => deleteProviderSession(record, adapterDeps));
  // Fix-ASC-Polish §1: the batched CLI path is ONLY used when the caller did not
  // inject a custom deleteProviderSession (tests/callers must always win) AND
  // the real adapter exposes deleteNativeBatch. Otherwise Antigravity flows
  // through the same per-item cleanupArchivedAgent path as every other provider.
  const canBatchAntigravity =
    !dependencies.deleteProviderSession && Boolean(antigravityAdapter.deleteNativeBatch);
  // Fix-ASC-Speedup §3: ONE gated live-list reader shared across the task. The
  // batch-head snapshot below stays a DIRECT real fetch (legacy CL-F1 fixtures
  // count listAgents call order); only the per-item sharing check uses reader.
  // G1-05: both ride the opted-in managed connection (projectless visible).
  const reader = createLiveListReader(gateway, dependencies.liveListGuard, now);
  const records = await gateway.listLocalAgents();
  const total = agentIds.length;
  let processed = 0;
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  dependencies.onProgress?.({
    phase: "running",
    total,
    processed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    detail: null,
  });

  // Results are placed into input-indexed slots so concurrent settles never
  // reorder the final answer; `settle` also fires the immediate per-item audit
  // (onResult) and advances the live progress counters.
  const slots: Array<CleanupResult | null> = agentIds.map(() => null);
  const settle = async (index: number, result: CleanupResult): Promise<void> => {
    // Dispatch 93 (R4-A-01): exit-boundary structural guard — ANY non-null error leaving the
    // cleanup service is redacted + strictly capped here, regardless of which construction
    // site produced it, so a future raw-error site can never leak into results/audit again.
    const safe: CleanupResult =
      result.error == null ? result : { ...result, error: sanitizeDisplayText(result.error) };
    slots[index] = safe;
    await dependencies.onResult?.(safe);
    processed += 1;
    if (safe.status === "deleted") succeeded += 1;
    else if (safe.status === "not_found") skipped += 1;
    else failed += 1;
    dependencies.onProgress?.({
      processed,
      succeeded,
      skipped,
      failed,
      detail: `已处理 ${processed} / ${total} 项`,
    });
  };

  // Suppression-aware Paseo delete; on success the shared reader cache drops
  // the id in place so this plugin's own deletes never invalidate its cache.
  const deletePaseo = async (id: string): Promise<void> => {
    dependencies.suppressAgentDeletion?.(id);
    try {
      await gateway.deleteAgent(id);
      reader.forget(id);
    } catch (error) {
      dependencies.unsuppressAgentDeletion?.(id);
      throw error;
    }
  };
  const itemDeps = { deleteProviderSession: deleteProvider, deletePaseoAgent: deletePaseo };

  // 220-A / ASC-Z2-02-R1: ONE unified cancellation gate for every read-only live re-check that
  // precedes a NEW irreversible delete or task dispatch. `recheck()` refuses to start while
  // already cancelled, awaits the SAME recheckLiveBeforeDelete with the SAME live-list reader, and
  // re-checks cancellation AFTER the await before returning ok/refused. Callers therefore cannot
  // accidentally continue into deleteNative/deleteNativeBatch/spawn after a cancel landed during
  // the await. Targets whose physical deletion already started still run to completion (the
  // gate is checked only before starting a new one; settled batch targets bypass the fallback
  // gate entirely).
  type CancellationGateOutcome =
    | { status: "cancelled" }
    | { status: "refused"; result: CleanupResult }
    | { status: "ok"; record: ArchivedAgentRecord; allRecords: ArchivedAgentRecord[] };
  // 224-B / ASC-01: the shared gate implementation lives in cancellation-gate.ts; this
  // service composes it with its read-only live re-check. Reconciler.ts uses the same gate.
  const signalGate = createCancellationGate(dependencies.signal);
  const cancellationGate = {
    isCancelled: signalGate.isCancelled,
    recheck: async (record: ArchivedAgentRecord): Promise<CancellationGateOutcome> => {
      const checked = await signalGate.recheck(() =>
        recheckLiveBeforeDelete({ paseo, gateway, record, liveList: reader }),
      );
      if (checked.status === "cancelled") return { status: "cancelled" };
      const fresh = checked.value;
      if (!fresh.ok) return { status: "refused", result: fresh.result };
      return { status: "ok", record: fresh.record, allRecords: fresh.allRecords };
    },
  };

  // Bounded-concurrency pool (CLEANUP_CONCURRENCY) for independent deletes.
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < CLEANUP_CONCURRENCY) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  const release = (): void => {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  };
  const pending: Array<Promise<void>> = [];
  const spawn = (task: () => Promise<void>): void => {
    pending.push(
      (async () => {
        await acquire();
        try {
          await task();
        } finally {
          release();
        }
      })(),
    );
  };

  const notFound = (agentId: string): CleanupResult => ({
    agentId,
    status: "not_found",
    providerDeleted: false,
    paseoDeleted: false,
    error: null,
    provider: null,
    nativeSessionId: null,
  });

  // Antigravity candidates confirmed archived + unshared by the per-item
  // re-check, collected in input order for the batched CLI delete below.
  // Dispatch 102-A F1-01: NO full-list snapshot is carried here — the batch
  // execution window can last seconds, and the per-item fallback below must
  // re-read the live list immediately before its delete, never trust a
  // shard-time capture.
  const agCandidates: Array<{ index: number; record: ArchivedAgentRecord }> = [];
  let truncatedAt = -1;

  for (let index = 0; index < agentIds.length; index += 1) {
    // Fix-ASC-Timeout: cooperative cancellation — stop before the next item;
    // already-dispatched items finish (including their audit write) first.
    if (cancellationGate.isCancelled()) {
      truncatedAt = index;
      break;
    }
    // A2-4.2: budget gate BEFORE starting each next item. The first item is
    // always attempted (never swallowed), even with a zero budget.
    if (index > 0 && now() - startedAt >= budgetMs) {
      truncatedAt = index;
      break;
    }
    const agentId = agentIds[index]!;
    const record = records.find((candidate) => candidate.id === agentId);
    if (!record) {
      await settle(index, notFound(agentId));
      continue;
    }
    if (!record.archivedAt) {
      await settle(index, {
        agentId,
        status: "not_archived",
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
        provider: record.provider,
        nativeSessionId: extractNativeSessionId(record),
      });
      continue;
    }

    // CL-F1: the batch-head snapshot above only gates cheap early exits. The
    // irreversible delete itself is guarded by a per-item READ-ONLY live
    // re-check (ref.refresh() + gated real-time full list), so a mid-batch
    // unarchive or a newly appeared sharer fails closed instead of deleting
    // a live session's native data.
    const checked = await cancellationGate.recheck(record);
    if (checked.status === "cancelled") {
      truncatedAt = index;
      break;
    }
    if (checked.status === "refused") {
      await settle(index, checked.result);
      continue;
    }
    const live = checked.record;
    const allRecords = checked.allRecords;
    const family = resolveProviderFamily(live.provider);

    // No persistence: nothing native to delete; concurrent Paseo-only delete.
    if (!live.persistence) {
      spawn(async () => {
        // Dispatch 51-A G1-07: re-verify archived state + sharing IMMEDIATELY before the delete
        // (the dispatch-time recheck above can be stale by the time this queued task runs).
        const fresh = await cancellationGate.recheck(live);
        if (fresh.status === "cancelled") return;
        if (fresh.status === "refused") {
          await settle(index, fresh.result);
          return;
        }
        await settle(index, await cleanupArchivedAgent({ record: fresh.record, allRecords: fresh.allRecords, dependencies: itemDeps }));
      });
      continue;
    }

    if (family === "antigravity") {
      // Pre-filter with the SAME sharing guard before any batch CLI call.
      if (isSharedNativeSession(live, allRecords)) {
        await settle(index, {
          agentId,
          status: "provider_shared",
          providerDeleted: false,
          paseoDeleted: false,
          error: "Provider session is shared by another Paseo record",
          provider: live.provider,
          nativeSessionId: extractNativeSessionId(live),
        });
        continue;
      }
      if (canBatchAntigravity) {
        agCandidates.push({ index, record: live });
      } else {
        // Injected deleteProviderSession (or no batch interface): the per-item
        // safe path wins, exactly like the other external-CLI providers.
        await settle(index, await cleanupArchivedAgent({ record: live, allRecords, dependencies: itemDeps }));
      }
      continue;
    }

    if (family === "dsh" || family === "claude") {
      // File-based providers: bounded-concurrency verify+delete. Dispatch 51-A G1-07: the live
      // re-check is repeated INSIDE the task immediately before the irreversible delete, so a
      // mid-batch unarchive or a newly appeared sharer fails closed even while the task queued.
      spawn(async () => {
        const fresh = await cancellationGate.recheck(live);
        if (fresh.status === "cancelled") return;
        if (fresh.status === "refused") {
          await settle(index, fresh.result);
          return;
        }
        await settle(index, await cleanupArchivedAgent({ record: fresh.record, allRecords: fresh.allRecords, dependencies: itemDeps }));
      });
      continue;
    }

    // External CLI (codex / opencode / unknown): single-lane serial to avoid
    // provider database write-lock contention; preserves the legacy order and
    // budget semantics exactly.
    await settle(index, await cleanupArchivedAgent({ record: live, allRecords, dependencies: itemDeps }));
  }

  // Antigravity batched CLI delete for the confirmed candidates (already
  // dispatched within budget/signal). Each <=25 slice issues ONE batch call;
  // the adapter pre/post-verifies on disk and leaves any unconfirmed target
  // UNSETTLED (M2, dispatch 137-A — it never physically deletes in an internal
  // fallback). Targets the batch cannot settle fall back to the per-item safe
  // path here, with a FRESH live re-check immediately before the fallback delete
  // (dispatch 102-A F1-01, symmetric with the reconciler's deleteAndAudit).
  for (let start = 0; start < agCandidates.length; start += ANTIGRAVITY_CLI_BATCH_SIZE) {
    // Fix-ASC-Polish §1: cancellation / synchronous budget also gate the batch
    // execution phase; skipped candidates keep their null slot and are reported
    // in remainingIds below (first item never starved).
    if (cancellationGate.isCancelled()) break;
    if ((processed > 0 || start > 0) && now() - startedAt >= budgetMs) break;
    const slice = agCandidates.slice(start, start + ANTIGRAVITY_CLI_BATCH_SIZE);
    // Dispatch 51-A G1-07: re-verify every candidate IMMEDIATELY before the batch CLI call. A
    // candidate that was unarchived or became shared since dispatch is refused and excluded, so the
    // batch never deletes a live session's native data. The gated reader keeps this cheap.
    const verified: Array<{ index: number; record: ArchivedAgentRecord }> = [];
    for (const candidate of slice) {
      if (cancellationGate.isCancelled()) break;
      if ((processed > 0 || start > 0) && now() - startedAt >= budgetMs) break;
      // 218-A / ASC-Z2-02 + 220-A / ASC-Z2-02-R1: the unified gate re-checks cancellation after
      // the re-check await; a post-cancel candidate is never counted as verified.
      const fresh = await cancellationGate.recheck(candidate.record);
      if (fresh.status === "cancelled") break;
      if (fresh.status === "refused") {
        await settle(candidate.index, fresh.result);
        continue;
      }
      if (isSharedNativeSession(fresh.record, fresh.allRecords)) {
        await settle(candidate.index, {
          agentId: candidate.record.id,
          status: "provider_shared",
          providerDeleted: false,
          paseoDeleted: false,
          error: "Provider session is shared by another Paseo record",
          provider: fresh.record.provider,
          nativeSessionId: extractNativeSessionId(fresh.record),
        });
        continue;
      }
      verified.push({ index: candidate.index, record: fresh.record });
    }
    if (cancellationGate.isCancelled()) break;
    if (verified.length === 0) continue;
    const targets: NativeTarget[] = verified.map((candidate) => ({
      record: candidate.record,
      nativeSessionId: extractNativeSessionId(candidate.record),
    }));
    let batchMap: Map<string, "deleted" | "missing" | "unsupported">;
    try {
      // Explicit pre-delete cancellation gate right before the irreversible batch call.
      if (cancellationGate.isCancelled()) break;
      batchMap = antigravityAdapter.deleteNativeBatch
        ? await antigravityAdapter.deleteNativeBatch(targets, adapterDeps)
        : new Map();
    } catch {
      batchMap = new Map();
    }
    let batchSettled = 0;
    for (const candidate of verified) {
      const nativeId = extractNativeSessionId(candidate.record);
      const outcome = nativeId !== null ? batchMap.get(nativeId) : undefined;
      if (outcome !== undefined) {
        // G1-ASC-01: targets already settled by deleteNativeBatch (physically
        // deleted, confirmed missing, or unsupported) MUST finish Paseo record
        // deletion, settle and audit regardless of abort or budget exhaustion.
        batchSettled += 1;
        if (outcome === "deleted" || outcome === "missing") {
          // Native delete confirmed: bounded-concurrency Paseo delete + audit.
          spawn(async () => {
            try {
              await deletePaseo(candidate.record.id);
              await settle(candidate.index, {
                agentId: candidate.record.id,
                status: "deleted",
                providerDeleted: true,
                paseoDeleted: true,
                error: null,
                provider: candidate.record.provider,
                nativeSessionId: nativeId,
              });
            } catch (error) {
              await settle(candidate.index, {
                agentId: candidate.record.id,
                status: "paseo_failed",
                providerDeleted: true,
                paseoDeleted: false,
                // Dispatch 93 (R4-A-01): the batch paseo_failed exit converges on the shared
                // display funnel (same contract as the per-item path in cleanup.ts).
                error: sanitizeDisplayError(error, "Failed to delete Paseo session data"),
                provider: candidate.record.provider,
                nativeSessionId: nativeId,
              });
            }
          });
        } else {
          await settle(candidate.index, {
            agentId: candidate.record.id,
            status: "provider_unsupported",
            providerDeleted: false,
            paseoDeleted: false,
            error: `Provider '${candidate.record.provider}' session deletion is not supported`,
            provider: candidate.record.provider,
            nativeSessionId: nativeId,
          });
        }
        continue;
      }
      // G1-ASC-01: only unsettled targets that would start a new per-item
      // fallback delete are gated by abort / budget. Use `continue` (not
      // `break`) so later already-settled targets in this slice still finish.
      if (cancellationGate.isCancelled()) continue;
      if ((processed > 0 || start > 0 || batchSettled > 0) && now() - startedAt >= budgetMs) continue;
      // Batch could not settle this target: per-item safe fallback.
      // Dispatch 102-A F1-01: the shard-time re-check above is stale by now —
      // the batch CLI ran for seconds, and a sharer claiming this native
      // session or an unarchive
      // landing in that window must still fail closed. Re-run the SAME live
      // re-check (per-target refresh + gated reader) immediately before the
      // fallback delete, symmetric with the reconciler's deleteAndAudit
      // (G1-01 ③); a failed re-read refuses and keeps the native data.
      const fresh = await cancellationGate.recheck(candidate.record);
      if (fresh.status === "cancelled") continue;
      if (fresh.status === "refused") {
        await settle(candidate.index, fresh.result);
        continue;
      }
      await settle(
        candidate.index,
        await cleanupArchivedAgent({ record: fresh.record, allRecords: fresh.allRecords, dependencies: itemDeps }),
      );
    }
  }

  // Let every dispatched concurrent delete finish (and audit) before answering.
  await Promise.all(pending);

  // Fix-ASC-Polish §1: results stay in input order; EVERY never-filled slot
  // (cancelled / over-budget skipped items, including agCandidates the batch
  // phase never reached) is reported in remainingIds by original input index.
  const results: CleanupResult[] = [];
  const remainingIds: string[] = [];
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (slot) results.push(slot);
    else remainingIds.push(agentIds[index]!);
  }
  dependencies.onProgress?.({ phase: "finalizing" });
  const truncated = truncatedAt >= 0 || remainingIds.length > 0;
  return { results, truncated, remainingIds };
}
