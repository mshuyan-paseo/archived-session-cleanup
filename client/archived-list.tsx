/**
 * Archived session list section (v0.6.0 split of the former 991-line screen).
 *
 * Pure presentation of the host's archived sessions: select-all, per-session
 * checkbox + permanent delete, the batch confirmation, live batch progress and
 * the budget-truncation continuation banner. The restore (unarchive) action
 * was removed in v0.6.0 — Paseo core owns unarchiving.
 */

import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ActivityIndicator, Pressable, View } from "react-native";

import type { ArchivedSessionItem, CleanupResult } from "../shared/contracts";
import type { AuditSectionStyles } from "./audit-section";
import { formatNoticeText, presentCleanupResult } from "./outcome";

export interface ArchivedListProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  styles: AuditSectionStyles;
  items: ArchivedSessionItem[];
  selected: ReadonlySet<string>;
  results: CleanupResult[];
  loading: boolean;
  busy: boolean;
  /** The agent id being confirmed for deletion, or "batch" for the selection. */
  confirming: string | "batch" | null;
  /**
   * Fix-ASC-Timeout: live progress of the background cleanup task — exact
   * processed/total plus the succeeded/skipped/failed counters.
   */
  batchProgress: {
    processed: number;
    total: number;
    succeeded?: number;
    skipped?: number;
    failed?: number;
  } | null;
  /** The running cleanup task already has a pending cancel request. */
  cleanupCancelRequested?: boolean;
  /** A2-4.2: ids left unprocessed by a cancel/failure (continuable). */
  remainingCleanupIds: string[];
  onToggle: (agentId: string) => void;
  onToggleAll: () => void;
  onRefresh: () => void;
  onAskBatchDelete: () => void;
  onCancelConfirm: () => void;
  onConfirmBatchDelete: () => void;
  /** The per-session trash icon: opens the inline confirmation for that id. */
  onAskItemDelete: (agentId: string) => void;
  /** The inline confirmation's "永久删除" action for one session. */
  onConfirmItemDelete: (agentId: string) => void;
  /** Fix-ASC-Timeout: cooperatively cancel the running cleanup task. */
  onCancelCleanup?: () => void;
  onContinue: () => void;
}

export function ArchivedList({
  theme,
  layout,
  styles,
  items,
  selected,
  results,
  loading,
  busy,
  confirming,
  batchProgress,
  cleanupCancelRequested,
  remainingCleanupIds,
  onToggle,
  onToggleAll,
  onRefresh,
  onAskBatchDelete,
  onCancelConfirm,
  onConfirmBatchDelete,
  onAskItemDelete,
  onConfirmItemDelete,
  onCancelCleanup,
  onContinue,
}: ArchivedListProps) {
  const allSelected = items.length > 0 && selected.size === items.length;
  const someSelected = selected.size > 0 && !allSelected;
  const resultByAgentId = new Map(results.map((result) => [result.agentId, result]));
  // 229-5: "会话已删除，仍有附属数据" must stay visible after the deleted row
  // disappears from the refreshed list, so notices are rendered in their own
  // card derived from the terminal cleanup results.
  const notices = results.flatMap((result, index) => {
    const notice = presentCleanupResult(result).notice;
    return notice ? [{ key: `${result.agentId}-${index}`, notice }] : [];
  });
  // R137 / ASC-1: native data already permanently deleted while the Paseo
  // record remained (finish cancelled / refused / failed). Kept in its own
  // persistent card so the irreversible fact is never hidden by a refresh.
  const partialRows = results.flatMap((result, index) => {
    const view = presentCleanupResult(result);
    return view.partialDeletion
      ? [{ key: `${result.agentId}-${index}`, result, view }]
      : [];
  });
  const iconSize = layout.compact ? 20 : 18;
  const checkSize = layout.compact ? 22 : 20;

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
            onPress={onToggleAll}
            style={({ pressed }) => [
              styles.iconButton,
              pressed && styles.iconButtonPressed,
            ]}
          >
            <Icon
              name={allSelected ? "CheckSquare2" : someSelected ? "MinusSquare" : "Square"}
              size={checkSize}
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
          const outcome = result ? presentCleanupResult(result) : null;
          const isConfirming = confirming === item.agentId;
          const label = item.title?.trim() || item.agentId;
          const rows = [
            // U2: each session is a FULL SettingsRow directly inside the card;
            // checkbox + delete share the row's controls slot.
            <SettingsRow
              key={`session-${item.agentId}`}
              label={label}
              hint={[item.provider, item.cwd, `归档于 ${item.archivedAt}`].join("\n")}
              error={
                outcome && outcome.tone !== "success" && outcome.status !== "not_found"
                  ? outcome.partialDeletion
                    ? `部分删除：${outcome.detail ?? outcome.label}`
                    : outcome.tone === "attention"
                    ? `需处理：${outcome.detail ?? outcome.label}`
                    : outcome.detail ?? outcome.label
                  : null
              }
              testID={`archived-session-${item.agentId}`}
            >
              <View style={styles.controls}>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: selected.has(item.agentId) }}
                  accessibilityLabel={`选择 ${label} 以清理`}
                  disabled={busy}
                  hitSlop={8}
                  onPress={() => onToggle(item.agentId)}
                  style={({ pressed }) => [
                    styles.iconButton,
                    pressed && styles.iconButtonPressed,
                  ]}
                >
                  <Icon
                    name={selected.has(item.agentId) ? "CheckSquare2" : "Square"}
                    size={checkSize}
                    color={
                      selected.has(item.agentId)
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`永久删除 ${label}`}
                  disabled={busy}
                  hitSlop={8}
                  onPress={() => onAskItemDelete(item.agentId)}
                  style={({ pressed }) => [
                    styles.iconButton,
                    pressed && styles.iconButtonPressed,
                  ]}
                >
                  <Icon
                    name="Trash2"
                    size={iconSize}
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
                onPress={() => onConfirmItemDelete(item.agentId)}
                disabled={busy}
              />,
              <SettingsAction
                key={`cancel-${item.agentId}`}
                label="保留此会话"
                actionLabel="取消"
                onPress={onCancelConfirm}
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
            onPress={onRefresh}
            style={({ pressed }) => [
              styles.headerIconButton,
              pressed && styles.iconButtonPressed,
            ]}
          >
            <Icon
              name="RefreshCw"
              size={iconSize}
              color={loading || busy ? theme.colors.foregroundMuted : theme.colors.foreground}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="永久删除已选会话"
            disabled={selected.size === 0 || busy}
            hitSlop={8}
            onPress={onAskBatchDelete}
            style={({ pressed }) => [
              styles.headerIconButton,
              pressed && styles.iconButtonPressed,
            ]}
          >
            <Icon
              name="Trash2"
              size={iconSize}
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
            label={`正在清理 ${batchProgress.processed} / ${batchProgress.total}…`}
            hint={`服务端后台任务逐项执行并即时写入审计日志 · 成功 ${batchProgress.succeeded ?? 0} · 跳过 ${batchProgress.skipped ?? 0} · 失败 ${batchProgress.failed ?? 0}`}
          >
            <ActivityIndicator color={theme.colors.accent} />
          </SettingsRow>
          {onCancelCleanup ? (
            <SettingsAction
              testID="cleanup-operation-cancel"
              label={cleanupCancelRequested ? "正在取消…" : "取消清理任务"}
              hint="协作式取消：当前会话干净收尾，其余会话不再处理，已完成部分保留"
              actionLabel={cleanupCancelRequested ? "正在取消…" : "取消"}
              onPress={onCancelCleanup}
              disabled={cleanupCancelRequested}
            />
          ) : null}
        </SettingsCard>
      ) : null}

      {remainingCleanupIds.length > 0 ? (
        <SettingsCard>
          <SettingsAction
            testID="cleanup-remaining"
            label={`继续清理剩余 ${remainingCleanupIds.length} 项`}
            hint="任务已取消或中断，这些会话尚未处理（已保持选中）；结果列表仅包含已完成部分，可继续清理。"
            actionLabel="继续清理"
            onPress={onContinue}
            disabled={busy}
          />
        </SettingsCard>
      ) : null}

      {notices.length > 0 ? (
        <SettingsCard>
          <SettingsRow
            testID="cleanup-notices"
            label={`清理结果提示（${notices.length}）`}
            hint="以下会话已删除，但底层仍有附属数据；附属数据不会自动删除。"
          />
          {notices.map((entry, index) => (
            <SettingsRow
              key={entry.key}
              testID={`cleanup-notice-${index}`}
              label={entry.notice.message}
              hint={formatNoticeText(entry.notice).split("\n").slice(1).join("\n")}
              error={null}
            />
          ))}
        </SettingsCard>
      ) : null}

      {partialRows.length > 0 ? (
        <SettingsCard>
          <SettingsRow
            testID="cleanup-partial-notices"
            label={`部分删除提示（${partialRows.length}）`}
            hint="原生数据已永久删除且不可恢复；Paseo 记录仍在，重试只会继续完成剩余收尾。"
          />
          {partialRows.map((entry, index) => (
            <SettingsRow
              key={entry.key}
              testID={`cleanup-partial-${index}`}
              label={`${entry.result.provider ?? "Provider"} · ${entry.result.agentId}`}
              hint={entry.view.detail ?? entry.view.label}
              error={null}
            />
          ))}
        </SettingsCard>
      ) : null}

      {confirming === "batch" ? (
        <SettingsCard>
          <SettingsAction
            label="确认批量删除"
            hint={`将永久删除已选择的 ${selected.size} 个会话。`}
            actionLabel="永久删除"
            onPress={onConfirmBatchDelete}
            disabled={busy}
          />
          <SettingsAction
            label="保留已选择的会话"
            actionLabel="取消"
            onPress={onCancelConfirm}
            disabled={busy}
          />
        </SettingsCard>
      ) : null}

      {sessionContent}
    </SettingsSection>
  );
}
