import {
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";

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
  unarchiveArchivedSessions,
  type UnarchiveResult,
} from "../shared/contracts";
import { PLUGIN_VERSION } from "../shared/version";

/**
 * A2-4.2: the client submits safe SMALL batches (the server keeps its hard
 * MAX_BATCH_SIZE=200 input cap). Each RPC is additionally bounded by the
 * server's total time budget; a truncated response stops the run and hands
 * the never-started ids back to the user as a continuable remainder.
 */
export const CLIENT_BATCH_SIZE = 25;

/**
 * P2-C + A2-4.2: submit a long selection as successive bounded batches so no
 * single RPC exceeds the server's per-call cap or its time budget. Results are
 * aggregated in selection order. When a batch reports `truncated`, no further
 * batches are started: the server's remainingIds plus every never-sent id
 * become the remainder (order preserved, disjoint by construction). A batch
 * failure propagates to the caller's error handling (the daemon already
 * applied earlier batches; the subsequent reload reflects the real state).
 */
async function callInBatches<TResult>(
  rpc: (input: { agentIds: string[] }) => Promise<{
    results: TResult[];
    truncated?: boolean;
    remainingIds?: string[];
  }>,
  agentIds: string[],
  onProgress?: (processed: number, total: number) => void,
): Promise<{ results: TResult[]; remainingIds: string[] }> {
  const results: TResult[] = [];
  const total = agentIds.length;
  for (let start = 0; start < total; start += CLIENT_BATCH_SIZE) {
    const batch = agentIds.slice(start, start + CLIENT_BATCH_SIZE);
    const response = await rpc({ agentIds: batch });
    results.push(...response.results);
    onProgress?.(results.length, total);
    if (response.truncated) {
      const remainingIds = [
        ...(response.remainingIds ?? []),
        ...agentIds.slice(start + CLIENT_BATCH_SIZE),
      ];
      return { results, remainingIds };
    }
  }
  return { results, remainingIds: [] };
}

const AUDIT_CATEGORIES: readonly AuditCategory[] = [
  "orphanWorkspaceAgents",
  "crossHostOrphanChildren",
  "ephemeralOrphans",
  "uncleanedNativeResiduals",
];

const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  orphanWorkspaceAgents: "工作区孤儿会话",
  crossHostOrphanChildren: "跨主机孤儿子会话",
  ephemeralOrphans: "临时空壳孤儿",
  uncleanedNativeResiduals: "待清理原生残余",
};

const AUDIT_CATEGORY_HINTS: Record<AuditCategory, string> = {
  orphanWorkspaceAgents: "属于已归档或不存在工作区的未归档会话",
  crossHostOrphanChildren:
    "父会话在其他主机已归档或不存在、本机仍未归档的子会话；父主机未登记/离线/查询失败时标为未核实，不可修复",
  ephemeralOrphans: "各家 Provider 明确可识别的无归属空壳垃圾",
  uncleanedNativeResiduals: "Paseo 记录已被外部删除、底层原生会话尚未清理的残余",
};

/** Irreversible categories: repair requires preview + explicit confirmation. */
const HARD_DELETE_CATEGORIES: ReadonlySet<AuditCategory> = new Set([
  "ephemeralOrphans",
  "uncleanedNativeResiduals",
]);

/** Chinese labels for the stable server-side cleanup statuses. */
const CLEANUP_STATUS_LABELS: Record<CleanupResult["status"], string> = {
  deleted: "已删除",
  not_found: "未找到",
  not_archived: "未归档",
  provider_unsupported: "Provider 不支持",
  provider_shared: "Provider 会话被其他会话共享",
  provider_failed: "Provider 删除失败",
  paseo_failed: "Paseo 记录删除失败",
};

/** Chinese labels for the stable server-side repair statuses. */
const REPAIR_STATUS_LABELS: Record<RepairResult["status"], string> = {
  planned: "计划",
  repaired: "已修复",
  skipped: "跳过",
  failed: "失败",
};

/** Non-failed repair results shown before the user expands the full list. */
const REPAIR_RESULT_PREVIEW_LIMIT = 5;

export function ArchivedCleanupScreen({
  theme,
  layout,
  host,
  navigation,
}: PluginSurfaceProps) {
  const list = useRpc(listArchivedSessions);
  const cleanup = useRpc(cleanupArchivedSessions);
  const unarchive = useRpc(unarchiveArchivedSessions);
  const auditRpc = useRpc(consistencyAuditRpc);
  const repairRpc = useRpc(consistencyRepairRpc);
  const paseo = usePaseo();
  const toast = useToast();
  const [items, setItems] = useState<ArchivedSessionItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<CleanupResult[]>([]);
  const [unarchiveResults, setUnarchiveResults] = useState<UnarchiveResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | "batch" | null>(null);
  const [audit, setAudit] = useState<ConsistencyAuditReport | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [repairBusyKey, setRepairBusyKey] = useState<string | null>(null);
  const [repairResults, setRepairResults] = useState<RepairResult[]>([]);
  const [repairResultsExpanded, setRepairResultsExpanded] = useState(false);
  const [hardConfirm, setHardConfirm] = useState<{
    category: AuditCategory;
    targets: string[];
  } | null>(null);
  /** A2-4.2: live batch progress ("正在清理 25 / 120…") while a run is busy. */
  const [batchProgress, setBatchProgress] = useState<{
    action: "cleanup" | "unarchive";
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
      setUnarchiveResults([]);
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

  useEffect(() => {
    const lifetime = new AbortController();
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let receivedSnapshot = false;
    let releaseSubscription = () => {};
    const refresh = () => {
      if (lifetime.signal.aborted) return;
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void load(false);
      }, 150);
    };

    void paseo.agents
      .list({
        filter: { includeArchived: true },
        subscribe: {},
        signal: lifetime.signal,
      })
      .then(({ subscription }) => {
        releaseSubscription = () => void subscription.release();
        subscription.subscribe({
          snapshot: () => {
            if (receivedSnapshot) refresh();
            receivedSnapshot = true;
          },
          update: refresh,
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

  const styles = useMemo(
    () => ({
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
      iconButtonPressed: {
        opacity: 0.7,
      },
      // U1/§3.1: body action row — wraps on narrow screens, buttons never shrink.
      actionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 6,
        padding: 8,
      },
      headerIconButton: {
        width: layout.compact ? 36 : 32,
        height: layout.compact ? 36 : 32,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      screen: {
        flex: 1,
        minHeight: 0,
      },
      screenContent: {
        flexGrow: 1,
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

  const allSelected = items.length > 0 && selected.size === items.length;
  const someSelected = selected.size > 0 && !allSelected;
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
      setBatchProgress({ action: "cleanup", processed: 0, total: agentIds.length });
      try {
        const { results, remainingIds } = await callInBatches(cleanup, agentIds, (processed, total) =>
          setBatchProgress({ action: "cleanup", processed, total }),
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

  const resultByAgentId = useMemo(
    () => new Map(results.map((result) => [result.agentId, result])),
    [results],
  );

  const unarchiveResultByAgentId = useMemo(
    () => new Map(unarchiveResults.map((result) => [result.agentId, result])),
    [unarchiveResults],
  );

  const runUnarchive = useCallback(
    async (agentIds: string[], options?: { openAfter?: boolean }) => {
      if (agentIds.length === 0) return;
      setBusy(true);
      setBatchProgress({ action: "unarchive", processed: 0, total: agentIds.length });
      try {
        const { results } = await callInBatches(unarchive, agentIds, (processed, total) =>
          setBatchProgress({ action: "unarchive", processed, total }),
        );
        setUnarchiveResults(results);
        const failure = results.find((result) => result.status !== "unarchived");
        if (failure) {
          // A partial restore must never navigate away from the failure.
          toast.error(failure.error ?? "恢复归档会话失败");
          await load();
          return;
        }
        await load();
        let opened = false;
        if (
          options?.openAfter &&
          agentIds.length === 1 &&
          typeof navigation?.openAgent === "function"
        ) {
          try {
            // Never pass focusHost: keep the user's multi-host sidebar filters.
            navigation.openAgent({ agentId: agentIds[0]!, serverId: host.id });
            opened = true;
          } catch {
            // Opening is best-effort; the restore itself already succeeded.
          }
        }
        toast.show(opened ? "会话已恢复并打开" : "会话已恢复", { variant: "success" });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        // L8: earlier batches may already be restored server-side when a later
        // RPC fails mid-run; refresh so restored sessions never linger in the
        // archived list. load() catches its own errors and never rethrows.
        await load();
      } finally {
        setBusy(false);
        setBatchProgress(null);
      }
    },
    [host.id, load, navigation, toast, unarchive],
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

  const confirmHardRepair = useCallback(async () => {
    if (!hardConfirm) return;
    const { category, targets } = hardConfirm;
    setRepairBusyKey(`${category}:fix`);
    try {
      const response = await repairRpc({
        categories: [category],
        dryRun: false,
        confirmTargetIds: targets,
      });
      setHardConfirm(null);
      setRepairResults(response.results);
      setRepairResultsExpanded(false);
      const failures = response.results.filter((result) => result.status === "failed");
      if (failures.length > 0) {
        toast.error(failures[0]?.error ?? "部分修复失败");
      } else {
        toast.show("修复完成", { variant: "success" });
      }
      await runAudit(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setRepairBusyKey(null);
    }
  }, [hardConfirm, repairRpc, runAudit, toast]);

  const repairStatusCounts = useMemo(() => {
    const counts = { repaired: 0, planned: 0, skipped: 0, failed: 0 };
    for (const result of repairResults) counts[result.status] += 1;
    return counts;
  }, [repairResults]);

  const visibleRepairResults = useMemo(() => {
    const failed = repairResults.filter((result) => result.status === "failed");
    const others = repairResults.filter((result) => result.status !== "failed");
    return [
      ...failed,
      ...(repairResultsExpanded ? others : others.slice(0, REPAIR_RESULT_PREVIEW_LIMIT)),
    ];
  }, [repairResults, repairResultsExpanded]);

  const nonFailedRepairCount = repairResults.length - repairStatusCounts.failed;
  const hiddenRepairResultCount = repairResultsExpanded
    ? 0
    : Math.max(0, nonFailedRepairCount - REPAIR_RESULT_PREVIEW_LIMIT);

  let sessionContent;
  if (loading) {
    sessionContent = (
      <SettingsCard>
        <SettingsRow label="正在加载已归档会话…">
          <ActivityIndicator color={theme.colors.accent} />
        </SettingsRow>
      </SettingsCard>
    );
  } else if (items.length === 0) {
    sessionContent = (
      <SettingsCard>
        <SettingsRow
          label="没有已归档会话"
          hint="先归档一个会话，再刷新此设置页。"
        />
      </SettingsCard>
    );
  } else {
    sessionContent = (
      <SettingsCard>
        {/* U2: the select-all control is a FULL SettingsRow directly inside the
            card; the checkbox lives in the row's controls slot (host-native
            label wrapping on compact screens), never in a custom View row. */}
        <SettingsRow
          label={allSelected ? "取消全选" : "全选"}
          hint={`已选择 ${selected.size} / ${items.length} 项`}
        >
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{
              checked: allSelected ? true : someSelected ? "mixed" : false,
            }}
            accessibilityLabel={allSelected ? "取消全选已归档会话" : "全选已归档会话"}
            disabled={busy}
            hitSlop={8}
            onPress={toggleAll}
            style={({ pressed }) => [
              styles.iconButton,
              pressed && styles.iconButtonPressed,
            ]}
          >
            <Icon
              name={allSelected ? "CheckSquare2" : someSelected ? "MinusSquare" : "Square"}
              size={layout.compact ? 22 : 20}
              color={
                allSelected || someSelected
                  ? theme.colors.accent
                  : theme.colors.foregroundMuted
              }
            />
          </Pressable>
        </SettingsRow>
        {items.flatMap((item) => {
          const result = resultByAgentId.get(item.agentId);
          const unarchiveResult = unarchiveResultByAgentId.get(item.agentId);
          const isConfirming = confirming === item.agentId;
          const rows = [
            // U2: each session is a FULL SettingsRow directly inside the card;
            // checkbox + restore + delete share the row's controls slot.
            <SettingsRow
              key={`session-${item.agentId}`}
              label={item.title?.trim() || item.agentId}
              hint={[item.provider, item.cwd, `归档于 ${item.archivedAt}`].join("\n")}
              error={
                result && result.status !== "deleted" && result.status !== "not_found"
                  ? result.error ?? CLEANUP_STATUS_LABELS[result.status]
                  : unarchiveResult?.status === "failed"
                    ? unarchiveResult.error ?? "恢复失败"
                    : null
              }
              testID={`archived-session-${item.agentId}`}
            >
              <View style={styles.controls}>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: selected.has(item.agentId) }}
                  accessibilityLabel={`选择 ${item.title?.trim() || item.agentId} 以清理`}
                  disabled={busy}
                  hitSlop={8}
                  onPress={() => toggle(item.agentId)}
                  style={({ pressed }) => [
                    styles.iconButton,
                    pressed && styles.iconButtonPressed,
                  ]}
                >
                  <Icon
                    name={selected.has(item.agentId) ? "CheckSquare2" : "Square"}
                    size={layout.compact ? 22 : 20}
                    color={
                      selected.has(item.agentId)
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    typeof navigation?.openAgent === "function"
                      ? `恢复并打开 ${item.title?.trim() || item.agentId}`
                      : `恢复 ${item.title?.trim() || item.agentId}`
                  }
                  disabled={busy}
                  hitSlop={8}
                  onPress={() => void runUnarchive([item.agentId], { openAfter: true })}
                  style={({ pressed }) => [
                    styles.iconButton,
                    pressed && styles.iconButtonPressed,
                  ]}
                >
                  <Icon
                    name="ArchiveRestore"
                    size={layout.compact ? 20 : 18}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`永久删除 ${item.title?.trim() || item.agentId}`}
                  disabled={busy}
                  hitSlop={8}
                  onPress={() => setConfirming(item.agentId)}
                  style={({ pressed }) => [
                    styles.iconButton,
                    pressed && styles.iconButtonPressed,
                  ]}
                >
                  <Icon
                    name="Trash2"
                    size={layout.compact ? 20 : 18}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>
              </View>
            </SettingsRow>,
          ];
          if (isConfirming) {
            rows.push(
              <SettingsAction
                key={`confirm-${item.agentId}`}
                label="确认永久删除"
                hint="将永久删除此 Provider 会话及其 Paseo 记录，工作目录会保留。"
                actionLabel="永久删除"
                onPress={() => void runCleanup([item.agentId])}
                disabled={busy}
              />,
              <SettingsAction
                key={`cancel-${item.agentId}`}
                label="保留此会话"
                actionLabel="取消"
                onPress={() => setConfirming(null)}
                disabled={busy}
              />,
            );
          }
          return rows;
        })}
      </SettingsCard>
    );
  }

  return (
    <ScrollView
      testID="archived-session-scroll"
      style={styles.screen}
      contentContainerStyle={styles.screenContent}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
    >
      <SettingsCard>
        <SettingsRow
          testID="archived-session-host"
          label={host.label || host.id}
          hint={`归档清理 v${PLUGIN_VERSION} · 仅显示和操作此主机的会话`}
        />
      </SettingsCard>
      <SettingsSection
        title="一致性体检"
        info="实时检查 Paseo 会话与底层 Provider 数据的一致性。干跑预览不改动任何数据；可逆类别可直接修复，硬删除类别必须先预览并二次确认，每次删除都会写入本地 audit-log.jsonl 审计日志。"
      >
        <SettingsCard>
          {/* U1: the audit action lives in the card body's FIRST action row,
              never in SettingsSection.trailing (heading-only slot). */}
          <View style={styles.actionRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="运行一致性体检"
              disabled={auditBusy || busy}
              hitSlop={8}
              onPress={() => void runAudit()}
              style={({ pressed }) => [
                styles.headerIconButton,
                pressed && styles.iconButtonPressed,
              ]}
            >
              <Icon
                name="Stethoscope"
                size={layout.compact ? 20 : 18}
                color={auditBusy || busy ? theme.colors.foregroundMuted : theme.colors.foreground}
              />
            </Pressable>
          </View>
          {audit === null ? (
            <SettingsRow
              testID="audit-empty"
              label={auditBusy ? "体检中…" : "尚未体检"}
              hint="点击上方体检按钮扫描四类一致性问题"
            >
              {auditBusy ? <ActivityIndicator color={theme.colors.accent} /> : null}
            </SettingsRow>
          ) : (
            AUDIT_CATEGORIES.map((category) => {
              const count = audit.counts[category];
              const dryKey = `${category}:dry`;
              const fixKey = `${category}:fix`;
              const categoryBusy = repairBusyKey === dryKey || repairBusyKey === fixKey;
              return (
                <SettingsRow
                  key={category}
                  testID={`audit-count-${category}`}
                  label={`${AUDIT_CATEGORY_LABELS[category]} (${count})`}
                  hint={AUDIT_CATEGORY_HINTS[category]}
                >
                  <View style={styles.controls}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`干跑预览${AUDIT_CATEGORY_LABELS[category]}`}
                      testID={`audit-dryrun-${category}`}
                      disabled={categoryBusy || auditBusy}
                      hitSlop={8}
                      onPress={() => void runRepair(category, true)}
                      style={({ pressed }) => [
                        styles.iconButton,
                        pressed && styles.iconButtonPressed,
                      ]}
                    >
                      <Icon
                        name="Eye"
                        size={layout.compact ? 20 : 18}
                        color={theme.colors.foregroundMuted}
                      />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`修复${AUDIT_CATEGORY_LABELS[category]}`}
                      testID={`audit-repair-${category}`}
                      disabled={count === 0 || categoryBusy || auditBusy}
                      hitSlop={8}
                      onPress={() =>
                        HARD_DELETE_CATEGORIES.has(category)
                          ? void startHardRepair(category)
                          : void runRepair(category, false)
                      }
                      style={({ pressed }) => [
                        styles.iconButton,
                        pressed && styles.iconButtonPressed,
                      ]}
                    >
                      <Icon
                        name="Wrench"
                        size={layout.compact ? 20 : 18}
                        color={
                          count > 0 && !categoryBusy
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted
                        }
                      />
                    </Pressable>
                  </View>
                </SettingsRow>
              );
            })
          )}
        </SettingsCard>
        {audit && audit.warnings.length > 0 ? (
          <SettingsCard>
            <SettingsRow
              testID="audit-warnings"
              label={`体检告警（${audit.warnings.length}）`}
              hint="以下读取或扫描异常可能使体检结果不完整，请先检查对应存储再决定修复。"
            />
            {audit.warnings.map((warning, index) => (
              <SettingsRow
                key={`warning-${index}`}
                testID={`audit-warning-${index}`}
                label={`告警 ${index + 1}`}
                error={warning}
              />
            ))}
          </SettingsCard>
        ) : null}
        {hardConfirm ? (
          <SettingsCard>
            <SettingsAction
              testID="hard-delete-confirm"
              label="确认永久删除"
              hint={`将永久删除 ${hardConfirm.targets.length} 项「${
                AUDIT_CATEGORY_LABELS[hardConfirm.category]
              }」，操作不可逆，并写入本地 audit-log.jsonl。目标：${hardConfirm.targets
                .slice(0, 5)
                .join("、")}${hardConfirm.targets.length > 5 ? " 等" : ""}`}
              actionLabel="确认删除"
              onPress={() => void confirmHardRepair()}
              disabled={repairBusyKey !== null || auditBusy}
            />
            <SettingsAction
              testID="hard-delete-cancel"
              label="保留这些项目"
              actionLabel="取消"
              onPress={() => setHardConfirm(null)}
              disabled={repairBusyKey !== null}
            />
          </SettingsCard>
        ) : null}
        {repairResults.length > 0 ? (
          <SettingsCard>
            <SettingsRow
              testID="repair-results-summary"
              label={`执行结果（共 ${repairResults.length} 项）`}
              hint={`已修复 ${repairStatusCounts.repaired} · 计划 ${repairStatusCounts.planned} · 跳过 ${repairStatusCounts.skipped} · 失败 ${repairStatusCounts.failed}`}
            />
            {visibleRepairResults.map((result, index) => (
              <SettingsRow
                key={`${result.category}-${result.targetId}-${index}`}
                testID={`repair-result-${index}`}
                label={`${result.targetId} · ${REPAIR_STATUS_LABELS[result.status]}`}
                hint={result.action}
                error={result.error}
              />
            ))}
            {nonFailedRepairCount > REPAIR_RESULT_PREVIEW_LIMIT ? (
              <SettingsAction
                testID="repair-results-toggle"
                label={
                  repairResultsExpanded
                    ? "明细已全部展开"
                    : `还有 ${hiddenRepairResultCount} 项明细未展开`
                }
                hint={
                  repairResultsExpanded
                    ? `共 ${repairResults.length} 项执行结果`
                    : `失败项始终展示，其余仅展示前 ${REPAIR_RESULT_PREVIEW_LIMIT} 项`
                }
                actionLabel={repairResultsExpanded ? "收起明细" : "展开全部"}
                onPress={() => setRepairResultsExpanded((current) => !current)}
              />
            ) : null}
            <SettingsAction
              testID="repair-results-clear"
              label="清空本次结果"
              actionLabel="清空"
              onPress={() => {
                setRepairResults([]);
                setRepairResultsExpanded(false);
              }}
            />
          </SettingsCard>
        ) : null}
      </SettingsSection>

      <SettingsSection
        title="已归档会话"
        info="先删除 Provider 的原始会话数据；Provider 删除失败时保留 Paseo 记录。工作目录永远不会被删除。"
      >
        {/* U1: refresh / batch-delete actions live in the section body's FIRST
            card action row, never in SettingsSection.trailing. */}
        <SettingsCard>
          <View style={styles.actionRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新已归档会话"
              disabled={loading || busy}
              hitSlop={8}
              onPress={() => void load()}
              style={({ pressed }) => [
                styles.headerIconButton,
                pressed && styles.iconButtonPressed,
              ]}
            >
              <Icon
                name="RefreshCw"
                size={layout.compact ? 20 : 18}
                color={loading || busy ? theme.colors.foregroundMuted : theme.colors.foreground}
              />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="永久删除已选会话"
              disabled={selected.size === 0 || busy}
              hitSlop={8}
              onPress={() => setConfirming("batch")}
              style={({ pressed }) => [
                styles.headerIconButton,
                pressed && styles.iconButtonPressed,
              ]}
            >
              <Icon
                name="Trash2"
                size={layout.compact ? 20 : 18}
                color={
                  selected.size > 0 && !busy
                    ? theme.colors.statusDanger
                    : theme.colors.foregroundMuted
                }
              />
            </Pressable>
          </View>
        </SettingsCard>

        {batchProgress ? (
          <SettingsCard>
            <SettingsRow
              testID="batch-progress"
              label={`${batchProgress.action === "cleanup" ? "正在清理" : "正在恢复"} ${batchProgress.processed} / ${batchProgress.total}…`}
              hint="小批次串行提交，服务端单批有总时长预算保护"
            >
              <ActivityIndicator color={theme.colors.accent} />
            </SettingsRow>
          </SettingsCard>
        ) : null}

        {remainingCleanupIds.length > 0 ? (
          <SettingsCard>
            <SettingsAction
              testID="cleanup-remaining"
              label={`继续清理剩余 ${remainingCleanupIds.length} 项`}
              hint="服务端单次清理时间预算已用尽，这些会话尚未处理（已保持选中）；结果列表仅包含已完成部分，可继续清理。"
              actionLabel="继续清理"
              onPress={() => void runCleanup(remainingCleanupIds)}
              disabled={busy}
            />
          </SettingsCard>
        ) : null}

        {confirming === "batch" ? (
          <SettingsCard>
            <SettingsAction
              label="确认批量删除"
              hint={`将永久删除已选择的 ${selected.size} 个会话。`}
              actionLabel="永久删除"
              onPress={() => void runCleanup([...selected])}
              disabled={busy}
            />
            <SettingsAction
              label="保留已选择的会话"
              actionLabel="取消"
              onPress={() => setConfirming(null)}
              disabled={busy}
            />
          </SettingsCard>
        ) : null}

        {sessionContent}
      </SettingsSection>
    </ScrollView>
  );
}
