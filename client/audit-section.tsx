/**
 * Consistency audit section (v0.6.0 split of the former 991-line screen).
 *
 * Pure presentation: every action is a callback owned by the cleanup screen.
 * The four categories keep their stable testIDs (`audit-count-*`,
 * `audit-dryrun-*`, `audit-repair-*`); irreversible categories always go
 * through the preview + explicit confirmation flow (P4).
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

import type {
  AuditCategory,
  ConsistencyAuditReport,
  OperationSnapshot,
  RepairResult,
  ResidualRef,
  ResidualGeneration,
  UncleanedNativeResidual,
} from "../shared/contracts";
import { isResidualRef } from "../shared/contracts";
import {
  formatNeedsAttentionDetail,
  formatNoticeText,
  formatResidueLines,
  presentRepairResult,
  residualRefKey,
} from "./outcome";

export const AUDIT_CATEGORIES: readonly AuditCategory[] = [
  "orphanWorkspaceAgents",
  "crossHostOrphanChildren",
  "ephemeralOrphans",
  "uncleanedNativeResiduals",
];

export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  orphanWorkspaceAgents: "工作区孤儿会话",
  crossHostOrphanChildren: "跨主机孤儿子会话",
  ephemeralOrphans: "临时空壳孤儿",
  uncleanedNativeResiduals: "待清理原生残余",
};

const AUDIT_CATEGORY_HINTS: Record<AuditCategory, string> = {
  orphanWorkspaceAgents: "属于已归档或不存在工作区的未归档会话",
  crossHostOrphanChildren:
    "父会话在其他主机已归档或不存在、本机仍未归档的子会话；父主机未登记/离线/查询失败时标为未核实，不可修复",
  ephemeralOrphans:
    "各家 Provider 明确可识别的无归属空壳垃圾；Antigravity brain/jetbox 孤儿仅在体检后由你手动确认修复（brain 目录可能含 .user_uploaded/ 等用户文件）",
  uncleanedNativeResiduals: "Paseo 记录已被外部删除、底层原生会话尚未清理的残余",
};

/** Irreversible categories: repair requires preview + explicit confirmation. */
export const HARD_DELETE_CATEGORIES: ReadonlySet<AuditCategory> = new Set([
  "ephemeralOrphans",
  "uncleanedNativeResiduals",
]);

/** Non-failed repair results shown before the user expands the full list. */
const REPAIR_RESULT_PREVIEW_LIMIT = 5;

/**
 * CL-F4: the explicit user-file warning for Antigravity brain orphans. These
 * directories may contain `.user_uploaded/` or `scratch/` user work files;
 * they are only ever deleted through the manual audit → confirm flow, and the
 * user must verify the contents before confirming.
 */
const BRAIN_ORPHAN_WARNING =
  "目标包含 Antigravity brain 孤儿目录（brain_orphan），可能含有 .user_uploaded/ 或 scratch/ 等用户工作文件。此类孤儿仅在体检后由你手动确认才会清理，请务必先核实目录内容再确认删除。";

export interface HardDeleteConfirm {
  category: AuditCategory;
  targets: string[];
  /**
   * 218-A / ASC-Z2-01: for residual targets, the exact queue-generation fingerprints shown by
   * the dry-run preview; the confirm request sends them back so the server refuses a same-id
   * newer generation instead of silently deleting it.
   * @deprecated 229-5: only kept for legacy callers; persisted residuals confirm with `residualRefs`.
   */
  residualGenerations?: ResidualGeneration[];
  /**
   * 229-5: `recordId + generation` of every planned residual row from the
   * dry-run preview. This is the confirmation identity the server accepts.
   */
  residualRefs?: ResidualRef[];
}

export interface AuditSectionProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  styles: AuditSectionStyles;
  audit: ConsistencyAuditReport | null;
  auditBusy: boolean;
  /** The cleanup list is running: audit actions stay disabled meanwhile. */
  busy: boolean;
  repairBusyKey: string | null;
  repairResults: RepairResult[];
  repairResultsExpanded: boolean;
  hardConfirm: HardDeleteConfirm | null;
  /**
   * 229-5: persisted residual records from the audit report, rendered with
   * their truthful state. needs_attention rows show reason + redacted residue
   * locations and offer read-only 重新检查 (never an automatic delete).
   */
  residuals?: UncleanedNativeResidual[];
  /** The ref key (`recordId#generation`) of the in-flight re-check, if any. */
  recheckingKey?: string | null;
  onRecheckResidual?: (ref: ResidualRef) => void;
  /**
   * Fix-ASC-Timeout: the running audit/repair background task (null when no
   * task is running). Drives the read-only progress row + cooperative cancel.
   */
  operation?: OperationSnapshot | null;
  onRunAudit: () => void;
  onRunRepair: (category: AuditCategory, dryRun: boolean) => void;
  onStartHardRepair: (category: AuditCategory) => void;
  onConfirmHardRepair: () => void;
  onCancelHardRepair: () => void;
  onCancelOperation?: () => void;
  onToggleRepairResults: () => void;
  onClearRepairResults: () => void;
}

/** Shared control/button styles built once by the screen for both sections. */
export interface AuditSectionStyles {
  actionRow: Record<string, unknown>;
  controls: { flexDirection: "row"; alignItems: "center"; gap: number };
  iconButton: Record<string, unknown>;
  iconButtonPressed: Record<string, unknown>;
  headerIconButton: Record<string, unknown>;
}

export function AuditSection({
  theme,
  layout,
  styles,
  audit,
  auditBusy,
  busy,
  repairBusyKey,
  repairResults,
  repairResultsExpanded,
  hardConfirm,
  residuals = [],
  recheckingKey = null,
  onRecheckResidual,
  operation,
  onRunAudit,
  onRunRepair,
  onStartHardRepair,
  onConfirmHardRepair,
  onCancelHardRepair,
  onCancelOperation,
  onToggleRepairResults,
  onClearRepairResults,
}: AuditSectionProps) {
  // 229-5: every row is presented through the receipt-aware outcome mapper;
  // failed rows, needs_attention rows and rows carrying an ancillary notice are
  // always visible, the rest collapse behind the preview limit.
  const presentedRepairRows = repairResults.map((result) => ({
    result,
    view: presentRepairResult(result),
  }));
  const statusCounts = { repaired: 0, planned: 0, skipped: 0, failed: 0 };
  for (const row of presentedRepairRows) statusCounts[row.view.bucket] += 1;

  const importantRepairRows = presentedRepairRows.filter(
    (row) => row.view.bucket === "failed" || row.view.notice !== null || row.view.tone === "attention",
  );
  const otherRepairRows = presentedRepairRows.filter((row) => !importantRepairRows.includes(row));
  const visibleRepairResults = [
    ...importantRepairRows,
    ...(repairResultsExpanded ? otherRepairRows : otherRepairRows.slice(0, REPAIR_RESULT_PREVIEW_LIMIT)),
  ];
  const hiddenCount = repairResultsExpanded
    ? 0
    : Math.max(0, otherRepairRows.length - REPAIR_RESULT_PREVIEW_LIMIT);

  const iconSize = layout.compact ? 20 : 18;

  // Fix-ASC-Timeout: read-only progress of the running audit/repair task.
  const operationRunning =
    operation !== null &&
    operation !== undefined &&
    operation.status === "running" &&
    (operation.kind === "audit" || operation.kind === "repair");
  const operationProgress = operation?.progress;
  const operationProgressLabel = operationProgress
    ? operationProgress.phase === "scanning"
      ? "正在扫描一致性快照…"
      : `正在处理 ${operationProgress.processed} / ${operationProgress.total ?? "…"}…`
    : "";
  const operationProgressHint = operation
    ? [
        operation.kind === "audit"
          ? "一致性体检后台任务运行中"
          : `一致性修复后台任务运行中（${operation.dryRun ? "干跑预览" : "执行"}）`,
        operationProgress && operationProgress.total !== null
          ? `成功 ${operationProgress.succeeded} · 跳过 ${operationProgress.skipped} · 失败 ${operationProgress.failed}`
          : null,
        operationProgress?.detail ?? null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  // CL-F4: does the pending hard-delete confirmation include brain orphans?
  const brainOrphanInConfirm =
    hardConfirm !== null &&
    hardConfirm.category === "ephemeralOrphans" &&
    audit !== null &&
    hardConfirm.targets.some((target) =>
      audit.ephemeralOrphans.some(
        (item) => item.nativeSessionId === target && item.reason === "brain_orphan",
      ),
    );
  // The preview/result rows carry the reason in their action text, so the
  // warning stays visible even after a re-audit removed the repaired items.
  // While the confirmation card is open it owns the warning (one instance).
  const brainOrphanInResults =
    hardConfirm === null &&
    repairResults.some(
      (result) => result.category === "ephemeralOrphans" && result.action.includes("brain_orphan"),
    );

  return (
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
            onPress={onRunAudit}
            style={({ pressed }) => [
              styles.headerIconButton,
              pressed && styles.iconButtonPressed,
            ]}
          >
            <Icon
              name="Stethoscope"
              size={iconSize}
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
            const categoryBusy =
              repairBusyKey === `${category}:dry` || repairBusyKey === `${category}:fix`;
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
                    disabled={categoryBusy || auditBusy || busy}
                    hitSlop={8}
                    onPress={() => onRunRepair(category, true)}
                    style={({ pressed }) => [
                      styles.iconButton,
                      pressed && styles.iconButtonPressed,
                    ]}
                  >
                    <Icon
                      name="Eye"
                      size={iconSize}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`修复${AUDIT_CATEGORY_LABELS[category]}`}
                    testID={`audit-repair-${category}`}
                    disabled={count === 0 || categoryBusy || auditBusy || busy}
                    hitSlop={8}
                    onPress={() =>
                      HARD_DELETE_CATEGORIES.has(category)
                        ? onStartHardRepair(category)
                        : onRunRepair(category, false)
                    }
                    style={({ pressed }) => [
                      styles.iconButton,
                      pressed && styles.iconButtonPressed,
                    ]}
                  >
                    <Icon
                      name="Wrench"
                      size={iconSize}
                      color={
                        count > 0 && !categoryBusy && !auditBusy && !busy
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

      {residuals.length > 0 ? (
        <SettingsCard>
          <SettingsRow
            testID="residual-list-summary"
            label={`原生残留（${residuals.length}）`}
            hint="待清理项由上方「待清理原生残余」预览并确认；需处理项重新检查只读核实，不会自动删除。"
          />
          {residuals.flatMap((item, index) => {
            const state = item.state ?? "pending";
            const providerLabel = item.provider || "未知 Provider";
            const label = item.agentId ? `会话 ${item.agentId}` : "会话";
            const ref = isResidualRef(item.ref) ? item.ref : null;
            const key = ref ? residualRefKey(ref) : `residual-${index}`;
            const rows = [];
            if (state === "needs_attention") {
              const checking = ref !== null && recheckingKey === residualRefKey(ref);
              rows.push(
                <SettingsRow
                  key={`${key}-row`}
                  testID={`residual-item-${index}`}
                  label={`需处理 · ${providerLabel}`}
                  hint={
                    ref
                      ? label
                      : `${label}\n缺少记录引用，无法重新检查；请刷新页面或升级插件。`
                  }
                  error={formatNeedsAttentionDetail(
                    item.reason ?? item.lastError,
                    item.residueLocations,
                  )}
                />,
              );
              if (ref && onRecheckResidual) {
                rows.push(
                  <SettingsAction
                    key={`${key}-recheck`}
                    testID={`residual-recheck-${index}`}
                    label={checking ? "正在重新检查…" : "重新检查"}
                    hint="只读核实残留位置，不会自动删除；核实仍有残留时需重新预览并确认清理。"
                    actionLabel={checking ? "正在检查…" : "重新检查"}
                    onPress={() => onRecheckResidual(ref)}
                    disabled={busy || recheckingKey !== null}
                  />,
                );
              }
            } else if (state === "purging") {
              rows.push(
                <SettingsRow
                  key={`${key}-row`}
                  testID={`residual-item-${index}`}
                  label={`清理中 · ${providerLabel}`}
                  hint={`${label}\n正在清理并等待核实，完成后会自动更新。`}
                >
                  <ActivityIndicator color={theme.colors.accent} />
                </SettingsRow>,
              );
            } else {
              rows.push(
                <SettingsRow
                  key={`${key}-row`}
                  testID={`residual-item-${index}`}
                  label={`待清理 · ${providerLabel}`}
                  hint={
                    item.lastError
                      ? `${label}\n上次失败：${item.lastError}`
                      : label
                  }
                />,
              );
            }
            return rows;
          })}
        </SettingsCard>
      ) : null}

      {operationRunning && operation ? (
        <SettingsCard>
          <SettingsRow
            testID="audit-operation-progress"
            label={operationProgressLabel}
            hint={operationProgressHint}
          >
            <ActivityIndicator color={theme.colors.accent} />
          </SettingsRow>
          {onCancelOperation ? (
            <SettingsAction
              testID="audit-operation-cancel"
              label={operation.cancelRequested ? "正在取消…" : "取消当前任务"}
              hint="协作式取消：正在处理的一项会干净收尾并写入审计日志，其余目标不再执行"
              actionLabel={operation.cancelRequested ? "正在取消…" : "取消"}
              onPress={onCancelOperation}
              disabled={operation.cancelRequested}
            />
          ) : null}
        </SettingsCard>
      ) : null}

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
          {brainOrphanInConfirm ? (
            <SettingsRow
              testID="brain-orphan-warning"
              label="brain 孤儿用户文件提示"
              error={BRAIN_ORPHAN_WARNING}
            />
          ) : null}
          <SettingsAction
            testID="hard-delete-confirm"
            label="确认永久删除"
            hint={`将永久删除 ${hardConfirm.targets.length} 项「${
              AUDIT_CATEGORY_LABELS[hardConfirm.category]
            }」，操作不可逆，并写入本地 audit-log.jsonl。目标：${hardConfirm.targets
              .slice(0, 5)
              .join("、")}${hardConfirm.targets.length > 5 ? " 等" : ""}`}
            actionLabel="确认删除"
            onPress={onConfirmHardRepair}
            disabled={repairBusyKey !== null || auditBusy || busy}
          />
          <SettingsAction
            testID="hard-delete-cancel"
            label="保留这些项目"
            actionLabel="取消"
            onPress={onCancelHardRepair}
            disabled={repairBusyKey !== null || busy}
          />
        </SettingsCard>
      ) : null}

      {repairResults.length > 0 ? (
        <SettingsCard>
          {brainOrphanInResults ? (
            <SettingsRow
              testID="brain-orphan-warning"
              label="brain 孤儿用户文件提示"
              error={BRAIN_ORPHAN_WARNING}
            />
          ) : null}
          <SettingsRow
            testID="repair-results-summary"
            label={`执行结果（共 ${repairResults.length} 项）`}
            hint={`已修复 ${statusCounts.repaired} · 计划 ${statusCounts.planned} · 跳过 ${statusCounts.skipped} · 失败 ${statusCounts.failed}`}
          />
          {visibleRepairResults.map(({ result, view }, index) => {
            const extraLines: string[] = [];
            if (view.notice) extraLines.push(formatNoticeText(view.notice));
            else if (!result.receipt && result.residues && result.residues.length > 0) {
              extraLines.push(`残留位置：\n${formatResidueLines(result.residues)}`);
            }
            const hint = [result.action, ...extraLines].filter(Boolean).join("\n");
            return (
              <SettingsRow
                key={`${result.category}-${result.targetId}-${index}`}
                testID={`repair-result-${index}`}
                label={`${result.targetId} · ${view.label}`}
                hint={hint}
                error={view.detail}
              />
            );
          })}
          {otherRepairRows.length > REPAIR_RESULT_PREVIEW_LIMIT ? (
            <SettingsAction
              testID="repair-results-toggle"
              label={
                repairResultsExpanded
                  ? "明细已全部展开"
                  : `还有 ${hiddenCount} 项明细未展开`
              }
              hint={
                repairResultsExpanded
                  ? `共 ${repairResults.length} 项执行结果`
                  : `失败项始终展示，其余仅展示前 ${REPAIR_RESULT_PREVIEW_LIMIT} 项`
              }
              actionLabel={repairResultsExpanded ? "收起明细" : "展开全部"}
              onPress={onToggleRepairResults}
            />
          ) : null}
          <SettingsAction
            testID="repair-results-clear"
            label="清空本次结果"
            actionLabel="清空"
            onPress={onClearRepairResults}
          />
        </SettingsCard>
      ) : null}
    </SettingsSection>
  );
}
