/**
 * Archived-session cleanup settings screen (v0.6.0).
 *
 * Orchestrator: owns the state and the RPC flows, renders the host card, the
 * consistency audit section and the archived list section. The former restore
 * (unarchive) flow was removed by decision — this plugin only deletes and
 * archives; Paseo core owns unarchiving.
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
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  listArchivedSessions,
  type ArchivedSessionItem,
  type AuditCategory,
  type CleanupResult,
  type ConsistencyAuditReport,
  type RepairResult,
} from "../shared/contracts";
import { PLUGIN_VERSION } from "../shared/version";
import { ArchivedList } from "./archived-list";
import { AuditSection, type AuditSectionStyles, type HardDeleteConfirm } from "./audit-section";
import { callInBatches, CLIENT_BATCH_SIZE, submitInBatches } from "./batch";

export { CLIENT_BATCH_SIZE } from "./batch";

/** testID of the screen's root container (the host owns scrolling). */
export const SCREEN_CONTENT_TEST_ID = "archived-session-content";

/** Debounce window for subscription-triggered reloads. */
export const REFRESH_DEBOUNCE_MS = 150;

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
  const cleanup = useRpc(cleanupArchivedSessions);
  const auditRpc = useRpc(consistencyAuditRpc);
  const repairRpc = useRpc(consistencyRepairRpc);
  const paseo = usePaseo();
  const toast = useToast();
  const [items, setItems] = useState<ArchivedSessionItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<CleanupResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | "batch" | null>(null);
  const [audit, setAudit] = useState<ConsistencyAuditReport | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [repairBusyKey, setRepairBusyKey] = useState<string | null>(null);
  const [repairResults, setRepairResults] = useState<RepairResult[]>([]);
  const [repairResultsExpanded, setRepairResultsExpanded] = useState(false);
  const [hardConfirm, setHardConfirm] = useState<HardDeleteConfirm | null>(null);
  /** A2-4.2: live batch progress ("正在清理 25 / 120…") while a run is busy. */
  const [batchProgress, setBatchProgress] = useState<{
    processed: number;
    total: number;
  } | null>(null);
  /** A2-4.2: ids left unprocessed by a server budget truncation (continuable). */
  const [remainingCleanupIds, setRemainingCleanupIds] = useState<string[]>([]);
  const loadGeneration = useRef(0);

  const load = useCallback(async (showLoading = true) => {
    const generation = ++loadGeneration.current;
    if (showLoading) setLoading(true);
    try {
      const response = await list({});
      if (generation !== loadGeneration.current) return;
      setItems(response.items);
      setSelected((current) => {
        const available = new Set(response.items.map((item) => item.agentId));
        return new Set([...current].filter((id) => available.has(id)));
      });
    } catch (error) {
      if (generation !== loadGeneration.current) return;
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation === loadGeneration.current && showLoading) setLoading(false);
    }
  }, [list, toast]);

  useEffect(() => {
    void load();
  }, [load]);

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
        releaseSubscription = () => void subscription.release();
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
          console.error("Archived session observation failed", error);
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

  const runCleanup = useCallback(
    async (agentIds: string[]) => {
      if (agentIds.length === 0) return;
      setBusy(true);
      setRemainingCleanupIds([]);
      setBatchProgress({ processed: 0, total: agentIds.length });
      try {
        const { results, remainingIds } = await callInBatches<CleanupResult>(cleanup, agentIds, (processed, total) =>
          setBatchProgress({ processed, total }),
        );
        setResults(results);
        // L7: not_found is the idempotent "already cleaned by another client"
        // outcome, NOT a deletion failure — never toast it as one.
        const failures = results.filter(
          (result) => result.status !== "deleted" && result.status !== "not_found",
        );
        const notFoundCount = results.filter((result) => result.status === "not_found").length;
        if (failures.length > 0) {
          toast.error(failures[0]?.error ?? "部分会话删除失败");
        } else if (remainingIds.length > 0) {
          // A2-4.2: a budget truncation is a partial success, not a failure.
          toast.show(
            `已清理 ${results.length} 项，剩余 ${remainingIds.length} 项未处理，可继续清理`,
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
        if (remainingIds.length > 0) {
          // Keep the unprocessed remainder selected and offer a continue.
          setRemainingCleanupIds(remainingIds);
          setSelected(new Set(remainingIds));
        } else {
          setSelected(new Set());
        }
        setConfirming(null);
        await load();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
        setBatchProgress(null);
      }
    },
    [cleanup, load, toast],
  );

  const runAudit = useCallback(
    async (preserveRepairResults = false) => {
      setAuditBusy(true);
      try {
        const report = await auditRpc({});
        setAudit(report);
        if (!preserveRepairResults) {
          setRepairResults([]);
          setRepairResultsExpanded(false);
        }
        setHardConfirm(null);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setAuditBusy(false);
      }
    },
    [auditRpc, toast],
  );

  const runRepair = useCallback(
    async (category: AuditCategory, dryRun: boolean) => {
      const busyKey = `${category}:${dryRun ? "dry" : "fix"}`;
      setRepairBusyKey(busyKey);
      try {
        const response = await repairRpc({ categories: [category], dryRun });
        setRepairResults(response.results);
        setRepairResultsExpanded(false);
        if (dryRun) {
          toast.show(`干跑预览：${response.results.length} 项计划动作`, { variant: "success" });
        } else {
          const failures = response.results.filter((result) => result.status === "failed");
          if (failures.length > 0) {
            toast.error(failures[0]?.error ?? "部分修复失败");
          } else {
            toast.show("修复完成", { variant: "success" });
          }
          await runAudit(true);
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setRepairBusyKey(null);
      }
    },
    [repairRpc, runAudit, toast],
  );

  /**
   * P4: hard-delete categories never execute directly. The wrench button
   * first runs a dry-run preview, then opens a confirmation block listing
   * the planned targets; only the user's explicit confirm submits
   * `dryRun: false` with the previewed targetIds as `confirmTargetIds`.
   */
  const startHardRepair = useCallback(
    async (category: AuditCategory) => {
      setRepairBusyKey(`${category}:fix`);
      try {
        const response = await repairRpc({ categories: [category], dryRun: true });
        const targets = response.results
          .filter((result) => result.status === "planned")
          .map((result) => result.targetId);
        setRepairResults(response.results);
        setRepairResultsExpanded(false);
        if (targets.length === 0) {
          toast.show("没有需要清理的项目", { variant: "success" });
          return;
        }
        setHardConfirm({ category, targets });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setRepairBusyKey(null);
      }
    },
    [repairRpc, toast],
  );

  /**
   * Hard-delete confirmation submits the previewed targets in bounded serial
   * batches (the repair RPC caps `confirmTargetIds` at MAX_BATCH_SIZE=200 and
   * one shared time budget): a preview larger than one batch must never be
   * sent as a single oversized call. All batch results are aggregated and
   * rendered once; a mid-run failure still surfaces the batches that already
   * applied server-side, then re-audits so the remainder stays visible.
   */
  const confirmHardRepair = useCallback(async () => {
    if (!hardConfirm) return;
    const { category, targets } = hardConfirm;
    setRepairBusyKey(`${category}:fix`);
    const applied: RepairResult[] = [];
    try {
      const results = await submitInBatches<RepairResult>(
        (batch) =>
          repairRpc({
            categories: [category],
            dryRun: false,
            confirmTargetIds: batch,
          }),
        targets,
        (batchResults) => applied.push(...batchResults),
        CLIENT_BATCH_SIZE,
        // A2-ASC-1: the repair RPC answers with the FULL category snapshot (this
        // batch's targets repaired/failed, every other target "Not in
        // confirmTargetIds; skipped"). Keep only this batch's targets so the
        // aggregated summary is exactly N results and `applied` never carries
        // other batches' spurious skipped rows on a mid-run failure.
        (result) => result.targetId,
      );
      setHardConfirm(null);
      setRepairResults(results);
      setRepairResultsExpanded(false);
      const failures = results.filter((result) => result.status === "failed");
      if (failures.length > 0) {
        toast.error(failures[0]?.error ?? "部分修复失败");
      } else {
        toast.show("修复完成", { variant: "success" });
      }
      await runAudit(true);
    } catch (error) {
      if (applied.length > 0) {
        setHardConfirm(null);
        setRepairResults(applied);
        setRepairResultsExpanded(false);
        await runAudit(true);
      }
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setRepairBusyKey(null);
    }
  }, [hardConfirm, repairRpc, runAudit, toast]);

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
        onRunAudit={() => void runAudit()}
        onRunRepair={(category, dryRun) => void runRepair(category, dryRun)}
        onStartHardRepair={(category) => void startHardRepair(category)}
        onConfirmHardRepair={() => void confirmHardRepair()}
        onCancelHardRepair={() => setHardConfirm(null)}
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
        remainingCleanupIds={remainingCleanupIds}
        onToggle={toggle}
        onToggleAll={toggleAll}
        onRefresh={() => void load()}
        onAskBatchDelete={() => setConfirming("batch")}
        onCancelConfirm={() => setConfirming(null)}
        onConfirmBatchDelete={() => void runCleanup([...selected])}
        onAskItemDelete={(agentId) => setConfirming(agentId)}
        onConfirmItemDelete={(agentId) => void runCleanup([agentId])}
        onContinue={() => void runCleanup(remainingCleanupIds)}
      />
    </View>
  );
}
