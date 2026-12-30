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

import { type PluginSurfaceProps, usePaseo, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";

import {
  cancelOperationRpc,
  getOperationStatusRpc,
  isResidualRef,
  listArchivedSessions,
  operationRecoverySubscription,
  recheckResidualRpc,
  startOperationRpc,
  type ArchivedSessionItem,
  type ArchivedCleanupRecovery,
  type AuditCategory,
  type CleanupResult,
  type ConsistencyAuditReport,
  type OperationSnapshot,
  type OperationStartInput,
  type RepairResult,
  type ResidualRef,
} from "../shared/contracts";
import { PLUGIN_VERSION } from "../shared/version";
import { sanitizeErrorForLog } from "../shared/sanitize";
import { ArchivedList } from "./archived-list";
import { AuditSection, type AuditSectionStyles, type HardDeleteConfirm } from "./audit-section";
import {
  collectPlannedResidualRefs,
  describeRecheckReceipt,
  presentCleanupResult,
  presentRepairResult,
  residualRefKey,
} from "./outcome";

/** testID of the screen's root container (the host owns scrolling). */
export const SCREEN_CONTENT_TEST_ID = "archived-session-content";

/** Debounce window for subscription-triggered reloads. */
export const REFRESH_DEBOUNCE_MS = 150;

/** Fix-ASC-Timeout: serial polling interval of the background task status. */
export const OPERATION_POLL_INTERVAL_MS = 500;

/** Stable subscription input: the recovery signal carries no client state. */
const RECOVERY_SUBSCRIPTION_INPUT = {};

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
  const recheckResidual = useRpc(recheckResidualRpc);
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
  /** R137 / ASC-2: read-only reconciliation of an interrupted archived cleanup after restart. */
  const [recoveredCleanup, setRecoveredCleanup] = useState<ArchivedCleanupRecovery | null>(null);
  /**
   * 229-5: the ref key (`recordId#generation`) of the residual whose read-only
   * 重新检查 RPC is in flight, or null. Non-null keeps every other action
   * disabled until the RPC settles (success or failure resets it).
   */
  const [recheckingKey, setRecheckingKey] = useState<string | null>(null);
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
  /** Single-flight guard + stale-response token for 重新检查. */
  const recheckingRef = useRef<string | null>(null);
  const recheckToken = useRef(0);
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
    if (
      snapshot?.kind === "cleanup" &&
      snapshot.status === "interrupted" &&
      snapshot.archivedCleanupRecovery
    ) {
      // R137 / ASC-2: startup read-only reconciliation snapshot. It is never
      // a running task; surface the banner and leave every action enabled.
      setRecoveredCleanup(snapshot.archivedCleanupRecovery);
      operationRef.current = null;
      setOperation(null);
      return;
    }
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
   * R137 r2 / R137-3: controlled refresh driven by the server's read-only
   * recovery subscription. A startup recovery that lands AFTER this screen
   * mounted pushes `recovery_available`; we re-read authoritative op.status on
   * the same mounted screen and ignore stale host/unmounted answers. The SDK
   * `useSubscription` releases the subscription when this component unmounts.
   */
  const refreshRecoveredCleanup = useCallback(async () => {
    if (!alive.current) return;
    const hostGen = hostGeneration.current;
    try {
      const { operation: snapshot } = await operationStatus({});
      if (!alive.current || hostGen !== hostGeneration.current) return;
      if (
        snapshot?.kind === "cleanup" &&
        snapshot.status === "interrupted" &&
        snapshot.archivedCleanupRecovery
      ) {
        applyOperation(snapshot);
      }
    } catch {
      // Background refresh is best-effort; the mount probe / normal actions
      // keep their own explicit error handling and must not toast here.
    }
  }, [operationStatus, applyOperation]);

  useSubscription(operationRecoverySubscription, RECOVERY_SUBSCRIPTION_INPUT, () => {
    if (!alive.current) return;
    void refreshRecoveredCleanup();
  });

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
        // 229-5: a rejected start (e.g. stale confirmation) also dismisses the
        // confirmation card so the user refreshes/re-previews instead of
        // retrying a stale ref blindly.
        setHardConfirm(null);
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
    // 229-5: an in-flight 重新检查 belongs to the previous host/mount; its late
    // answer must neither toast nor unlock/mutate anything on the new host.
    recheckToken.current += 1;
    recheckingRef.current = null;
    setRecheckingKey(null);
    applyOperation(null);
    setAudit(null);
    setRepairResults([]);
    setRepairResultsExpanded(false);
    setResults([]);
    setRecoveredCleanup(null);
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
        if (snapshot?.kind === "cleanup" && snapshot.status === "interrupted" && snapshot.archivedCleanupRecovery) {
          applyOperation(snapshot);
          return;
        }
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
        // R237 R2 F02: Paseo 0.23.1 keyset-paginates agents by mutable
        // updated_at unless an explicit sort is supplied; mirror the server's
        // immutable FULL_AGENT_SORT (created_at ASC with id ASC tie-break) so
        // this observation subscription sees the same stable full world.
        sort: [{ key: "created_at", direction: "asc" }],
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
  /** 229-5: a read-only 重新检查 also locks every other action while in flight. */
  const recheckBusy = recheckingKey !== null;
  const busy = anyOperationRunning || recheckBusy;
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
      setRecoveredCleanup(null);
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
    const { category, targets, residualGenerations, residualRefs } = hardConfirm;
    if (category === "uncleanedNativeResiduals") {
      // 229-5: persisted residuals are confirmed ONLY by recordId + generation.
      // A confirmation without a complete, valid ref list is cancelled locally
      // and never downgraded to an agentId/fingerprint request.
      const refs = (residualRefs ?? []).filter(isResidualRef);
      if (refs.length === 0 || refs.length !== (residualRefs ?? []).length) {
        setHardConfirm(null);
        toast.error("确认缺少记录引用，已取消；请刷新后重新预览确认");
        return;
      }
      void beginOperation({
        kind: "repair",
        categories: [category],
        dryRun: false,
        confirmTargetIds: targets,
        confirmResidualRefs: refs,
      });
      return;
    }
    // Derived ephemeral shells (brain/jetbox orphans) keep the legacy gate.
    void beginOperation({
      kind: "repair",
      categories: [category],
      dryRun: false,
      confirmTargetIds: targets,
      ...(residualGenerations && residualGenerations.length > 0
        ? { confirmResidualGenerations: residualGenerations.filter((entry) => targets.includes(entry.agentId)) }
        : {}),
    });
  }, [hardConfirm, beginOperation, toast]);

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

  /**
   * 229-5 E10: "重新检查" on one needs_attention residual. Read-only: the RPC
   * only inspects the provider residue and updates the ledger entry. It never
   * purges anything; after the receipt is announced the authoritative audit
   * report is refreshed silently (repair results stay visible).
   *
   * Busy/failure recovery: the button is disabled while the single-flight RPC
   * runs; both a returned receipt and a thrown transport error reset the busy
   * state so the user can retry immediately. A late answer from another host
   * (hostGen/token mismatch) or after unmount is ignored.
   */
  const recheckResidualRecord = useCallback(
    (ref: ResidualRef) => {
      if (!isResidualRef(ref)) return;
      if (recheckingRef.current !== null) return;
      const hostGen = hostGeneration.current;
      const token = ++recheckToken.current;
      const key = residualRefKey(ref);
      recheckingRef.current = key;
      setRecheckingKey(key);
      const isStillCurrent = () =>
        alive.current && hostGeneration.current === hostGen && recheckToken.current === token;
      void (async () => {
        try {
          const { receipt } = await recheckResidual({
            recordId: ref.recordId,
            generation: ref.generation,
          });
          if (!isStillCurrent()) return;
          recheckingRef.current = null;
          setRecheckingKey(null);
          const announcement = describeRecheckReceipt(receipt);
          if (announcement.level === "error") toast.error(announcement.message);
          else toast.show(announcement.message, { variant: announcement.level });
          // Silent, read-only refresh of the ledger-backed audit list.
          void beginOperation({ kind: "audit" }, { preserveRepairResults: true });
        } catch (error) {
          if (!isStillCurrent()) return;
          recheckingRef.current = null;
          setRecheckingKey(null);
          toast.error(`重新检查失败：${sanitizeErrorForLog(error)}`);
        }
      })();
    },
    [recheckResidual, toast, beginOperation],
  );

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
      // 229-5: classify every row through the receipt-aware outcome mapper.
      // Stale confirmations (record changed / gone / purging) are reported as
      // such and NEVER silently resent; the auto re-audit below refreshes the
      // list so the user previews the current generation again.
      const presentedRows = rows.map((result) => ({ result, view: presentRepairResult(result) }));
      const failures = presentedRows.filter((row) => row.view.bucket === "failed");
      const staleRows = presentedRows.filter((row) => row.view.stale);
      const attentionRows = presentedRows.filter((row) => row.view.tone === "attention");
      const noticeRows = presentedRows.filter((row) => row.view.notice !== null);
      // R86 suggestion-1: a confirmed target withheld by layer 2 (or otherwise
      // skipped by the engine) is now an explicit skipped result row. Never let
      // an all-skipped outcome fall through to the green "修复完成" toast.
      const skippedRows = presentedRows.filter(
        (row) => row.view.bucket === "skipped" && !row.view.stale && row.view.tone !== "attention",
      );
      if (snapshot.status === "failed") {
        toast.error(snapshot.error ?? "修复失败");
      } else if (snapshot.status === "cancelled") {
        const executed = presentedRows.filter((row) => row.view.bucket === "repaired").length;
        toast.show(`修复已取消，已执行 ${executed} 项`, { variant: "info" });
      } else if (failures.length > 0) {
        const first = failures[0]!;
        const failureText =
          first.result.receipt?.error ?? first.result.error ?? first.view.detail?.split("\n")[0] ?? "部分修复失败";
        toast.error(
          staleRows.length > 0
            ? `${failureText}；另有 ${staleRows.length} 项确认已失效，请刷新后重新预览确认`
            : failureText,
        );
      } else if (snapshot.dryRun && !pendingCategory) {
        // Fix-ASC-Polish §4: only a pure eye-icon dry-run preview toasts here.
        toast.show(`干跑预览：${rows.length} 项计划动作`, { variant: "success" });
      } else if (!snapshot.dryRun) {
        if (staleRows.length > 0) {
          toast.show(
            staleRows.length === rows.length
              ? "确认已失效，记录已变化，请刷新后重新预览确认"
              : `已处理 ${rows.length - staleRows.length} 项，${staleRows.length} 项确认已失效，请刷新后重新预览确认`,
            { variant: "info" },
          );
        } else if (skippedRows.length > 0) {
          const parts: string[] = [];
          if (attentionRows.length > 0) parts.push(`${attentionRows.length} 项需处理`);
          if (noticeRows.length > 0) parts.push(`${noticeRows.length} 项仍有附属数据`);
          {
            const repairedCount = presentedRows.filter((row) => row.view.bucket === "repaired").length;
            parts.push(
              repairedCount > 0
                ? `已修复 ${repairedCount} 项，跳过 ${skippedRows.length} 项未执行，请查看原因`
                : `${skippedRows.length} 项已跳过，未执行不可逆操作，请查看原因`,
            );
          }
          toast.show(parts.join("，"), { variant: "info" });
        } else if (attentionRows.length > 0 && noticeRows.length > 0) {
          toast.show(`${attentionRows.length} 项需处理，${noticeRows.length} 项仍有附属数据`, { variant: "info" });
        } else if (attentionRows.length > 0) {
          toast.show(`${attentionRows.length} 项需处理，请查看原因与残留位置`, { variant: "info" });
        } else if (noticeRows.length > 0) {
          toast.show(`修复完成，${noticeRows.length} 项仍有附属数据`, { variant: "info" });
        } else {
          toast.show("修复完成", { variant: "success" });
        }
      }
      // Fix-ASC-Polish §4: a wrench-triggered hard-delete preview (pendingCategory)
      // stays silent on success — 0 targets shows ONE "没有需要清理的项目" toast,
      // >0 targets silently opens the confirmation card (no extra preview toast).
      if (snapshot.status === "completed" && snapshot.dryRun && pendingCategory) {
        const plannedRows = rows.filter((result) => result.status === "planned");
        const targets = plannedRows.map((result) => result.targetId);
        if (plannedRows.length === 0) {
          toast.show("没有需要清理的项目", { variant: "success" });
        } else if (pendingCategory === "uncleanedNativeResiduals") {
          // 229-5: persisted residuals are confirmed by recordId + generation.
          // A preview without valid refs (older server) is never confirmed with
          // agentId/fingerprints: refuse and ask for a refresh/re-preview.
          const residualRefs = collectPlannedResidualRefs(rows);
          if (residualRefs === null || residualRefs.length === 0) {
            toast.error("确认缺少记录引用，未执行；请刷新页面或升级插件后重新预览");
          } else {
            setHardConfirm({ category: pendingCategory, targets, residualRefs });
          }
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
    // 229-5: classify through the receipt-aware mapper. not_found stays
    // neutral (never "已清理"), needs_attention is surfaced as 需处理, and a
    // deletion that left ancillary data says so in the toast (the persistent
    // notice card in ArchivedList carries the details).
    const presentedRows = rows.map((result) => ({ result, view: presentCleanupResult(result) }));
    const failures = presentedRows.filter((row) => row.view.tone === "failure");
    // R137 / ASC-1: provider data is already permanently gone; these rows must
    // drive an honest toast even when the task itself ended cancelled or failed.
    const partialRows = presentedRows.filter((row) => row.view.partialDeletion);
    const attentionRows = presentedRows.filter((row) => row.view.tone === "attention");
    const deletedCount = presentedRows.filter((row) => row.view.tone === "success").length;
    const notFoundCount = presentedRows.filter((row) => row.view.status === "not_found").length;
    const noticeCount = presentedRows.filter((row) => row.view.notice !== null).length;
    if (snapshot.status === "failed" && partialRows.length === 0) {
      toast.error(snapshot.error ?? "清理失败");
    } else if (partialRows.length > 0) {
      let message =
        partialRows.length === 1
          ? partialRows[0]?.view.detail?.split("\n")[0] ?? "原生数据已永久删除，Paseo 记录保留，重试仅完成剩余收尾"
          : `原生数据已永久删除 ${partialRows.length} 项，Paseo 记录保留，重试仅完成剩余收尾`;
      if (remaining.length > 0) {
        message += `；另有 ${remaining.length} 项未处理，可继续清理`;
      }
      toast.error(message);
    } else if (failures.length > 0) {
      toast.error(failures[0]?.view.detail?.split("\n")[0] ?? "部分会话删除失败");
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
    } else if (rows.length === 0) {
      toast.show("已删除已归档会话", { variant: "success" });
    } else if (noticeCount > 0 && attentionRows.length > 0) {
      toast.show(
        `${deletedCount > 0 ? `已删除 ${deletedCount} 项` : "未删除会话"}，${noticeCount} 项仍有附属数据，${attentionRows.length} 项需处理`,
        { variant: "info" },
      );
    } else if (noticeCount > 0) {
      toast.show(
        `${deletedCount > 0 ? `已删除已归档会话，${noticeCount} 项仍有附属数据` : `${noticeCount} 项仍有附属数据`}${
          notFoundCount > 0 ? `；${notFoundCount} 项记录已不存在，未执行删除` : ""
        }`,
        { variant: "info" },
      );
    } else if (attentionRows.length > 0) {
      toast.show(
        `${deletedCount > 0 ? `已删除 ${deletedCount} 项，` : ""}${attentionRows.length} 项需处理，请查看原因与残留位置`,
        { variant: "info" },
      );
    } else if (notFoundCount === rows.length) {
      toast.show(`未找到对应记录（${notFoundCount} 项已不存在），未执行删除`, { variant: "info" });
    } else if (notFoundCount > 0) {
      toast.show(`已删除 ${deletedCount} 项，另有 ${notFoundCount} 项记录已不存在，未执行删除`, {
        variant: "success",
      });
    } else if (deletedCount === rows.length) {
      toast.show("已删除已归档会话", { variant: "success" });
    } else {
      toast.show(`未删除任何会话（${rows.length - deletedCount} 项未处理），请查看结果`, { variant: "info" });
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

      {recoveredCleanup ? (
        <SettingsCard>
          <SettingsRow
            testID="archived-cleanup-recovery"
            label={`上次清理被中断（已处理 ${recoveredCleanup.knownProgress.processed} / ${recoveredCleanup.knownProgress.total} 项）`}
            hint={`只读恢复与对账：不会自动删除任何数据。${recoveredCleanup.warnings.length > 0 ? `告警 ${recoveredCleanup.warnings.length} 条，请查看结果后重新发起清理。` : "请核对各项真实状态后，再决定是否重新发起清理。"}`}
          />
          {recoveredCleanup.targets.map((target, index) => (
            <SettingsRow
              key={`${target.agentId}-${index}`}
              testID={`archived-cleanup-recovery-target-${index}`}
              label={`${target.provider ?? "Provider"} · ${target.agentId} · ${
                target.assessment === "completed"
                  ? "已完成"
                  : target.assessment === "partial_deletion"
                    ? "部分删除"
                    : target.assessment === "native_present"
                      ? "原生数据仍在"
                      : target.assessment === "not_started"
                        ? "尚未开始"
                        : target.assessment === "no_native_persistence"
                          ? "无原生持久化（未发生部分删除）"
                          : target.assessment === "native_deletion_unconfirmed"
                            ? "未确认原生删除（不属于部分删除）"
                            : target.assessment === "paseo_missing_native_present"
                              ? "Paseo 记录缺失但原生数据仍在"
                              : "状态未知"
              }`}
              hint={target.detail}
              error={null}
            />
          ))}
        </SettingsCard>
      ) : null}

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
        residuals={audit?.uncleanedNativeResiduals ?? []}
        recheckingKey={recheckingKey}
        onRecheckResidual={recheckResidualRecord}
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
