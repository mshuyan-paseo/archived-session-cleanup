/**
 * Task K module B: reclaim cross-host children when a LOCAL parent is archived.
 *
 * Paseo core's archive cascade only reaches children on the same daemon. For
 * every registered ONLINE remote host this module lists the unarchived agents
 * whose labels point at the archived local parent
 * (`paseo.parent-server-id === self && paseo.parent-agent-id === parent`) and
 * archives each hit through the SAME fail-closed guard used by manual repair
 * (`archiveAgentSafely`: live ref.refresh + protected-status refusal +
 * real-time descendant protection), executed against the REMOTE host API.
 *
 * Boundaries (dispatch TASK-K):
 *  - the ONLY trigger is "local parent became archived" (observer transition);
 *    a child finishing a turn never triggers archiving;
 *  - grandchildren are not recursed here: once a child is archived, the plugin
 *    on the child's own host observes that transition and reclaims ITS
 *    cross-host children (layer-by-layer natural recursion; assumes every host
 *    runs this version). Same-host descendants are covered by Paseo core's
 *    cascade and by the guard's descendant protection. The merge optimization
 *    below NEVER skips a remote child based on the presence of a parent label;
 *  - unreachable/offline hosts are recorded and skipped — one pass per batch,
 *    no retry storms;
 *  - every outcome lands in the LOCAL audit-log.jsonl with the distinct
 *    `cross_host_reclaim` source. These are archive-only host/child reclaim
 *    events, not native deletion receipts: they deliberately omit the optional
 *    providerDeleted/paseoDeleted/partialDeletion booleans (undefined = not
 *    applicable, never read as false/partial);
 *  - the local serverId comes from the PUBLIC `hosts.list().self.serverId`
 *    contract (verified on daemon 0.20.2, evidence-K/probe-contracts.json).
 *
 * A2-4.3 (long-run overhead): consecutive triggers are merged through a short
 * fixed debounce window (default 200ms from the FIRST trigger, never reset by
 * later triggers so a continuous archive storm cannot starve the pass). One
 * merged pass serves every collected parentAgentId: ONE hosts.list (reused
 * through a short TTL cache, default 30s, failures never cached) and, per
 * enabled && online remote host, ONE hosts.client + ONE paginated scan
 * `gateway.listAgents`. The guard's own real-time descendant list per archived
 * child is the third protection layer and is deliberately NOT optimized away.
 * `flush()` drains the pending window deterministically; `dispose()` clears
 * every pending timer, settles waiters, and guarantees no NEW remote call is
 * started afterwards (in-flight RPCs finish, then the pass stops at the next
 * await boundary).
 *
 * P4 rework (R2 cross-review findings):
 *  - R2-1: failure isolation is at CHILD granularity — a guard exception
 *    synthesizes a skipped outcome for that child only (audited as skipped)
 *    and never aborts the host scan, sibling children, or other parents of
 *    the merged batch; host-level scan failures keep the shared-warning path;
 *  - R2-3: `disposed` is checked right after getLocalApi resolves and again
 *    before any new hosts.list, closing the in-flight-API dispose window;
 *  - R2-4: a directory containing disabled/non-online hosts is never cached,
 *    so a host recovering within the TTL is re-probed on the next trigger
 *    (all-online directories keep the normal 30s reuse).
 */

import type { HostDirectory, PaseoApi } from "@getpaseo/client";

import { extractNativeSessionId } from "../adapters/registry";
import { errorMessage } from "../adapters/util";
import { appendDeletionAuditEntry, type DeletionAuditEntry } from "../audit/audit-log";
import { PARENT_AGENT_LABEL, PARENT_SERVER_LABEL } from "../audit/cross-host-children";
import type { PaseoGateway } from "../paseo/gateway";
import type { ArchiveGuard, SafeArchiveOutcome } from "../safety/archive-guard";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import { assertSafeId } from "../safe-id";

/** A2-4.3: default TTL of the hosts.list directory cache. */
export const DEFAULT_HOST_CACHE_TTL_MS = 30_000;
/** A2-4.3: default fixed debounce window merging consecutive archive triggers. */
export const DEFAULT_RECLAIM_DEBOUNCE_MS = 200;

/** Injectable timer scheduler so tests drive a fake clock deterministically. */
export interface ReclaimTimerScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CrossHostReclaimDependencies {
  /** Local PaseoApi for hosts.list / hosts.client (gateway background API). */
  getLocalApi: () => Promise<PaseoApi>;
  gateway: PaseoGateway;
  guard: ArchiveGuard;
  /** Audit sink override for tests; defaults to the persistent audit log. */
  appendAudit?: (entry: DeletionAuditEntry) => Promise<void>;
  paseoHome?: string;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
  /** A2-4.3: hosts.list cache TTL; defaults to DEFAULT_HOST_CACHE_TTL_MS. */
  hostCacheTtlMs?: number;
  /** A2-4.3: debounce window; defaults to DEFAULT_RECLAIM_DEBOUNCE_MS. */
  debounceMs?: number;
  /** A2-4.3: timer scheduler override; defaults to the global timers. */
  scheduler?: ReclaimTimerScheduler;
}

export interface CrossHostReclaimChildResult {
  serverId: string;
  hostLabel: string | null;
  agentId: string;
  outcome: SafeArchiveOutcome;
}

export interface CrossHostReclaimResult {
  parentAgentId: string;
  selfServerId: string | null;
  hostsChecked: number;
  hostsSkipped: { serverId: string | null; label: string | null; reason: string }[];
  children: CrossHostReclaimChildResult[];
  warnings: string[];
}

/** Z2-211-05: host/directory-level outcomes recorded once per pass (never per parent). */
interface HostOutcomeReporter {
  warning(message: string, targetId: string): Promise<void>;
  skipped(skip: { serverId: string | null; label: string | null; reason: string }): Promise<void>;
}

export interface CrossHostReclaimer {
  /**
   * Collect the parent into the debounce window and resolve with its
   * per-parent view of the merged pass. The result shape is unchanged from
   * the pre-merge single-parent pass.
   */
  reclaimChildrenOfArchivedParent(parentAgentId: string): Promise<CrossHostReclaimResult>;
  /** Run the pending merged batch immediately (deterministic drain). */
  flush(): Promise<void>;
  /**
   * Cancel every pending timer and settle waiters; after dispose no NEW
   * remote call is started. Idempotent.
   */
  dispose(): void;
}

function emptyResult(parentAgentId: string): CrossHostReclaimResult {
  return {
    parentAgentId,
    selfServerId: null,
    hostsChecked: 0,
    hostsSkipped: [],
    children: [],
    warnings: [],
  };
}

export function createCrossHostReclaimer(
  dependencies: CrossHostReclaimDependencies,
): CrossHostReclaimer {
  const log = dependencies.logger ?? console;
  const now = dependencies.now ?? (() => new Date());
  const hostCacheTtlMs = dependencies.hostCacheTtlMs ?? DEFAULT_HOST_CACHE_TTL_MS;
  const debounceMs = dependencies.debounceMs ?? DEFAULT_RECLAIM_DEBOUNCE_MS;
  const scheduler: ReclaimTimerScheduler = dependencies.scheduler ?? {
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const appendAudit =
    dependencies.appendAudit ??
    ((entry: DeletionAuditEntry) =>
      appendDeletionAuditEntry(entry, { paseoHome: dependencies.paseoHome }));

  let disposed = false;
  let timer: unknown | null = null;
  /** parentId -> every waiter of the current debounce window (deduplicated). */
  const pending = new Map<string, Array<(result: CrossHostReclaimResult) => void>>();
  /** Serializes timer-triggered and flush-triggered passes; never overlaps. */
  let batchChain: Promise<void> = Promise.resolve();
  /** A2-4.3: only successful hosts.list results are ever cached. */
  let hostsCache: { directory: HostDirectory; expiresAt: number } | null = null;

  async function audit(
    entry: Omit<DeletionAuditEntry, "timestamp" | "source">,
  ): Promise<void> {
    try {
      await appendAudit({
        timestamp: now().toISOString(),
        source: "cross_host_reclaim",
        ...entry,
      });
    } catch (error) {
      log.warn("[cross-host-reclaim] audit log write failed", sanitizeErrorForLog(error));
    }
  }

  async function loadHostsDirectory(api: PaseoApi): Promise<HostDirectory | null> {
    const nowMs = now().getTime();
    if (hostsCache && nowMs < hostsCache.expiresAt) return hostsCache.directory;
    // P4-8 (R2-3): never start a NEW hosts.list after dispose.
    if (disposed) return null;
    const directory = await api.hosts.list();
    // A failed lookup never reaches this line, so failures are never cached.
    // P4-9 (R2-4): online status is volatile — a directory containing hosts
    // skipped for availability (disabled or not online) is never cached, so
    // the next trigger re-probes instead of reusing a stale offline snapshot
    // for up to the full TTL. All-online directories keep the normal TTL.
    const hasUnavailableHost = directory.hosts.some(
      (host) =>
        host.serverId &&
        host.serverId !== directory.self.serverId &&
        (!host.enabled || host.status !== "online"),
    );
    if (!disposed && !hasUnavailableHost) {
      hostsCache = { directory, expiresAt: nowMs + hostCacheTtlMs };
    }
    return directory;
  }

  /** One merged pass over every collected parent; resolves per-parent views. */
  async function runPass(
    parentIds: string[],
    results: Map<string, CrossHostReclaimResult>,
    report: HostOutcomeReporter,
  ): Promise<void> {
    let api: PaseoApi;
    let directory: HostDirectory;
    try {
      api = await dependencies.getLocalApi();
      // P4-8 (R2-3): dispose may have landed while getLocalApi was in flight;
      // never continue into a new hosts.list afterwards.
      if (disposed) return;
      const loaded = await loadHostsDirectory(api);
      if (!loaded) return;
      directory = loaded;
    } catch (error) {
      // Local API/directory unavailable: record and stop this pass. The
      // consistency audit's crossHostOrphanChildren category is the fallback.
      const message = `local hosts directory unavailable: ${errorMessage(error, "unknown error")}; reclaim skipped`;
      for (const result of results.values()) result.warnings.push(message);
      await report.warning(message, parentIds[0] ?? "local-hosts-directory");
      return;
    }
    if (disposed) return;
    const selfServerId = directory.self.serverId;
    for (const result of results.values()) result.selfServerId = selfServerId;

    for (const host of directory.hosts) {
      if (disposed) break;
      if (!host.serverId || host.serverId === selfServerId) continue;
      if (!host.enabled || host.status !== "online") {
        const skip = {
          serverId: host.serverId,
          label: host.label ?? null,
          reason: !host.enabled ? "host disabled" : `host status "${host.status}"`,
        };
        for (const result of results.values()) result.hostsSkipped.push({ ...skip });
        await report.skipped(skip);
        continue;
      }
      let remoteApi: PaseoApi | null = null;
      try {
        remoteApi = await api.hosts.client(host.serverId);
      } catch (error) {
        const message = `host ${host.label ?? host.serverId} unreachable: ${errorMessage(error, "unknown error")}`;
        for (const result of results.values()) {
          result.hostsChecked += 1;
          result.warnings.push(message);
          result.hostsSkipped.push({
            serverId: host.serverId,
            label: host.label ?? null,
            reason: message,
          });
        }
        await report.warning(message, host.serverId);
        await report.skipped({ serverId: host.serverId, label: host.label ?? null, reason: message });
        continue;
      }
      if (disposed) {
        // Released after dispose: never query this host; still release the api.
        await remoteApi.dispose().catch(() => {});
        break;
      }
      for (const result of results.values()) result.hostsChecked += 1;
      try {
        // ONE paginated scan per host for the WHOLE merged parent batch.
        const agents = await dependencies.gateway.listAgents(remoteApi);
        for (const parentId of parentIds) {
          if (disposed) break;
          const result = results.get(parentId)!;
          // Full parent-label matching is preserved: no child is ever skipped
          // because it carries a parent label — the layer-by-layer recursion
          // relies on archiving every direct cross-host child of the batch.
          const hits = agents.filter(
            (agent) =>
              !agent.archivedAt &&
              agent.labels?.[PARENT_SERVER_LABEL] === selfServerId &&
              agent.labels?.[PARENT_AGENT_LABEL] === parentId,
          );
          for (const child of hits) {
            if (disposed) break;
            // Same fail-closed guard as manual repair, against the REMOTE API:
            // live refresh, idle/closed only, real-time descendant protection.
            // P4-7 (R2-1): the failure boundary is the CHILD — a guard
            // exception (remote archive failure, live-list RPC failure) is
            // contained here as a synthesized skipped outcome plus a
            // parent-scoped warning, and never aborts the host scan, the
            // remaining children, or the other parents of the merged batch.
            let outcome: SafeArchiveOutcome;
            try {
              outcome = await dependencies.guard.archiveAgentSafely({
                paseo: remoteApi,
                gateway: dependencies.gateway,
                agentId: child.id,
              });
            } catch (error) {
              const message = errorMessage(error, "unknown error");
              outcome = { status: "skipped", reason: `archive guard failed: ${message}` };
              result.warnings.push(
                `host ${host.label ?? host.serverId} child ${child.id} archive guard failed: ${message}`,
              );
            }
            result.children.push({
              serverId: host.serverId,
              hostLabel: host.label ?? null,
              agentId: child.id,
              outcome,
            });
            await audit({
              category: "crossHostOrphanChildren",
              targetId: child.id,
              provider: child.provider,
              nativeSessionId: extractNativeSessionId(child),
              status: outcome.status === "archived" ? "repaired" : "skipped",
              error: outcome.status === "skipped" ? outcome.reason : null,
            });
          }
        }
      } catch (error) {
        const message = `host ${host.label ?? host.serverId} child scan failed: ${errorMessage(error, "unknown error")}`;
        for (const result of results.values()) result.warnings.push(message);
        await report.warning(message, host.serverId);
      } finally {
        await remoteApi.dispose().catch(() => {});
      }
    }
  }

  async function runMergedBatch(): Promise<void> {
    if (disposed || pending.size === 0) return;
    const batch = new Map(pending);
    pending.clear();
    const parentIds = [...batch.keys()];
    const results = new Map<string, CrossHostReclaimResult>();
    for (const parentId of parentIds) results.set(parentId, emptyResult(parentId));
    // Z2-211-05: host/directory-level warnings and skipped hosts used to live
    // only in the resolved result, which the archive hook discarded. Record each
    // distinct outcome once per pass through the shared redaction funnel: a
    // structured logger line for plugin logs AND a durable cross_host_reclaim
    // audit row. Per-child guard failures stay child-scoped (already audited at
    // child granularity) and are not duplicated here.
    const reportedWarnings = new Set<string>();
    const reportedSkips = new Set<string>();
    const report: HostOutcomeReporter = {
      warning: async (message, targetId) => {
        if (reportedWarnings.has(message)) return;
        reportedWarnings.add(message);
        try {
          const safeMessage = sanitizeErrorForLog(message);
          log.warn("[cross-host-reclaim] reclaim warning", safeMessage);
          await audit({
            category: "crossHostReclaimHost",
            targetId,
            provider: null,
            nativeSessionId: null,
            status: "failed",
            error: safeMessage,
          });
        } catch (reportError) {
          try {
            log.warn("[cross-host-reclaim] outcome reporting failed", sanitizeErrorForLog(reportError));
          } catch {
            // Logging must never break the reclaim pass or leave waiters hanging.
          }
        }
      },
      skipped: async (skip) => {
        const key = `${skip.serverId ?? ""}\u0000${skip.reason}`;
        if (reportedSkips.has(key)) return;
        reportedSkips.add(key);
        try {
          const safeReason = sanitizeErrorForLog(skip.reason);
          const label = skip.label ?? skip.serverId ?? "unknown-host";
          log.warn("[cross-host-reclaim] host skipped", sanitizeErrorForLog(`${label}: ${safeReason}`));
          await audit({
            category: "crossHostReclaimHost",
            targetId: skip.serverId ?? skip.label ?? "unknown-host",
            provider: null,
            nativeSessionId: null,
            status: "skipped",
            error: safeReason,
          });
        } catch (reportError) {
          try {
            log.warn("[cross-host-reclaim] outcome reporting failed", sanitizeErrorForLog(reportError));
          } catch {
            // Logging must never break the reclaim pass or leave waiters hanging.
          }
        }
      },
    };
    try {
      await runPass(parentIds, results, report);
    } catch (error) {
      // Defensive containment: a pass failure settles every waiter with a
      // warning instead of leaving promises hanging or poisoning the chain.
      const message = `reclaim pass failed: ${errorMessage(error, "unknown error")}`;
      for (const result of results.values()) {
        result.warnings.push(message);
      }
      await report.warning(message, parentIds[0] ?? "cross-host-reclaim");
    } finally {
      for (const [parentId, waiters] of batch) {
        const result = results.get(parentId)!;
        if (disposed) result.warnings.push("reclaimer disposed during reclaim pass");
        if (disposed) await report.warning("reclaimer disposed during reclaim pass", parentIds[0] ?? "cross-host-reclaim");
        for (const resolve of waiters) resolve(result);
      }
    }
  }

  function enqueueBatch(): Promise<void> {
    batchChain = batchChain.then(() => runMergedBatch());
    return batchChain;
  }

  async function reclaimChildrenOfArchivedParent(
    parentAgentId: string,
  ): Promise<CrossHostReclaimResult> {
    const parentId = assertSafeId(parentAgentId, "Paseo parent agent");
    if (disposed) {
      const result = emptyResult(parentId);
      result.warnings.push("reclaimer disposed; reclaim skipped");
      return result;
    }
    return new Promise<CrossHostReclaimResult>((resolve) => {
      const waiters = pending.get(parentId);
      if (waiters) waiters.push(resolve);
      else pending.set(parentId, [resolve]);
      // Fixed window from the FIRST trigger: later triggers join the window
      // without resetting it, bounding latency under continuous archive storms.
      if (timer === null) {
        timer = scheduler.setTimeout(() => {
          timer = null;
          void enqueueBatch();
        }, debounceMs);
      }
    });
  }

  async function flush(): Promise<void> {
    if (disposed) return;
    if (timer !== null) {
      scheduler.clearTimeout(timer);
      timer = null;
    }
    await enqueueBatch();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      scheduler.clearTimeout(timer);
      timer = null;
    }
    hostsCache = null;
    // Settle every not-yet-started waiter immediately: no hanging promises.
    for (const [parentId, waiters] of pending) {
      const result = emptyResult(parentId);
      result.warnings.push("reclaimer disposed; reclaim skipped");
      for (const resolve of waiters) resolve(result);
    }
    pending.clear();
    // An in-flight pass checks `disposed` at every await boundary and stops
    // starting new RPCs; its waiters settle with the partial result.
  }

  return { reclaimChildrenOfArchivedParent, flush, dispose };
}
