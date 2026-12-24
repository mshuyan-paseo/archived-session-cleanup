/**
 * Archived-session cleanup settings screen (v0.6.0).
 *
 * Orchestrator: owns the state and the RPC flows, renders the host card, the
 * consistency audit section and the archived list section. The former restore
 * (unarchive) flow was removed by decision — this plugin only deletes and
 * archives; Paseo core owns unarchiving.
 *
 * Fix-ASC-Timeout: audit/repair/cleanup no longer run inside the host's 30s
 * synchronous RPC window (the former 25-id client batching re-scanned the
 * whole snapshot per batch and still timed out). Every action now submits ONE
 * server-side single-flight background operation through `op.start` (<50ms
 * fast return), then polls `op.status` with a SERIAL 500ms setTimeout chain
 * (never setInterval) until a terminal state, applies the terminal results and
 * toasts once. Re-entering the page adopts a still-running task automatically;
 * unmount/host-switch clears the timer and stops every setState. Transient
 * transport errors are tolerated up to 3 consecutive polls before giving up.
 *
 * Layout: the host settings page already wraps plugin settings screens in its
 * own vertical ScrollView (PageLayout, `settings-detail-scroll-body`), so the
 * screen renders a plain View with a gap instead of a nested ScrollView.
 *
 * Live refresh: the screen subscribes to the full agent list and reloads ONLY
 * when a session's archive state changes (an agent becomes archived or leaves
 * the archive) or an agent record is removed. Routine streaming updates of
 * active sessions are ignored, so an open settings page no longer re-queries
 * the list on every token of every running agent.
 */

import { type PluginSurfaceProps, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";

import {
  cancelOperationRpc,
  getOperationStatusRpc,
  listArchivedSessions,
  startOperationRpc,
  type ArchivedSessionItem,
  type AuditCategory,
  type CleanupResult,
  type ConsistencyAuditReport,
  type OperationSnapshot,
  type OperationStartInput,
  type RepairResult,
} from "../shared/contracts";
import { PLUGIN_VERSION } from "../shared/version";
import { sanitizeErrorForLog } from "../shared/sanitize";
import { ArchivedList } from "./archived-list";
import { AuditSection, type AuditSectionStyles, type HardDeleteConfirm } from "./audit-section";

/**
 * Kept re-export for backward compatibility: the screen itself no longer
 * batches (background operations submit the whole selection at once), but
 * legacy callers of the synchronous RPCs still use client/batch.ts.
 */
export { CLIENT_BATCH_SIZE } from "./batch";

/** testID of the screen's root container (the host owns scrolling). */
export const SCREEN_CONTENT_TEST_ID = "archived-session-content";

/** Debounce window for subscription-triggered reloads. */
export const REFRESH_DEBOUNCE_MS = 150;

/** Fix-ASC-Timeout: serial polling interval of the background task status. */
export const OPERATION_POLL_INTERVAL_MS = 500;

/** Fix-ASC-Timeout: consecutive transport errors tolerated before giving up. */
export const OPERATION_POLL_MAX_ERRORS = 3;

/**
 * Archive-state fingerprint of the live agent list: agentId -> archivedAt
 * (null when active). Only this fingerprint decides whether a refresh is due.
 */
export type ArchivedStateMap = Map<string, string | null>;

function archivedAtOf(agent: { archivedAt?: string | null } | null | undefined): string | null {
  return agent?.archivedAt ?? null;
}

export function archivedStateFromEntries(
  entries: ReadonlyArray<{ agent: { id: string; archivedAt?: string | null } }>,
): ArchivedStateMap {
  const state: ArchivedStateMap = new Map();
  for (const entry of entries) state.set(entry.agent.id, archivedAtOf(entry.agent));
  return state;
}

/** True when any session's archive state changed or any record disappeared. */
export function archivedStateChanged(previous: ArchivedStateMap, next: ArchivedStateMap): boolean {
  for (const [agentId, archivedAt] of next) {
    if ((previous.get(agentId) ?? null) !== archivedAt) return true;
  }
  for (const agentId of previous.keys()) {
    if (!next.has(agentId)) return true;
  }
  return false;
}

/**
 * Decide whether ONE subscription update matters for the archived list.
 * A removed record always does; an upsert does only when its archivedAt
 * differs from the last known value. Unknown/malformed messages are ignored.
 */
export function isArchiveRelevantUpdate(
  message: unknown,
  known: ArchivedStateMap,
): boolean {
  if (!message || typeof message !== "object") return false;
  const { type, payload } = message as { type?: unknown; payload?: unknown };
  if (type !== "agent_update" || !payload || typeof payload !== "object") return false;
  const update = payload as { kind?: unknown; agentId?: unknown; agent?: { id?: unknown; archivedAt?: string | null } | null };
  if (update.kind === "remove") return true;
  if (update.kind !== "upsert" || !update.agent || typeof update.agent.id !== "string") {
    return false;
  }
  return (known.get(update.agent.id) ?? null) !== archivedAtOf(update.agent);
}

export function ArchivedCleanupScreen({
  theme,
  layout,
  host,
}: PluginSurfaceProps) {
  const list = useRpc(listArchivedSessions);
  const startOperation = useRpc(startOperationRpc);
  const operationStatus = useRpc(getOperationStatusRpc);
  const cancelOperation = useRpc(cancelOperationRpc);
  const paseo = usePaseo();
  const toast = useToast();
  const [items, setItems] = useState<ArchivedSessionItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<CleanupResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState<string | "batch" | null>(null);
  const [audit, setAudit] = useState<ConsistencyAuditReport | null>(null);
  const [repairResults, setRepairResults] = useState<RepairResult[]>([]);
  const [repairResultsExpanded, setRepairResultsExpanded] = useState(false);
  const [hardConfirm, setHardConfirm] = useState<HardDeleteConfirm | null>(null);
  /** A2-4.2: ids left unprocessed by a cancel/failure (continuable). */
  const [remainingCleanupIds, setRemainingCleanupIds] = useState<string[]>([]);
  /** Fix-ASC-Timeout: the adopted/started background task (latest snapshot). */
  const [operation, setOperation] = useState<OperationSnapshot | null>(null);
  const loadGeneration = useRef(0);
  /** 218-A / ASC-Z2-03: incremented on every host.id change; all async responses check it. */
  const hostGeneration = useRef(0);
  const alive = useRef(true);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollErrors = useRef(0);
  const operationRef = useRef<OperationSnapshot | null>(null);
  /** An auto re-audit after a repair keeps the fresh repair results visible. */
  const preserveRepairResults = useRef(false);
  /** The hard-delete category whose dry-run preview is awaiting confirmation. */
  const hardConfirmPending = useRef<AuditCategory | null>(null);
  /** The ids submitted to the current cleanup task (for the cancel remainder). */
  const cleanupIds = useRef<string[]>([]);
  /** Latest terminal-state handler (avoids useCallback dependency cycles). */
  const finalizeRef = useRef<(snapshot: OperationSnapshot) => void>(() => {});

  const load = useCallback(async (showLoading = true) => {
    const generation = ++loadGeneration.current;
    const hostGen = hostGeneration.current;
    if (showLoading) setLoading(true);
    try {
      const response = await list({});
      if (!alive.current || hostGen !== hostGeneration.current || generation !== loadGeneration.current) return;
      setItems(response.items);
      setSelected((current) => {
        const available = new Set(response.items.map((item) => item.agentId));
        return new Set([...current].filter((id) => available.has(id)));
      });
    } catch (error) {
      if (!alive.current || hostGen !== hostGeneration.current || generation !== loadGeneration.current) return;
      toast.error(sanitizeErrorForLog(error));
    } finally {
      if (alive.current && hostGen === hostGeneration.current && generation === loadGeneration.current && showLoading) setLoading(false);
    }
  }, [list, toast]);

  const applyOperation = useCallback((snapshot: OperationSnapshot | null) => {
    operationRef.current = snapshot;
    // Adoption contract (R26 82-B1): a RUNNING cleanup snapshot carries the
    // submitted agentIds, so a task adopted on re-entry keeps its cancel/failure
    // remainder continuable. Older servers send null — the remainder then stays
    // unknown to this session (same behavior as before the contract extension).
    if (snapshot?.kind === "cleanup" && snapshot.status === "running" && snapshot.agentIds) {
      cleanupIds.current = [...snapshot.agentIds];
    }
    setOperation(snapshot);
  }, []);

  /**
   * Fix-ASC-Timeout: SERIAL polling — the next setTimeout is scheduled only
   * after the previous op.status answers (never setInterval, no overlap).
   * Up to OPERATION_POLL_MAX_ERRORS consecutive transport errors are tolerated
   * before the loop stops with an error toast; a single jitter never drops the
   * progress of a task that is still running server-side.
   */
  const schedulePoll = useCallback((operationId: string) => {
    if (!alive.current) return;
    const hostGen = hostGeneration.current;
    const isCurrentHost = () => alive.current && hostGeneration.current === hostGen;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    pollTimer.current = setTimeout(() => {
      pollTimer.current = null;
      void (async () => {
        if (!isCurrentHost()) return;
        try {
          const { operation: snapshot } = await operationStatus({ operationId });
          if (!isCurrentHost()) return;
          pollErrors.current = 0;
          if (!snapshot) {
            // The task vanished (e.g. plugin reload): release the busy UI.
            applyOperation(null);
            return;
          }
          applyOperation(snapshot);
          if (snapshot.status === "running") {
            schedulePoll(operationId);
          } else {
            finalizeRef.current(snapshot);
          }
        } catch (error) {
          if (!isCurrentHost()) return;
          pollErrors.current += 1;
          if (pollErrors.current >= OPERATION_POLL_MAX_ERRORS) {
            toast.error(`任务进度查询连续失败，已停止刷新：${sanitizeErrorForLog(error)}`);
            applyOperation(null);
          } else {
            schedulePoll(operationId);
          }
        }
      })();
    }, OPERATION_POLL_INTERVAL_MS);
  }, [operationStatus, toast, applyOperation]);

  /** Submit ONE background operation and start polling its snapshot. */
  const beginOperation = useCallback(
    async (input: OperationStartInput, opts?: { preserveRepairResults?: boolean }) => {
      const hostGen = hostGeneration.current;
      if (pollTimer.current) {
        clearTimeout(pollTimer.current);
        pollTimer.current = null;
      }
      pollErrors.current = 0;
      preserveRepairResults.current = opts?.preserveRepairResults ?? false;
      try {
        const { operation: snapshot } = await startOperation(input);
        if (!alive.current || hostGeneration.current !== hostGen) return;
        applyOperation(snapshot);
        if (snapshot.status === "running") {
          schedulePoll(snapshot.id);
        } else {
          finalizeRef.current(snapshot);
        }
      } catch (error) {
        if (!alive.current || hostGeneration.current !== hostGen) return;
        // Fix-ASC-Polish §5: a failed start must not leak preview/preserve state
        // into the next operation (e.g. a later pure dry-run preview).
        hardConfirmPending.current = null;
        preserveRepairResults.current = false;
        toast.error(sanitizeErrorForLog(error));
      }
    },
    [startOperation, toast, schedulePoll, applyOperation],
  );

  // Mount / host-switch: load the list AND adopt a still-running background
  // task so re-entering the page immediately shows its progress + cancel
  // button (and a second start can never be clicked into a conflict error).
  useEffect(() => {
    const hostGen = ++hostGeneration.current;
    const isCurrentHost = () => alive.current && hostGeneration.current === hostGen;
    if (pollTimer.current) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
    pollErrors.current = 0;
    // 218-A / ASC-Z2-03: a host switch is a hard UI boundary. Drop every operation/audit/
    // result/confirmation reference from the previous host BEFORE any async probe starts, so a
    // stale running snapshot can never leave the new host's buttons permanently disabled.
    cleanupIds.current = [];
    hardConfirmPending.current = null;
    preserveRepairResults.current = false;
    applyOperation(null);
    setAudit(null);
    setRepairResults([]);
    setRepairResultsExpanded(false);
    setResults([]);
    setHardConfirm(null);
    setRemainingCleanupIds([]);
    setConfirming(null);
    setSelected(new Set());
    alive.current = true;
    void load();
    void (async () => {
      try {
        const { operation: snapshot } = await operationStatus({});
        if (!isCurrentHost()) return;
        if (!snapshot || snapshot.status !== "running") {
          // Probe answered null / terminal: explicitly clear any operation snapshot from state.
          applyOperation(null);
          return;
        }
        applyOperation(snapshot);
        schedulePoll(snapshot.id);
      } catch {
        // The mount probe is best-effort; the list still loads.
      }
    })();
    return () => {
      alive.current = false;
      loadGeneration.current += 1;
      if (pollTimer.current) {
        clearTimeout(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [host.id, load, operationStatus, applyOperation, schedulePoll]);

  // v0.6.0: refresh only on archive-state changes / removals (see module doc).
  useEffect(() => {
    const lifetime = new AbortController();
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let known: ArchivedStateMap | null = null;
    let releaseSubscription = () => {};
    const refresh = () => {
      if (lifetime.signal.aborted) return;
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void load(false);
      }, REFRESH_DEBOUNCE_MS);
    };

    void paseo.agents
      .list({
        // Aligned with the server's FULL_AGENT_FILTER: archived AND background
        // sessions must both be observed, or a background session's archive
        // transition would never refresh the open screen.
        filter: { includeArchived: true, includeBackground: true, includeInternal: false },
        subscribe: {},
        signal: lifetime.signal,
      })
      .then(({ subscription }) => {
        // Dispatch 51-A G1-14: if the screen unmounted (or host switched) while the list RPC was in
        // flight, release the freshly-created subscription immediately instead of leaking it; and
        // swallow release rejection so it never becomes an unhandledRejection in the client.
        if (lifetime.signal.aborted) {
          void subscription.release().catch(() => {});
          return;
        }
        releaseSubscription = () => {
          void subscription.release().catch(() => {});
        };
        subscription.subscribe({
          snapshot: (snapshot) => {
            const next = archivedStateFromEntries(snapshot.entries ?? []);
            if (known && archivedStateChanged(known, next)) refresh();
            known = next;
          },
          update: (message) => {
            if (!isArchiveRelevantUpdate(message, known ?? new Map())) return;
            // Record the new state immediately so a burst of identical
            // updates triggers ONE debounced reload, not one per event. The
            // table is created lazily in case an update arrives before the
            // first snapshot (or the host never delivers one).
            const update = (message as { payload: { kind: string; agentId?: string; agent?: { id: string; archivedAt?: string | null } } })
              .payload;
            known ??= new Map();
            if (update.kind === "remove") known.delete(update.agentId!);
            else if (update.agent) known.set(update.agent.id, archivedAtOf(update.agent));
            refresh();
          },
        });
      })
      .catch((error) => {
        if (!lifetime.signal.aborted) {
          console.error("Archived session observation failed", sanitizeErrorForLog(error));
        }
      });

    return () => {
      lifetime.abort();
      if (refreshTimer) clearTimeout(refreshTimer);
      releaseSubscription();
    };
  }, [load, paseo]);

  const styles = useMemo<AuditSectionStyles>(
    () => ({
      actionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 6,
        padding: 8,
      },
      controls: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      iconButton: {
        width: layout.compact ? 44 : 36,
        height: layout.compact ? 44 : 36,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      iconButtonPressed: { opacity: 0.7 },
      // U1/§3.1: body action row — wraps on narrow screens, buttons never shrink.
      headerIconButton: {
        width: layout.compact ? 36 : 32,
        height: layout.compact ? 36 : 32,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
    }),
    [layout.compact, theme.colors.surface2],
  );

  // Fix-ASC-Timeout: busy states derive from the ONE background task snapshot
  // (single-flight: any running task disables the other flows' triggers).
  const activeOperation = operation !== null && operation.status === "running" ? operation : null;
  const anyOperationRunning = activeOperation !== null;
  const busy = anyOperationRunning;
  const auditBusy = activeOperation?.kind === "audit";
  const repairBusyKey =
    activeOperation?.kind === "repair"
      ? `${activeOperation.categories?.[0] ?? ""}:${activeOperation.dryRun ? "dry" : "fix"}`
      : null;
  const batchProgress =
    activeOperation?.kind === "cleanup"
      ? {
          processed: activeOperation.progress.processed,
          total: activeOperation.progress.total ?? cleanupIds.current.length,
          succeeded: activeOperation.progress.succeeded,
          skipped: activeOperation.progress.skipped,
          failed: activeOperation.progress.failed,
        }
      : null;

  const toggle = useCallback((agentId: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelected((current) => {
      if (items.length > 0 && current.size === items.length) return new Set();
      return new Set(items.map((item) => item.agentId));
    });
  }, [items]);

  /**
   * Fix-ASC-Timeout: the WHOLE selection is submitted as ONE background
   * cleanup task (no more 25-id batches re-scanning the snapshot per batch).
   */
  const runCleanup = useCallback(
    (agentIds: string[]) => {
      if (agentIds.length === 0) return;
      cleanupIds.current = agentIds;
      setRemainingCleanupIds([]);
      void beginOperation({ kind: "cleanup", agentIds });
    },
    [beginOperation],
  );

  const runAudit = useCallback(() => {
    void beginOperation({ kind: "audit" });
  }, [beginOperation]);

  const runRepair = useCallback(
    (category: AuditCategory, dryRun: boolean) => {
      // Fix-ASC-Polish §5: a plain repair/preview never carries a stale wrench
      // preview category (a prior failed start must not pollute this run).
      hardConfirmPending.current = null;
      void beginOperation({ kind: "repair", categories: [category], dryRun });
    },
    [beginOperation],
  );

  /**
   * P4: hard-delete categories never execute directly. The wrench button
   * first runs a dry-run preview (as a background task), then opens a
   * confirmation block listing the planned targets; only the user's explicit
   * confirm submits `dryRun: false` with the previewed targetIds.
   */
  const startHardRepair = useCallback(
    (category: AuditCategory) => {
      hardConfirmPending.current = category;
      void beginOperation({ kind: "repair", categories: [category], dryRun: true });
    },
    [beginOperation],
  );

  /**
   * Fix-ASC-Timeout: the confirmation submits ALL previewed targets in ONE
   * op.start (the server task is bounded by MAX_OPERATION_TARGETS=2000 and
   * cooperative cancellation, not by the host's 30s RPC timeout), so a
   * 119-item brain_orphan preview completes in a single task with one scan.
   */
  const confirmHardRepair = useCallback(() => {
    if (!hardConfirm) return;
    const { category, targets, residualGenerations } = hardConfirm;
    void beginOperation({
      kind: "repair",
      categories: [category],
      dryRun: false,
      confirmTargetIds: targets,
      ...(residualGenerations && residualGenerations.length > 0
        ? { confirmResidualGenerations: residualGenerations.filter((entry) => targets.includes(entry.agentId)) }
        : {}),
    });
  }, [hardConfirm, beginOperation]);

  /** Cooperative cancel of the running background task (audit/repair/cleanup). */
  const cancelRunningOperation = useCallback(() => {
    const snapshot = operationRef.current;
    if (!snapshot || snapshot.status !== "running" || snapshot.cancelRequested) return;
    const hostGen = hostGeneration.current;
    void (async () => {
      try {
        const { operation: updated } = await cancelOperation({ operationId: snapshot.id });
        if (!alive.current || hostGeneration.current !== hostGen) return;
        if (updated) applyOperation(updated);
      } catch (error) {
        if (alive.current && hostGeneration.current === hostGen) {
          toast.error(sanitizeErrorForLog(error));
        }
      }
    })();
  }, [cancelOperation, toast, applyOperation]);

  // Terminal-state handler, refreshed every render so it always closes over
  // the latest callbacks/state without useCallback dependency cycles.
  finalizeRef.current = (snapshot: OperationSnapshot) => {
    const preserve = preserveRepairResults.current;
    preserveRepairResults.current = false;

    if (snapshot.kind === "audit") {
      if (snapshot.status === "completed" && snapshot.auditReport) {
        setAudit(snapshot.auditReport);
        if (!preserve) {
          setRepairResults([]);
          setRepairResultsExpanded(false);
        }
        setHardConfirm(null);
        // Fix-ASC-Polish §3: the post-repair automatic re-audit (preserve=true)
        // silently refreshes the audit data; only a user-initiated audit toasts,
        // so it never overrides the "修复完成 / 部分修复失败 / 修复已取消" toast.
        if (!preserve) {
          toast.show("体检完成", { variant: "success" });
        }
      } else if (snapshot.status === "cancelled") {
        toast.show("体检已取消", { variant: "info" });
      } else if (snapshot.status === "failed") {
        toast.error(snapshot.error ?? "体检失败");
      }
      return;
    }

    if (snapshot.kind === "repair") {
      const pendingCategory = hardConfirmPending.current;
      hardConfirmPending.current = null;
      setHardConfirm(null);
      const rows = snapshot.repairReport?.results ?? [];
      setRepairResults(rows);
      setRepairResultsExpanded(false);
      const failures = rows.filter((result) => result.status === "failed");
      if (snapshot.status === "failed") {
        toast.error(snapshot.error ?? "修复失败");
      } else if (snapshot.status === "cancelled") {
        const executed = rows.filter((result) => result.status === "repaired").length;
        toast.show(`修复已取消，已执行 ${executed} 项`, { variant: "info" });
      } else if (failures.length > 0) {
        toast.error(failures[0]?.error ?? "部分修复失败");
      } else if (snapshot.dryRun && !pendingCategory) {
        // Fix-ASC-Polish §4: only a pure eye-icon dry-run preview toasts here.
        toast.show(`干跑预览：${rows.length} 项计划动作`, { variant: "success" });
      } else if (!snapshot.dryRun) {
        toast.show("修复完成", { variant: "success" });
      }
      // Fix-ASC-Polish §4: a wrench-triggered hard-delete preview (pendingCategory)
      // stays silent on success — 0 targets shows ONE "没有需要清理的项目" toast,
      // >0 targets silently opens the confirmation card (no extra preview toast).
      if (snapshot.status === "completed" && snapshot.dryRun && pendingCategory) {
        const targets = rows
          .filter((result) => result.status === "planned")
          .map((result) => result.targetId);
        if (targets.length === 0) {
          toast.show("没有需要清理的项目", { variant: "success" });
        } else {
          const residualGenerations = snapshot.repairReport?.residualGenerations?.filter((entry) =>
            targets.includes(entry.agentId),
          );
          setHardConfirm({
            category: pendingCategory,
            targets,
            ...(residualGenerations && residualGenerations.length > 0 ? { residualGenerations } : {}),
          });
        }
      }
      // An executed repair (completed/cancelled/failed) refreshes the audit so
      // the remainder stays visible; the fresh repair results stay rendered.
      if (!snapshot.dryRun) {
        void beginOperation({ kind: "audit" }, { preserveRepairResults: true });
      }
      return;
    }

    // cleanup terminal: apply the (possibly partial) results, keep the
    // never-processed ids selected for a user-visible continue, reload the list.
    const rows = snapshot.cleanupResults ?? [];
    setResults(rows);
    const submitted = cleanupIds.current;
    cleanupIds.current = [];
    const processedIds = new Set(rows.map((result) => result.agentId));
    const remaining = submitted.filter((id) => !processedIds.has(id));
    // L7: not_found is the idempotent "already cleaned by another client"
    // outcome, NOT a deletion failure — never toast it as one.
    const failures = rows.filter(
      (result) => result.status !== "deleted" && result.status !== "not_found",
    );
    const notFoundCount = rows.filter((result) => result.status === "not_found").length;
    if (snapshot.status === "failed") {
      toast.error(snapshot.error ?? "清理失败");
    } else if (failures.length > 0) {
      toast.error(failures[0]?.error ?? "部分会话删除失败");
    } else if (snapshot.status === "cancelled") {
      toast.show(
        `清理已取消，已处理 ${rows.length} 项${
          remaining.length > 0 ? `，剩余 ${remaining.length} 项可继续清理` : ""
        }`,
        { variant: "info" },
      );
    } else if (remaining.length > 0) {
      toast.show(
        `已清理 ${rows.length} 项，剩余 ${remaining.length} 项未处理，可继续清理`,
        { variant: "info" },
      );
    } else {
      toast.show(
        notFoundCount > 0
          ? `已删除已归档会话（${notFoundCount} 项此前已被清理）`
          : "已删除已归档会话",
        { variant: "success" },
      );
    }
    if (remaining.length > 0) {
      setRemainingCleanupIds(remaining);
      setSelected(new Set(remaining));
    } else {
      setRemainingCleanupIds([]);
      setSelected(new Set());
    }
    setConfirming(null);
    void load();
  };

  return (
    <View testID={SCREEN_CONTENT_TEST_ID} style={{ gap: 16, paddingBottom: 16 }}>
      <SettingsCard>
        <SettingsRow
          testID="archived-session-host"
          label={host.label || host.id}
          hint={`归档清理 v${PLUGIN_VERSION} · 仅显示和操作此主机的会话`}
        />
      </SettingsCard>

      <AuditSection
        theme={theme}
        layout={layout}
        styles={styles}
        audit={audit}
        auditBusy={auditBusy}
        busy={busy}
        repairBusyKey={repairBusyKey}
        repairResults={repairResults}
        repairResultsExpanded={repairResultsExpanded}
        hardConfirm={hardConfirm}
        operation={activeOperation}
        onRunAudit={runAudit}
        onRunRepair={runRepair}
        onStartHardRepair={startHardRepair}
        onConfirmHardRepair={confirmHardRepair}
        onCancelHardRepair={() => setHardConfirm(null)}
        onCancelOperation={cancelRunningOperation}
        onToggleRepairResults={() => setRepairResultsExpanded((current) => !current)}
        onClearRepairResults={() => {
          setRepairResults([]);
          setRepairResultsExpanded(false);
        }}
      />

      <ArchivedList
        theme={theme}
        layout={layout}
        styles={styles}
        items={items}
        selected={selected}
        results={results}
        loading={loading}
        busy={busy}
        confirming={confirming}
        batchProgress={batchProgress}
        cleanupCancelRequested={activeOperation?.kind === "cleanup" ? activeOperation.cancelRequested : false}
        remainingCleanupIds={remainingCleanupIds}
        onToggle={toggle}
        onToggleAll={toggleAll}
        onRefresh={() => void load()}
        onAskBatchDelete={() => setConfirming("batch")}
        onCancelConfirm={() => setConfirming(null)}
        onConfirmBatchDelete={() => runCleanup([...selected])}
        onAskItemDelete={(agentId) => setConfirming(agentId)}
        onConfirmItemDelete={(agentId) => runCleanup([agentId])}
        onCancelCleanup={cancelRunningOperation}
        onContinue={() => runCleanup(remainingCleanupIds)}
      />
    </View>
  );
}
