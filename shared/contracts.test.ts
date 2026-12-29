import { describe, expect, test } from "vitest";

import * as contracts from "./contracts";
import {
  auditCategorySchema,
  cancelOperationRpc,
  cleanupResultSchema,
  consistencyAuditReportSchema,
  consistencyRepairReportSchema,
  crossHostOrphanChildSchema,
  getOperationStatusRpc,
  isResidualRef,
  isManualOnlyOrphanReason,
  listArchivedSessions,
  MANUAL_ONLY_ORPHAN_REASONS,
  MAX_OPERATION_TARGETS,
  operationRecoverySubscription,
  operationSnapshotSchema,
  recordReceiptSchema,
  recheckResidualRpc,
  residualRefSchema,
  residualStateSchema,
  residueViewSchema,
  startOperationRpc,
  uncleanedNativeResidualSchema,
} from "./contracts";

/** Task G module 5 + task K: the 4-category contract and the RPC-input hard-delete gate. */

describe("R223 explicit daemon.manage permissions on every RPC and subscription contract", () => {
  const declaredContracts = [
    listArchivedSessions,
    recheckResidualRpc,
    startOperationRpc,
    getOperationStatusRpc,
    cancelOperationRpc,
    operationRecoverySubscription,
  ];

  test.each(declaredContracts.map((contract) => [contract.name, contract] as const))(
    "%s explicitly declares permissions: [daemon.manage]",
    (_name, contract) => {
      expect(contract.permissions).toEqual(["daemon.manage"]);
    },
  );

  test("no exported RPC or subscription contract relies on the host's implicit Owner-only default", () => {
    const isContract = (value: unknown): value is { name: string; permissions?: unknown } =>
      value !== null &&
      typeof value === "object" &&
      typeof (value as { name?: unknown }).name === "string" &&
      "input" in value &&
      ("output" in value || "event" in value);
    const exported: Array<{ name: string; permissions?: unknown }> = [];
    for (const value of Object.values(contracts)) {
      if (isContract(value)) exported.push(value);
    }
    expect(exported.map((contract) => contract.name).sort()).toEqual(
      declaredContracts.map((contract) => contract.name).sort(),
    );
    for (const contract of exported) {
      expect(contract.permissions, `${contract.name} must declare its permissions explicitly`).toEqual([
        "daemon.manage",
      ]);
    }
  });
});

describe("auditCategorySchema", () => {
  test("converges to exactly four categories", () => {
    expect(auditCategorySchema.options).toEqual([
      "orphanWorkspaceAgents",
      "crossHostOrphanChildren",
      "ephemeralOrphans",
      "uncleanedNativeResiduals",
    ]);
    expect(auditCategorySchema.safeParse("unsyncedNativeArchives").success).toBe(false);
    expect(auditCategorySchema.safeParse("pendingDeleteRetries").success).toBe(false);
  });
});

describe("manual-only orphan reasons (CL-F4)", () => {
  test("exactly the Antigravity brain/jetbox orphan reasons are manual-only", () => {
    expect([...MANUAL_ONLY_ORPHAN_REASONS]).toEqual(["brain_orphan", "jetbox_tmp_orphan"]);
    expect(isManualOnlyOrphanReason("brain_orphan")).toBe(true);
    expect(isManualOnlyOrphanReason("jetbox_tmp_orphan")).toBe(true);
    expect(isManualOnlyOrphanReason("zero_step_conversation")).toBe(false);
    expect(isManualOnlyOrphanReason("header_only_session")).toBe(false);
    expect(isManualOnlyOrphanReason("")).toBe(false);
  });
});

describe("crossHostOrphanChildSchema", () => {
  const item = {
    agentId: "child-1",
    provider: "antigravity",
    title: null,
    parentAgentId: "parent-1",
    parentServerId: "srv_remote",
    parentHostLabel: "家-pc",
    classification: "orphan",
    reason: "parent_archived",
  };

  test("accepts a full orphan item and an unverified item", () => {
    expect(crossHostOrphanChildSchema.parse(item)).toEqual(item);
    const unverified = {
      ...item,
      classification: "unverified",
      reason: "parent_host_offline",
      parentHostLabel: null,
    };
    expect(crossHostOrphanChildSchema.parse(unverified)).toEqual(unverified);
  });

  test("rejects unknown classifications, reasons and missing fields", () => {
    expect(crossHostOrphanChildSchema.safeParse({ ...item, classification: "maybe" }).success).toBe(false);
    expect(crossHostOrphanChildSchema.safeParse({ ...item, reason: "parent_deleted" }).success).toBe(false);
    const { parentServerId: _server, ...missing } = item;
    expect(crossHostOrphanChildSchema.safeParse(missing).success).toBe(false);
  });
});

describe("uncleanedNativeResidualSchema", () => {
  test("accepts a full residual item and rejects missing fields", () => {
    const item = {
      agentId: "agent-1",
      provider: "dsh",
      nativeSessionId: "native-1",
      detectedAt: "2026-11-06T00:00:00.000Z",
      lastError: null,
    };
    expect(uncleanedNativeResidualSchema.parse(item)).toEqual(item);
    expect(uncleanedNativeResidualSchema.safeParse({ ...item, lastError: undefined }).success).toBe(false);
    expect(uncleanedNativeResidualSchema.safeParse({ agentId: "agent-1" }).success).toBe(false);
  });
});

describe("cleanupResultSchema", () => {
  test("requires the pre-extracted provider/nativeSessionId audit fields", () => {
    const result = {
      agentId: "agent-1",
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      error: null,
      provider: "codex",
      nativeSessionId: "thread-1",
    };
    expect(cleanupResultSchema.parse(result)).toEqual(result);
    const { provider: _provider, nativeSessionId: _native, ...legacy } = result;
    expect(cleanupResultSchema.safeParse(legacy).success).toBe(false);
    expect(cleanupResultSchema.parse({ ...result, provider: null, nativeSessionId: null })).toMatchObject({
      provider: null,
      nativeSessionId: null,
    });
  });
});

describe("op.start repair input hard-delete gate (.superRefine): migrated from the retired synchronous repair RPC", () => {
  // Every assertion below previously targeted consistencyRepairRpc.input; the
  // background op.start repair schema is now the single transport gate.
  const parseRepair = (value: Record<string, unknown>) =>
    startOperationRpc.input.safeParse({ kind: "repair", ...value });

  test.each(["ephemeralOrphans", "uncleanedNativeResiduals"])(
    "rejects dryRun:false for %s without confirmTargetIds at parse time",
    (category) => {
      const parsed = parseRepair({ categories: [category], dryRun: false });
      expect(parsed.success).toBe(false);
    },
  );

  test.each(["ephemeralOrphans", "uncleanedNativeResiduals"])(
    "rejects dryRun:false for %s with an empty confirmTargetIds list",
    (category) => {
      const parsed = parseRepair({ categories: [category], dryRun: false, confirmTargetIds: [] });
      expect(parsed.success).toBe(false);
    },
  );

  test("rejects a mixed selection containing an irreversible category without confirmation", () => {
    const parsed = parseRepair({
      categories: ["orphanWorkspaceAgents", "ephemeralOrphans"],
      dryRun: false,
    });
    expect(parsed.success).toBe(false);
  });

  test("accepts dry-run previews without confirmation", () => {
    const parsed = parseRepair({
      categories: ["ephemeralOrphans", "uncleanedNativeResiduals"],
      dryRun: true,
    });
    expect(parsed.success).toBe(true);
  });

  test("accepts the reversible category without confirmation", () => {
    const parsed = parseRepair({ categories: ["orphanWorkspaceAgents"], dryRun: false });
    expect(parsed.success).toBe(true);
  });

  test("accepts cross-host orphan archiving (reversible) without confirmation", () => {
    const parsed = parseRepair({ categories: ["crossHostOrphanChildren"], dryRun: false });
    expect(parsed.success).toBe(true);
  });

  test("accepts irreversible execution with a non-empty confirmation", () => {
    // 229-5: `ephemeralOrphans` (brain/jetbox shells) keeps the legacy confirmation.
    const parsed = parseRepair({
      categories: ["ephemeralOrphans"],
      dryRun: false,
      confirmTargetIds: ["agent-1"],
    });
    expect(parsed.success).toBe(true);
  });

  test("defaults dryRun to true", () => {
    const parsed = parseRepair({ categories: ["orphanWorkspaceAgents"] });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.kind === "repair" && parsed.data.dryRun).toBe(true);
  });
});

describe("240-J / 240-J-r2: legacy synchronous RPCs and batch helpers are retired", () => {
  test("the legacy cleanup/audit/repair RPCs, unarchive RPC and batch helper constants are absent from the contract", () => {
    expect("cleanupArchivedSessions" in contracts).toBe(false);
    expect("unarchiveArchivedSessions" in contracts).toBe(false);
    expect("consistencyAuditRpc" in contracts).toBe(false);
    expect("consistencyRepairRpc" in contracts).toBe(false);
    expect("MAX_BATCH_SIZE" in contracts).toBe(false);
    // The result schemas/types stay available for the background snapshots.
    expect(consistencyAuditReportSchema.safeParse({}).success).toBe(false);
    expect(consistencyRepairReportSchema.safeParse({ dryRun: true, results: [] }).success).toBe(true);
  });
});

describe("Fix-ASC-Timeout: background operation contracts", () => {
  const ids = (count: number): string[] =>
    Array.from({ length: count }, (_, index) => `agent-${index}`);

  test("MAX_OPERATION_TARGETS is 2000", () => {
    expect(MAX_OPERATION_TARGETS).toBe(2000);
  });

  test("op.start accepts the three kinds and defaults repair dryRun to true", () => {
    expect(startOperationRpc.input.safeParse({ kind: "audit" }).success).toBe(true);
    const repair = startOperationRpc.input.parse({
      kind: "repair",
      categories: ["orphanWorkspaceAgents"],
    });
    expect(repair.kind === "repair" && repair.dryRun).toBe(true);
    expect(
      startOperationRpc.input.safeParse({ kind: "cleanup", agentIds: ["agent-1"] }).success,
    ).toBe(true);
    expect(startOperationRpc.input.safeParse({ kind: "restore" }).success).toBe(false);
  });

  test.each(["ephemeralOrphans", "uncleanedNativeResiduals"])(
    "op.start repair keeps the SAME irreversible gate: dryRun:false for %s needs confirmTargetIds",
    (category) => {
      expect(
        startOperationRpc.input.safeParse({ kind: "repair", categories: [category], dryRun: false })
          .success,
      ).toBe(false);
      expect(
        startOperationRpc.input.safeParse({
          kind: "repair",
          categories: [category],
          dryRun: false,
          confirmTargetIds: [],
        }).success,
      ).toBe(false);
      // 229-5: a non-empty confirmTargetIds is still necessary but no longer
      // sufficient for persisted residuals: they also need recordId+generation
      // refs (covered by the residualRefs suite below).
      const withTargetsOnly = startOperationRpc.input.safeParse({
        kind: "repair",
        categories: [category],
        dryRun: false,
        confirmTargetIds: ["target-1"],
      });
      expect(withTargetsOnly.success).toBe(category === "ephemeralOrphans");
    },
  );

  test("op.start repair gates mixed selections and accepts previews/reversible repairs", () => {
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["orphanWorkspaceAgents", "ephemeralOrphans"],
        dryRun: false,
      }).success,
    ).toBe(false);
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["ephemeralOrphans", "uncleanedNativeResiduals"],
        dryRun: true,
      }).success,
    ).toBe(true);
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["crossHostOrphanChildren"],
        dryRun: false,
      }).success,
    ).toBe(true);
  });

  test("op.start caps cleanup agentIds and repair confirmTargetIds at MAX_OPERATION_TARGETS", () => {
    expect(
      startOperationRpc.input.safeParse({ kind: "cleanup", agentIds: ids(MAX_OPERATION_TARGETS) })
        .success,
    ).toBe(true);
    expect(
      startOperationRpc.input.safeParse({ kind: "cleanup", agentIds: ids(MAX_OPERATION_TARGETS + 1) })
        .success,
    ).toBe(false);
    expect(startOperationRpc.input.safeParse({ kind: "cleanup", agentIds: [] }).success).toBe(false);
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["ephemeralOrphans"],
        dryRun: false,
        confirmTargetIds: ids(MAX_OPERATION_TARGETS),
      }).success,
    ).toBe(true);
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["ephemeralOrphans"],
        dryRun: false,
        confirmTargetIds: ids(MAX_OPERATION_TARGETS + 1),
      }).success,
    ).toBe(false);
  });

  test("op.status accepts an omitted or explicit operationId; op.cancel requires a non-empty id", () => {
    expect(getOperationStatusRpc.input.safeParse({}).success).toBe(true);
    expect(getOperationStatusRpc.input.safeParse({ operationId: "op-1" }).success).toBe(true);
    expect(getOperationStatusRpc.output.safeParse({ operation: null }).success).toBe(true);
    expect(cancelOperationRpc.input.safeParse({ operationId: "op-1" }).success).toBe(true);
    expect(cancelOperationRpc.input.safeParse({ operationId: "" }).success).toBe(false);
    expect(cancelOperationRpc.input.safeParse({}).success).toBe(false);
  });

  test("operationSnapshotSchema parses a full running snapshot and a terminal one", () => {
    const running = {
      id: "op-1",
      kind: "repair",
      status: "running",
      startedAt: "2026-12-17T00:00:00.000Z",
      finishedAt: null,
      cancelRequested: false,
      progress: {
        phase: "running",
        processed: 3,
        total: 119,
        succeeded: 2,
        skipped: 1,
        failed: 0,
        detail: "已处理 3 / 119 项",
      },
      error: null,
      categories: ["ephemeralOrphans"],
      dryRun: false,
      auditReport: null,
      repairReport: null,
      cleanupResults: null,
      agentIds: null,
    };
    expect(operationSnapshotSchema.parse(running)).toEqual(running);
    const terminal = {
      ...running,
      status: "completed",
      finishedAt: "2026-12-17T00:01:00.000Z",
      progress: { ...running.progress, phase: "finalizing", processed: 119, succeeded: 119 },
      repairReport: { dryRun: false, results: [] },
    };
    expect(operationSnapshotSchema.parse(terminal).status).toBe("completed");
    expect(operationSnapshotSchema.safeParse({ ...running, status: "paused" }).success).toBe(false);
    expect(operationSnapshotSchema.safeParse({ ...running, progress: { ...running.progress, processed: -1 } }).success).toBe(false);
  });

  test("operationSnapshotSchema carries cleanup agentIds for adoption and defaults legacy snapshots to null", () => {
    const base = {
      id: "op-cleanup",
      kind: "cleanup",
      status: "running",
      startedAt: "2026-12-20T00:00:00.000Z",
      finishedAt: null,
      cancelRequested: false,
      progress: { phase: "running", processed: 1, total: 3, succeeded: 1, skipped: 0, failed: 0, detail: null },
      error: null,
      auditReport: null,
      repairReport: null,
      cleanupResults: null,
    };
    // R26 82-B1 adoption contract: the submitted ids ride on the snapshot so a
    // re-entering screen keeps a cancelled cleanup's remainder continuable.
    const withIds = { ...base, agentIds: ["a1", "a2", "a3"] };
    expect(operationSnapshotSchema.parse(withIds)).toEqual(withIds);
    // Older servers omit the field: it defaults to null instead of rejecting.
    expect(operationSnapshotSchema.parse(base).agentIds).toBeNull();
    expect(operationSnapshotSchema.safeParse({ ...base, agentIds: [1] }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 229-5 (R86): residual ledger references, receipts, notices and re-check.
// ---------------------------------------------------------------------------

const REF_A = { recordId: "r-000012-1b4e28ba-2fa1-4d3c-9f1e-7a6b5c4d3e2f", generation: 12 };
const REF_B = { recordId: "r-000013-2c5f39cb-3ab2-4e4d-8a2f-8b7c6d5e4f3a", generation: 13 };

const RECEIPT_BASE = {
  targetId: "agent-1",
  status: "deleted" as const,
  providerDeleted: true,
  paseoDeleted: false,
  nativeClean: true,
  error: null,
};

describe("229-5 residualRefSchema (confirmation identity)", () => {
  test("accepts a recordId with random component plus positive integer generation", () => {
    expect(residualRefSchema.parse(REF_A)).toEqual(REF_A);
    expect(residualRefSchema.parse({ recordId: "r-000001-whatever", generation: 1 })).toEqual({
      recordId: "r-000001-whatever",
      generation: 1,
    });
    expect(isResidualRef(REF_A)).toBe(true);
  });

  test.each([
    ["empty recordId", { recordId: "", generation: 3 }],
    ["missing recordId", { generation: 3 }],
    ["agentId only (old client)", { agentId: "agent-1", provider: "claude", nativeSessionId: "n-1", detectedAt: "" }],
    ["zero generation", { recordId: REF_A.recordId, generation: 0 }],
    ["negative generation", { recordId: REF_A.recordId, generation: -1 }],
    ["fractional generation", { recordId: REF_A.recordId, generation: 1.5 }],
    ["string generation", { recordId: REF_A.recordId, generation: "12" }],
    ["missing generation", { recordId: REF_A.recordId }],
  ])("rejects %s", (_label, candidate) => {
    expect(residualRefSchema.safeParse(candidate).success).toBe(false);
    expect(isResidualRef(candidate)).toBe(false);
  });

  test.each([null, undefined, "r-1", 42, [], {}])("runtime guard rejects non-reference %p", (candidate) => {
    expect(isResidualRef(candidate)).toBe(false);
  });
});

describe("229-5 persisted residual states and location labels", () => {
  test("only pending / purging / needs_attention are persisted states", () => {
    expect(residualStateSchema.options).toEqual(["pending", "purging", "needs_attention"]);
    for (const forbidden of ["done", "removed", "cancelled", "skipped", "failed", "native_clean", "deleted"]) {
      expect(residualStateSchema.safeParse(forbidden).success).toBe(false);
    }
  });

  test("residue labels are redacted category/location pairs", () => {
    expect(residueViewSchema.parse({ category: "antigravity.conversation_file", location: "conversations/<UUID>.db-wal" })).toEqual({
      category: "antigravity.conversation_file",
      location: "conversations/<UUID>.db-wal",
    });
    expect(residueViewSchema.safeParse({ category: "x" }).success).toBe(false);
  });
});

describe("229-5 additive result fields keep old servers parsing", () => {
  test("legacy cleanup result without receipt still parses unchanged", () => {
    const legacy = {
      agentId: "agent-1",
      status: "not_found" as const,
      providerDeleted: false,
      paseoDeleted: false,
      error: null,
      provider: null,
      nativeSessionId: null,
    };
    expect(cleanupResultSchema.parse(legacy)).toEqual(legacy);
    expect(cleanupResultSchema.parse(legacy).receipt).toBeUndefined();
  });

  test("cleanup result carries the engine receipt with ancillary notice and residues", () => {
    const notice = {
      code: "deleted_with_ancillary_residue" as const,
      message: "会话已删除，仍有附属数据",
      hint: "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。",
      categories: ["brain"],
      residues: [{ category: "brain", location: "brain/<UUID>/" }],
    };
    const result = {
      agentId: "agent-1",
      status: "deleted" as const,
      providerDeleted: true,
      paseoDeleted: true,
      error: null,
      provider: "antigravity",
      nativeSessionId: "native-1",
      receipt: {
        ...RECEIPT_BASE,
        paseoDeleted: true,
        notice,
        attemptId: "at-1",
      },
    };
    const parsed = cleanupResultSchema.parse(result);
    expect(parsed.receipt?.status).toBe("deleted");
    expect(parsed.receipt?.notice?.message).toBe("会话已删除，仍有附属数据");
    expect(parsed.receipt?.notice?.categories).toEqual(["brain"]);
    expect(cleanupResultSchema.safeParse({ ...result, receipt: { ...result.receipt, status: "done" } }).success).toBe(false);
  });

  test("legacy residual audit item parses unchanged; new item exposes ref/state/reason/locations", () => {
    const legacy = {
      agentId: "agent-1",
      provider: "dsh",
      nativeSessionId: "native-1",
      detectedAt: "2026-11-06T00:00:00.000Z",
      lastError: null,
    };
    expect(uncleanedNativeResidualSchema.parse(legacy)).toEqual(legacy);
    const needsAttention = {
      ...legacy,
      ref: REF_A,
      state: "needs_attention" as const,
      reason: "Provider 不支持原生清理或缺少适配器",
      residueLocations: [{ category: "provider_unsupported", location: "provider=dsh" }],
    };
    expect(uncleanedNativeResidualSchema.parse(needsAttention)).toEqual(needsAttention);
    expect(uncleanedNativeResidualSchema.safeParse({ ...legacy, state: "done" }).success).toBe(false);
    expect(uncleanedNativeResidualSchema.safeParse({ ...legacy, ref: { recordId: "", generation: 1 } }).success).toBe(false);
  });

  test("repair preview rows carry ref/state while legacy rows keep parsing", () => {
    const legacy = { category: "uncleanedNativeResiduals" as const, targetId: "agent-1", action: "delete", status: "planned" as const, error: null };
    expect(consistencyRepairReportSchema.parse({ dryRun: true, results: [legacy] }).results[0]).toEqual(legacy);
    const addressed = { ...legacy, ref: REF_A, state: "pending" as const };
    expect(consistencyRepairReportSchema.parse({ dryRun: true, results: [addressed] }).results[0]).toMatchObject({ ref: REF_A, state: "pending" });
    const executed = { ...legacy, status: "repaired" as const, receipt: { ...RECEIPT_BASE, ref: REF_A } };
    expect(consistencyRepairReportSchema.parse({ dryRun: false, results: [executed] }).results[0]?.receipt?.status).toBe("deleted");
  });
});

describe("229-5 recordReceiptSchema", () => {
  test("parses each engine receipt status and optional fields", () => {
    for (const status of ["deleted", "verified_absent", "reopened", "needs_attention", "failed", "cancelled", "skipped"] as const) {
      expect(recordReceiptSchema.parse({ ...RECEIPT_BASE, status }).status).toBe(status);
    }
    const needsAttention = {
      targetId: "agent-9",
      ref: REF_A,
      status: "needs_attention" as const,
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
      error: "状态数据库结构不认识",
      reason: "状态数据库结构不认识",
      residues: [{ category: "codex.state_db", location: "state_5.sqlite" }],
    };
    expect(recordReceiptSchema.parse(needsAttention)).toEqual(needsAttention);
    const reopened = {
      ...RECEIPT_BASE,
      status: "reopened" as const,
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
      reason: "residue_present",
      error: null,
    };
    expect(recordReceiptSchema.parse(reopened)).toMatchObject({ status: "reopened", reason: "residue_present" });
    const recovered = { ...RECEIPT_BASE, targetId: "r-000012-old", status: "verified_absent" as const, providerDeleted: false, paseoDeleted: false, recovered: true };
    expect(recordReceiptSchema.parse(recovered).recovered).toBe(true);
  });

  test("rejects unknown receipt statuses and missing required fields", () => {
    expect(recordReceiptSchema.safeParse({ ...RECEIPT_BASE, status: "done" }).success).toBe(false);
    expect(recordReceiptSchema.safeParse({ ...RECEIPT_BASE, status: "native_clean" }).success).toBe(false);
    const { nativeClean: _omitted, ...missing } = RECEIPT_BASE;
    expect(recordReceiptSchema.safeParse(missing).success).toBe(false);
  });

  test("notice requires the ancillary code and defaults optional lists", () => {
    const notice = { code: "deleted_with_ancillary_residue", message: "会话已删除，仍有附属数据", hint: "" };
    const parsed = recordReceiptSchema.parse({ ...RECEIPT_BASE, notice });
    expect(parsed.notice).toEqual({ ...notice, categories: [], residues: [] });
    expect(recordReceiptSchema.safeParse({ ...RECEIPT_BASE, notice: { ...notice, code: "cleaned" } }).success).toBe(false);
  });
});

describe("229-5 residual confirmation requires recordId + generation", () => {
  const base = { kind: "repair" as const, categories: ["uncleanedNativeResiduals" as const], dryRun: false };

  test.each([
    ["no refs at all", { ...base, confirmTargetIds: ["agent-1"] }],
    ["empty refs list", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [] }],
    [
      "legacy fingerprints only",
      {
        ...base,
        confirmTargetIds: ["agent-1"],
        confirmResidualGenerations: [{ agentId: "agent-1", provider: "claude", nativeSessionId: "native-1", detectedAt: "" }],
      },
    ],
    ["malformed ref (agentId instead of recordId)", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [{ agentId: "agent-1", generation: 1 }] }],
    ["zero generation", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [{ ...REF_A, generation: 0 }] }],
    ["negative generation", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [{ ...REF_A, generation: -1 }] }],
    ["fractional generation", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [{ ...REF_A, generation: 1.5 }] }],
    ["string generation", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [{ ...REF_A, generation: "1" }] }],
    ["missing generation", { ...base, confirmTargetIds: ["agent-1"], confirmResidualRefs: [{ recordId: REF_A.recordId }] }],
  ])("op.start repair rejects dryRun:false residuals with %s", (_label, candidate) => {
    expect(startOperationRpc.input.safeParse(candidate).success).toBe(false);
  });

  test("op.start repair accepts a residual confirmation carrying preview refs", () => {
    const parsed = startOperationRpc.input.safeParse({
      ...base,
      confirmTargetIds: ["agent-1", "agent-2"],
      confirmResidualRefs: [REF_A, REF_B],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.kind === "repair" && parsed.data.confirmResidualRefs).toEqual([REF_A, REF_B]);
  });

  test("op.start caps residual refs at MAX_OPERATION_TARGETS", () => {
    const refs = (count: number) => Array.from({ length: count }, (_, index) => ({ recordId: `r-${index}-x`, generation: index + 1 }));
    expect(startOperationRpc.input.safeParse({ ...base, confirmTargetIds: ["a"], confirmResidualRefs: refs(MAX_OPERATION_TARGETS) }).success).toBe(true);
    expect(startOperationRpc.input.safeParse({ ...base, confirmTargetIds: ["a"], confirmResidualRefs: refs(MAX_OPERATION_TARGETS + 1) }).success).toBe(false);
  });

  test("previews (dryRun true / omitted) never require refs", () => {
    expect(startOperationRpc.input.safeParse({ kind: "repair", categories: ["uncleanedNativeResiduals"] }).success).toBe(true);
    expect(startOperationRpc.input.safeParse({ kind: "repair", categories: ["uncleanedNativeResiduals"], dryRun: true }).success).toBe(true);
  });

  test("op.start repair applies the same residual ref gate", () => {
    const legacyOnly = startOperationRpc.input.safeParse({
      kind: "repair",
      categories: ["uncleanedNativeResiduals"],
      dryRun: false,
      confirmTargetIds: ["agent-1"],
      confirmResidualGenerations: [{ agentId: "agent-1", provider: "claude", nativeSessionId: "native-1", detectedAt: "" }],
    });
    expect(legacyOnly.success).toBe(false);
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: ["agent-1"],
        confirmResidualRefs: [REF_A],
      }).success,
    ).toBe(true);
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: ["agent-1"],
        confirmResidualRefs: [{ recordId: "", generation: 1 }],
      }).success,
    ).toBe(false);
  });

  test("op.start: ephemeralOrphans confirmation is unchanged and never requires residual refs", () => {
    const parsed = startOperationRpc.input.safeParse({
      kind: "repair",
      categories: ["ephemeralOrphans"],
      dryRun: false,
      confirmTargetIds: ["brain-1"],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.kind === "repair" && parsed.data.confirmResidualRefs).toBeUndefined();
  });

  test("a mixed repair including residuals needs refs even when the other category is confirmed", () => {
    expect(
      startOperationRpc.input.safeParse({
        kind: "repair",
        categories: ["ephemeralOrphans", "uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: ["shell-1"],
      }).success,
    ).toBe(false);
  });
});

describe("229-5 recheckResidualRpc (read-only 重新检查)", () => {
  test("wire name and input are the exact recordId+generation pair", () => {
    expect(recheckResidualRpc.name).toBe("archived-cleanup.residual.recheck");
    expect(recheckResidualRpc.input.safeParse(REF_A).success).toBe(true);
    expect(recheckResidualRpc.input.safeParse({ recordId: REF_A.recordId }).success).toBe(false);
    expect(recheckResidualRpc.input.safeParse({ generation: 3 }).success).toBe(false);
    expect(recheckResidualRpc.input.safeParse({ ref: REF_A }).success).toBe(false);
    expect(recheckResidualRpc.input.safeParse({ agentId: "agent-1" }).success).toBe(false);
  });

  test("output carries the engine receipt for every re-check outcome", () => {
    const outcomes = [
      { ...RECEIPT_BASE, ref: REF_A, status: "verified_absent" as const, providerDeleted: false, paseoDeleted: false },
      { ...RECEIPT_BASE, ref: REF_A, status: "reopened" as const, providerDeleted: false, paseoDeleted: false, nativeClean: false, reason: "residue_present", error: null, residues: [{ category: "claude.transcript", location: "projects/<project>/<id>.jsonl" }] },
      { ...RECEIPT_BASE, ref: REF_A, status: "needs_attention" as const, providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "unknown", reason: "unknown", residues: [] },
      { ...RECEIPT_BASE, ref: REF_A, status: "skipped" as const, providerDeleted: false, paseoDeleted: false, nativeClean: false, reason: "not_found", error: "记录不存在或代次不匹配" },
      { ...RECEIPT_BASE, ref: REF_A, status: "failed" as const, providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "重新检查写盘失败: disk full" },
    ];
    for (const receipt of outcomes) {
      expect(recheckResidualRpc.output.parse({ receipt })).toEqual({ receipt });
    }
    expect(recheckResidualRpc.output.safeParse({ receipt: { ...RECEIPT_BASE, status: "native_clean" } }).success).toBe(false);
    expect(recheckResidualRpc.output.safeParse({}).success).toBe(false);
  });
});
