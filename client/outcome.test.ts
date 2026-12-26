import { describe, expect, test } from "vitest";

import type {
  CleanupResult,
  RecordNotice,
  RecordReceipt,
  RepairResult,
  ResidueView,
} from "../shared/contracts";
import {
  collectPlannedResidualRefs,
  describeRecheckReceipt,
  formatNeedsAttentionDetail,
  formatNoticeText,
  formatResidueLines,
  isConfirmableResidualRow,
  presentCleanupResult,
  presentRepairResult,
  residualRefKey,
} from "./outcome";

const REF = { recordId: "r-000021-9d1c7e5a-1111-4222-8333-944455556666", generation: 21 };
const OTHER_REF = { recordId: "r-000022-0e2d8f6b-2222-4333-8444-a55566667777", generation: 22 };

const NOTICE: RecordNotice = {
  code: "deleted_with_ancillary_residue",
  message: "会话已删除，仍有附属数据",
  hint: "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。",
  categories: ["brain", "annotations"],
  residues: [
    { category: "brain", location: "brain/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/" },
    { category: "annotations", location: "annotations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pbtxt" },
  ],
};

function receipt(overrides: Partial<RecordReceipt>): RecordReceipt {
  return {
    targetId: "agent-1",
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: false,
    nativeClean: true,
    error: null,
    ...overrides,
  };
}

function legacyCleanup(overrides: Partial<CleanupResult>): CleanupResult {
  return {
    agentId: "agent-1",
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: true,
    error: null,
    provider: "codex",
    nativeSessionId: "native-1",
    ...overrides,
  };
}

function repairRow(overrides: Partial<RepairResult>): RepairResult {
  return {
    category: "uncleanedNativeResiduals",
    targetId: "agent-1",
    action: "清理原生残留",
    status: "planned",
    error: null,
    ...overrides,
  };
}

describe("229-5 residualRefKey", () => {
  test("keys by recordId AND generation", () => {
    expect(residualRefKey(REF)).toBe(`${REF.recordId}#21`);
    expect(residualRefKey({ recordId: REF.recordId, generation: 22 })).not.toBe(residualRefKey(REF));
  });
});

describe("229-5 formatResidueLines / formatNoticeText", () => {
  test("renders redacted category + location per line and tolerates empty lists", () => {
    const residues: ResidueView[] = [
      { category: "codex.state_db", location: "state_5.sqlite" },
      { category: "", location: "sessions/<UUID>.jsonl" },
    ];
    expect(formatResidueLines(residues)).toBe("· [codex.state_db] state_5.sqlite\n· sessions/<UUID>.jsonl");
    expect(formatResidueLines([])).toBe("");
    expect(formatResidueLines(undefined)).toBe("");
  });

  test("needs_attention detail keeps the redacted reason and every location (long text intact)", () => {
    const longReason = "原因".repeat(180);
    const longPath = `sessions/${"a-very-long-redacted-segment/".repeat(12)}<UUID>.jsonl`;
    const text = formatNeedsAttentionDetail(longReason, [{ category: "claude.transcript", location: longPath }]);
    expect(text).toContain(longReason);
    expect(text).toContain(longPath);
    expect(text).toContain("残留位置：");
    // No raw user home / credentials are ever invented here: only server labels pass through.
    expect(formatNeedsAttentionDetail(null, undefined)).toContain("需要处理，请查看残留位置");
    expect(formatNeedsAttentionDetail("x", [])).toContain("残留位置：未提供");
  });

  test("notice text carries the truthful message, the audit hint, categories and locations", () => {
    const text = formatNoticeText(NOTICE);
    expect(text).toContain("会话已删除，仍有附属数据");
    expect(text).toContain("一致性体检");
    expect(text).toContain("附属类别：brain、annotations");
    expect(text).toContain("brain/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/");
    expect(text).toContain("annotations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pbtxt");
  });
});

describe("229-5 presentCleanupResult", () => {
  test("receipt deleted with ancillary notice keeps success tone and the notice", () => {
    const view = presentCleanupResult(
      legacyCleanup({ receipt: receipt({ status: "deleted", paseoDeleted: true, notice: NOTICE }) }),
    );
    expect(view).toMatchObject({ status: "deleted", tone: "success", label: "已删除", notice: NOTICE, stale: false });
  });

  test("not_found is neutral and never claims a cleanup (legacy and receipt paths)", () => {
    const legacy = presentCleanupResult(legacyCleanup({ status: "not_found", providerDeleted: false, paseoDeleted: false }));
    expect(legacy.tone).toBe("neutral");
    expect(legacy.label).toBe("记录已不存在");
    expect(legacy.detail).toBeNull();
    expect(`${legacy.label}${legacy.detail ?? ""}`).not.toMatch(/已清理|已删除|已修复/);

    const modern = presentCleanupResult(
      legacyCleanup({
        status: "deleted",
        receipt: receipt({ status: "skipped", reason: "not_found", providerDeleted: false, nativeClean: false, error: "记录已不存在或已被处理" }),
      }),
    );
    expect(modern).toMatchObject({ status: "not_found", tone: "neutral", label: "记录已不存在", detail: null, stale: true });
    expect(modern.label).not.toMatch(/已清理/);
  });

  test("needs_attention shows 需处理 with reason and blocking locations", () => {
    const view = presentCleanupResult(
      legacyCleanup({
        status: "deleted",
        receipt: receipt({
          status: "needs_attention",
          providerDeleted: false,
          nativeClean: false,
          error: "状态数据库结构不认识",
          reason: "状态数据库结构不认识",
          residues: [{ category: "codex.state_db", location: "state_5.sqlite" }],
        }),
      }),
    );
    expect(view.label).toBe("需处理");
    expect(view.tone).toBe("attention");
    expect(view.detail).toContain("状态数据库结构不认识");
    expect(view.detail).toContain("[codex.state_db] state_5.sqlite");
  });

  test("failed receipt surfaces engine error; cancelled/skipped stay non-success", () => {
    expect(presentCleanupResult(legacyCleanup({ receipt: receipt({ status: "failed", providerDeleted: false, nativeClean: false, error: "daemon denied" }) }))).toMatchObject({
      label: "失败",
      tone: "failure",
      detail: "daemon denied",
    });
    expect(presentCleanupResult(legacyCleanup({ receipt: receipt({ status: "cancelled", providerDeleted: false, nativeClean: false, error: null }) }))).toMatchObject({
      label: "已取消",
      tone: "info",
    });
    expect(presentCleanupResult(legacyCleanup({ receipt: receipt({ status: "skipped", reason: "not_archived", providerDeleted: false, error: "目标不是已归档会话" }) }))).toMatchObject({
      label: "未归档",
      tone: "info",
    });
  });

  test("legacy statuses keep their old labels and tones", () => {
    expect(presentCleanupResult(legacyCleanup({ status: "paseo_failed", error: "boom" }))).toMatchObject({ label: "Paseo 记录删除失败", tone: "failure", detail: "boom" });
    expect(presentCleanupResult(legacyCleanup({ status: "provider_failed", error: null }))).toMatchObject({ tone: "failure", detail: "Provider 删除失败" });
    expect(presentCleanupResult(legacyCleanup({ status: "provider_shared", error: null }))).toMatchObject({ tone: "failure" });
    expect(presentCleanupResult(legacyCleanup({ status: "provider_unsupported", error: null }))).toMatchObject({ tone: "failure" });
    expect(presentCleanupResult(legacyCleanup({ status: "not_archived", error: null }))).toMatchObject({ tone: "failure" });
  });
});

describe("229-5 presentRepairResult", () => {
  test("preview rows keep legacy buckets and labels", () => {
    expect(presentRepairResult(repairRow({ status: "planned" }))).toMatchObject({ label: "计划", bucket: "planned" });
    expect(presentRepairResult(repairRow({ status: "repaired" }))).toMatchObject({ label: "已修复", bucket: "repaired" });
    expect(presentRepairResult(repairRow({ status: "skipped", error: "Not in confirmTargetIds; skipped" }))).toMatchObject({ label: "跳过", bucket: "skipped" });
    expect(presentRepairResult(repairRow({ status: "failed", error: "boom" }))).toMatchObject({ label: "失败", bucket: "failed", detail: "boom" });
  });

  test("deleted / verified_absent receipts count as repaired and expose the notice", () => {
    const deleted = presentRepairResult(repairRow({ status: "repaired", receipt: receipt({ status: "deleted", ref: REF, notice: NOTICE }) }));
    expect(deleted).toMatchObject({ label: "已删除", bucket: "repaired", notice: NOTICE });
    const absent = presentRepairResult(repairRow({ status: "repaired", receipt: receipt({ status: "verified_absent", ref: REF, providerDeleted: false }) }));
    expect(absent).toMatchObject({ label: "已核实不存在", bucket: "repaired", notice: null });
  });

  test("stale confirmation receipts are flagged stale and never counted as repaired", () => {
    for (const reason of ["not_found", "stale", "state", "purging", "not_allowed", "guard"]) {
      const view = presentRepairResult(
        repairRow({ status: "skipped", receipt: receipt({ status: "skipped", ref: REF, reason, providerDeleted: false, nativeClean: false, error: "记录已变化" }) }),
      );
      expect(view.stale, reason).toBe(true);
      expect(view.bucket).toBe("skipped");
      expect(view.tone === "failure").toBe(false);
    }
    const notFound = presentRepairResult(repairRow({ status: "skipped", receipt: receipt({ status: "skipped", reason: "not_found", error: "记录已不存在或已被处理" }) }));
    expect(notFound).toMatchObject({ label: "记录已不存在", tone: "neutral", detail: null, stale: true });
  });

  test("needs_attention receipt shows reason + blocking locations and counts as skipped bucket", () => {
    const view = presentRepairResult(
      repairRow({
        status: "failed",
        receipt: receipt({
          status: "needs_attention",
          ref: REF,
          providerDeleted: false,
          nativeClean: false,
          error: "无锚点残留不自动删除",
          residues: [{ category: "claude.sibling", location: "projects/<project>/<id>/" }],
        }),
      }),
    );
    expect(view.label).toBe("需处理");
    expect(view.tone).toBe("attention");
    expect(view.bucket).toBe("skipped");
    expect(view.detail).toContain("无锚点残留不自动删除");
    expect(view.detail).toContain("projects/<project>/<id>/");
  });

  test("reopened receipt (re-check) is informational; retryable unknown keeps the reason as detail", () => {
    const present = presentRepairResult(repairRow({ status: "skipped", receipt: receipt({ status: "reopened", ref: REF, reason: "residue_present", providerDeleted: false, nativeClean: false, error: null }) }));
    expect(present).toMatchObject({ label: "已转为待清理", tone: "info", detail: null, bucket: "skipped" });
    const retryable = presentRepairResult(repairRow({ status: "skipped", receipt: receipt({ status: "reopened", ref: REF, reason: "inspect_retryable", error: "数据库被锁，可重试", providerDeleted: false, nativeClean: false }) }));
    expect(retryable.detail).toBe("数据库被锁，可重试");
  });
});

describe("229-5 confirmation refs collection", () => {
  test("collects one ref per planned row in preview order", () => {
    const rows = [
      repairRow({ targetId: "a", ref: REF }),
      repairRow({ targetId: "b", ref: OTHER_REF }),
    ];
    expect(collectPlannedResidualRefs(rows)).toEqual([REF, OTHER_REF]);
  });

  test("two rows sharing one agentId stay independently confirmable by their own refs", () => {
    const rows = [
      repairRow({ targetId: "same-agent", ref: OTHER_REF }),
      repairRow({ targetId: "same-agent", ref: REF }),
    ];
    expect(isConfirmableResidualRow(rows[0]!)).toBe(true);
    expect(collectPlannedResidualRefs(rows)).toEqual([OTHER_REF, REF]);
    expect(collectPlannedResidualRefs(rows.slice(1))).toEqual([REF]);
  });

  test("returns null when ANY planned row lacks a valid recordId+generation ref (old server)", () => {
    expect(collectPlannedResidualRefs([repairRow({ targetId: "a" })])).toBeNull();
    expect(collectPlannedResidualRefs([repairRow({ targetId: "a", ref: REF }), repairRow({ targetId: "b" })])).toBeNull();
    expect(collectPlannedResidualRefs([repairRow({ targetId: "a", ref: { recordId: "", generation: 3 } as never })])).toBeNull();
    expect(collectPlannedResidualRefs([repairRow({ targetId: "a", ref: { recordId: REF.recordId, generation: 0 } as never })])).toBeNull();
  });

  test("ignores non-planned rows and handles an empty preview", () => {
    expect(collectPlannedResidualRefs([])).toEqual([]);
    expect(
      collectPlannedResidualRefs([
        repairRow({ status: "skipped", ref: REF, reason: "needs_attention" }),
        repairRow({ status: "repaired", receipt: receipt({ status: "deleted" }) }),
      ]),
    ).toEqual([]);
    expect(isConfirmableResidualRow(repairRow({ status: "skipped", ref: REF }))).toBe(false);
    expect(isConfirmableResidualRow(repairRow({ status: "planned", ref: { recordId: "x", generation: 0 } as never }))).toBe(false);
  });
});

describe("229-5 describeRecheckReceipt (read-only 重新检查 wording)", () => {
  test("verified_absent is reported as removed, with the ancillary notice when present", () => {
    expect(describeRecheckReceipt(receipt({ status: "verified_absent", providerDeleted: false, nativeClean: true }))).toEqual({
      level: "success",
      message: "重新检查完成：残留已不在，记录已移除",
    });
    const withNotice = describeRecheckReceipt(receipt({ status: "verified_absent", providerDeleted: false, nativeClean: true, notice: NOTICE }));
    expect(withNotice).toEqual({ level: "info", message: "会话已删除，仍有附属数据" });
  });

  test("reopened never claims a deletion happened (residue_present / inspect_retryable)", () => {
    const present = describeRecheckReceipt(receipt({ status: "reopened", reason: "residue_present", error: null, providerDeleted: false, nativeClean: false }));
    expect(present.level).toBe("info");
    expect(present.message).toContain("残留仍在");
    expect(present.message).toContain("需重新预览并确认清理");
    expect(present.message).not.toMatch(/已删除|已清理|已移除/);
    const retryable = describeRecheckReceipt(receipt({ status: "reopened", reason: "inspect_retryable", error: "db locked", providerDeleted: false, nativeClean: false }));
    expect(retryable).toMatchObject({ level: "info", message: "暂时无法核实，已转为待清理，可稍后重试" });
  });

  test("needs_attention stays 需处理; failed is an error", () => {
    expect(describeRecheckReceipt(receipt({ status: "needs_attention", error: "unknown schema" }))).toEqual({
      level: "info",
      message: "仍需处理，已更新原因与残留位置",
    });
    expect(describeRecheckReceipt(receipt({ status: "failed", error: "重新检查写盘失败: disk full" }))).toEqual({
      level: "error",
      message: "重新检查失败：重新检查写盘失败: disk full",
    });
  });

  test("not_found / not_needs_attention / not_found on cleanup are neutral, never 已清理", () => {
    const missing = describeRecheckReceipt(receipt({ status: "skipped", reason: "not_found", error: "记录不存在或代次不匹配", providerDeleted: false, nativeClean: false }));
    expect(missing).toEqual({ level: "info", message: "记录已不存在或已变化，请刷新后查看" });
    expect(missing.message).not.toMatch(/已清理|已删除|已移除/);
    expect(describeRecheckReceipt(receipt({ status: "skipped", reason: "not_needs_attention", providerDeleted: false, nativeClean: false })).message).toContain("不是需处理状态");
    expect(describeRecheckReceipt(receipt({ status: "skipped", reason: "state", providerDeleted: false, nativeClean: false })).message).toContain("记录已变化");
    expect(describeRecheckReceipt(receipt({ status: "cancelled", providerDeleted: false, nativeClean: false, error: null }))).toMatchObject({ level: "info" });
  });
});

describe("R137 ASC-1 partial deletion presentation (provider gone, Paseo finish incomplete)", () => {
  const PARTIAL = "原生数据已永久删除，Paseo 记录保留，重试仅完成剩余收尾";

  test("cancelled / refused / failed receipts with providerDeleted true are honest partial deletions", () => {
    const cancelled = presentCleanupResult(
      legacyCleanup({
        receipt: receipt({
          status: "cancelled",
          reason: "cancelled",
          providerDeleted: true,
          paseoDeleted: false,
          nativeClean: true,
          partialDeletion: true,
          error: null,
        }),
      }),
    );
    expect(cancelled).toMatchObject({ status: "partial_deletion", label: "部分删除", partialDeletion: true });
    expect(cancelled.detail).toContain(PARTIAL);
    expect(`${cancelled.label}\n${cancelled.detail}`).not.toContain("已取消，未完成");
    expect(cancelled.label).not.toBe("已取消");

    const refused = presentCleanupResult(
      legacyCleanup({
        receipt: receipt({
          status: "skipped",
          reason: "not_archived",
          providerDeleted: true,
          paseoDeleted: false,
          nativeClean: true,
          partialDeletion: true,
          error: "目标已不再归档",
        }),
      }),
    );
    expect(refused).toMatchObject({ status: "partial_deletion", label: "部分删除", partialDeletion: true });
    expect(refused.detail).toContain(PARTIAL);
    expect(refused.detail).not.toContain("已取消，未完成");

    const failed = presentCleanupResult(
      legacyCleanup({
        receipt: receipt({
          status: "failed",
          providerDeleted: true,
          paseoDeleted: false,
          nativeClean: true,
          partialDeletion: true,
          error: "删除 Paseo 记录失败: daemon denied",
        }),
      }),
    );
    expect(failed).toMatchObject({ status: "partial_deletion", label: "部分删除", tone: "failure", partialDeletion: true });
    expect(failed.detail).toContain(PARTIAL);
    expect(failed.detail).toContain("daemon denied");
    expect(failed.detail).not.toContain("已取消，未完成");
  });

  test("older servers omitting partialDeletion still present providerDeleted=true finish failures honestly", () => {
    const legacy = presentCleanupResult(
      legacyCleanup({
        status: "paseo_failed",
        providerDeleted: true,
        paseoDeleted: false,
        error: "daemon denied",
      }),
    );
    expect(legacy).toMatchObject({ status: "partial_deletion", label: "部分删除", partialDeletion: true });
    expect(legacy.detail).toContain(PARTIAL);
    expect(legacy.detail).not.toContain("已取消，未完成");
  });

  test("ordinary cancellation without native deletion keeps the old non-partial wording", () => {
    const view = presentCleanupResult(
      legacyCleanup({
        receipt: receipt({
          status: "cancelled",
          providerDeleted: false,
          paseoDeleted: false,
          nativeClean: false,
          error: null,
        }),
      }),
    );
    expect(view).toMatchObject({ label: "已取消", tone: "info", partialDeletion: false });
    expect(view.detail).not.toContain(PARTIAL);
  });
});
