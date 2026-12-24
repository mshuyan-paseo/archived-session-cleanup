/**
 * 229-5 presentation helpers shared by the cleanup screen, the archived list
 * and the consistency-audit section.
 *
 * The record engine's `RecordReceipt` is authoritative when a new server sends
 * it; otherwise the legacy `status`/`error` fields are mapped with the same
 * wording as before. All strings here are short, plain Chinese. Nothing in
 * this module mutates state or talks to the server.
 *
 * Wording rules (dispatch 232 route C):
 *  - `not_found` is neutral: "记录已不存在 / 未找到对应记录，未执行删除" — it
 *    never claims anything was cleaned or deleted.
 *  - `needs_attention` is "需处理" and always shows the redacted reason and
 *    the residue locations the server sent.
 *  - a deleted session that still has ancillary data keeps the notice
 *    "会话已删除，仍有附属数据" together with the hint pointing at 一致性体检.
 */

import {
  isResidualRef,
  type CleanupResult,
  type RecordNotice,
  type RecordReceipt,
  type RepairResult,
  type ResidualRef,
  type ResidueView,
} from "../shared/contracts";

export type OutcomeTone = "success" | "info" | "attention" | "failure" | "neutral";
export type RepairBucket = "planned" | "repaired" | "skipped" | "failed";

export interface PresentedOutcome {
  /** Normalised status code used for summaries and toast selection. */
  status: string;
  /** Short Chinese label shown next to the target id. */
  label: string;
  tone: OutcomeTone;
  /** Inline detail (error / reason + residue locations) or null. */
  detail: string | null;
  /** The confirmation is no longer valid: refresh and preview again. */
  stale: boolean;
  notice: RecordNotice | null;
}

export interface PresentedRepairOutcome extends PresentedOutcome {
  bucket: RepairBucket;
}

/** Reasons on a `skipped` receipt that mean "this confirmation is stale". */
export const STALE_CONFIRMATION_REASONS: ReadonlySet<string> = new Set([
  "not_found",
  "stale",
  "state",
  "purging",
  "not_allowed",
  "guard",
]);

export function isStaleConfirmationReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && STALE_CONFIRMATION_REASONS.has(reason);
}

/** Stable React/state key of one `recordId + generation` reference. */
export function residualRefKey(ref: ResidualRef): string {
  return `${ref.recordId}#${ref.generation}`;
}

/** Human-readable redacted residue locations, one per line. */
export function formatResidueLines(residues: readonly ResidueView[] | null | undefined): string {
  if (!residues || residues.length === 0) return "";
  return residues
    .map((residue) => (residue.category ? `· [${residue.category}] ${residue.location}` : `· ${residue.location}`))
    .join("\n");
}

/** Full notice text: message, hint pointing at 一致性体检, categories, locations. */
export function formatNoticeText(notice: RecordNotice): string {
  const lines: string[] = [notice.message];
  if (notice.hint) lines.push(notice.hint);
  if (notice.categories.length > 0) lines.push(`附属类别：${notice.categories.join("、")}`);
  const locations = formatResidueLines(notice.residues);
  if (locations) lines.push(`附属位置：\n${locations}`);
  return lines.join("\n");
}

/** Detail text for a needs_attention receipt: redacted reason + blocking locations. */
export function formatNeedsAttentionDetail(
  reason: string | null | undefined,
  residues: readonly ResidueView[] | null | undefined,
  fallback = "需要处理，请查看残留位置",
): string {
  const lines: string[] = [reason && reason.trim() ? reason : fallback];
  const locations = formatResidueLines(residues);
  lines.push(locations ? `残留位置：\n${locations}` : "残留位置：未提供");
  return lines.join("\n");
}

function noticeOf(receipt: RecordReceipt | undefined): RecordNotice | null {
  return receipt?.notice ?? null;
}

function presentReceipt(receipt: RecordReceipt): PresentedOutcome {
  const notice = noticeOf(receipt);
  switch (receipt.status) {
    case "deleted":
      return { status: "deleted", label: "已删除", tone: "success", detail: null, stale: false, notice };
    case "verified_absent":
      return { status: "verified_absent", label: "已核实不存在", tone: "success", detail: null, stale: false, notice };
    case "reopened":
      return {
        status: "reopened",
        label: "已转为待清理",
        tone: "info",
        detail: null,
        stale: false,
        notice: null,
      };
    case "needs_attention":
      return {
        status: "needs_attention",
        label: "需处理",
        tone: "attention",
        detail: formatNeedsAttentionDetail(receipt.error ?? receipt.reason, receipt.residues),
        stale: false,
        notice: null,
      };
    case "cancelled":
      return {
        status: "cancelled",
        label: "已取消",
        tone: "info",
        detail: receipt.error ?? "已取消，未完成",
        stale: false,
        notice: null,
      };
    case "failed": {
      const reason = receipt.error ?? receipt.reason ?? "失败";
      const locations = formatResidueLines(receipt.residues);
      return {
        status: "failed",
        label: "失败",
        tone: "failure",
        detail: locations ? `${reason}\n残留位置：\n${locations}` : reason,
        stale: false,
        notice: null,
      };
    }
    case "skipped":
    default: {
      const reason = receipt.reason ?? "";
      if (reason === "not_found") {
        return { status: "not_found", label: "记录已不存在", tone: "neutral", detail: null, stale: true, notice: null };
      }
      if (reason === "not_archived") {
        return { status: "not_archived", label: "未归档", tone: "info", detail: receipt.error ?? "目标不是已归档会话", stale: false, notice: null };
      }
      if (reason === "purging") {
        return { status: "skipped", label: "清理中", tone: "info", detail: receipt.error ?? "记录正在清理中", stale: true, notice: null };
      }
      if (isStaleConfirmationReason(reason)) {
        return { status: "skipped", label: "记录已变化", tone: "info", detail: receipt.error ?? "记录已变化，未执行不可逆操作", stale: true, notice: null };
      }
      return { status: "skipped", label: "已跳过", tone: "info", detail: receipt.error ?? null, stale: false, notice: null };
    }
  }
}

/** Label/tone/detail for one archived-list cleanup result. */
export function presentCleanupResult(result: CleanupResult): PresentedOutcome {
  if (result.receipt) return presentReceipt(result.receipt);
  switch (result.status) {
    case "deleted":
      return { status: "deleted", label: "已删除", tone: "success", detail: null, stale: false, notice: null };
    case "not_found":
      // Neutral: the idempotent "nothing left to do" answer never claims a cleanup.
      return { status: "not_found", label: "记录已不存在", tone: "neutral", detail: null, stale: false, notice: null };
    case "not_archived":
      return { status: "not_archived", label: "未归档", tone: "failure", detail: result.error ?? "目标不是已归档会话", stale: false, notice: null };
    case "provider_unsupported":
      return { status: "provider_unsupported", label: "Provider 不支持", tone: "failure", detail: result.error ?? "Provider 不支持原生清理", stale: false, notice: null };
    case "provider_shared":
      return { status: "provider_shared", label: "Provider 会话被共享", tone: "failure", detail: result.error ?? "Provider 会话被其他会话共享", stale: false, notice: null };
    case "provider_failed":
      return { status: "provider_failed", label: "Provider 删除失败", tone: "failure", detail: result.error ?? "Provider 删除失败", stale: false, notice: null };
    case "paseo_failed":
      return { status: "paseo_failed", label: "Paseo 记录删除失败", tone: "failure", detail: result.error ?? "Paseo 记录删除失败", stale: false, notice: null };
    default:
      return { status: String(result.status), label: String(result.status), tone: "info", detail: result.error ?? null, stale: false, notice: null };
  }
}

/** Label/tone/detail + legacy summary bucket for one repair result row. */
export function presentRepairResult(result: RepairResult): PresentedRepairOutcome {
  if (result.receipt) {
    const receipt = result.receipt;
    const presented = presentReceipt(receipt);
    let bucket: RepairBucket;
    if (receipt.status === "failed") bucket = "failed";
    else if (receipt.status === "deleted" || receipt.status === "verified_absent") bucket = "repaired";
    else bucket = "skipped";
    if (receipt.status === "reopened") {
      return {
        ...presented,
        bucket,
        detail: receipt.reason === "inspect_retryable" ? receipt.error ?? null : null,
      };
    }
    return { ...presented, bucket };
  }
  switch (result.status) {
    case "planned":
      return { status: "planned", label: "计划", tone: "neutral", detail: result.error, stale: false, notice: null, bucket: "planned" };
    case "repaired":
      return { status: "repaired", label: "已修复", tone: "success", detail: result.error, stale: false, notice: null, bucket: "repaired" };
    case "failed":
      return { status: "failed", label: "失败", tone: "failure", detail: result.error ?? "失败", stale: false, notice: null, bucket: "failed" };
    case "skipped":
    default: {
      if (isStaleConfirmationReason(result.reason)) {
        const notFound = result.reason === "not_found";
        return {
          status: notFound ? "not_found" : "skipped",
          label: notFound ? "记录已不存在" : "记录已变化",
          tone: "info",
          detail: result.error ?? null,
          stale: true,
          notice: null,
          bucket: "skipped",
        };
      }
      return { status: "skipped", label: "跳过", tone: "info", detail: result.error, stale: false, notice: null, bucket: "skipped" };
    }
  }
}

/** A confirmable preview row is `planned` and carries a structurally valid ref. */
export function isConfirmableResidualRow(result: RepairResult): result is RepairResult & { ref: ResidualRef } {
  return result.status === "planned" && isResidualRef(result.ref);
}

/**
 * Collect the residual refs of a dry-run preview. Returns null when ANY planned
 * residual row lacks a valid `recordId + generation` ref (old server): the
 * caller must refuse to open/execute the irreversible confirmation then.
 */
export function collectPlannedResidualRefs(results: readonly RepairResult[]): ResidualRef[] | null {
  const planned = results.filter((result) => result.status === "planned");
  if (planned.length === 0) return [];
  const refs: ResidualRef[] = [];
  for (const row of planned) {
    if (!isConfirmableResidualRow(row)) return null;
    refs.push({ recordId: row.ref.recordId, generation: row.ref.generation });
  }
  return refs;
}

export interface RecheckAnnouncement {
  level: "success" | "info" | "error";
  message: string;
}

/**
 * Short, plain toast message for one 重新检查 receipt. Re-check is read-only:
 * "reopened" never claims anything was deleted, and a `not_found` answer is
 * neutral ("记录已不存在或已变化") rather than "已清理".
 */
export function describeRecheckReceipt(receipt: RecordReceipt): RecheckAnnouncement {
  switch (receipt.status) {
    case "verified_absent":
      if (receipt.notice) return { level: "info", message: receipt.notice.message };
      return { level: "success", message: "重新检查完成：残留已不在，记录已移除" };
    case "deleted":
      if (receipt.notice) return { level: "info", message: receipt.notice.message };
      return { level: "success", message: "重新检查完成：残留已不在，记录已移除" };
    case "reopened":
      if (receipt.reason === "inspect_retryable") {
        return { level: "info", message: "暂时无法核实，已转为待清理，可稍后重试" };
      }
      return { level: "info", message: "残留仍在，已转为待清理；需重新预览并确认清理" };
    case "needs_attention":
      return { level: "info", message: "仍需处理，已更新原因与残留位置" };
    case "failed":
      return { level: "error", message: `重新检查失败：${receipt.error ?? "未知错误"}` };
    case "cancelled":
      return { level: "info", message: "重新检查已取消" };
    case "skipped":
    default: {
      if (receipt.reason === "not_found") {
        return { level: "info", message: "记录已不存在或已变化，请刷新后查看" };
      }
      if (receipt.reason === "not_needs_attention") {
        return { level: "info", message: "记录当前不是需处理状态，请刷新后查看" };
      }
      return { level: "info", message: "记录已变化，请刷新后查看" };
    }
  }
}
