import { describe, expect, test } from "vitest";

import * as contracts from "./contracts";
import {
  auditCategorySchema,
  cleanupArchivedSessions,
  cleanupResultSchema,
  consistencyRepairRpc,
  crossHostOrphanChildSchema,
  isManualOnlyOrphanReason,
  MANUAL_ONLY_ORPHAN_REASONS,
  MAX_BATCH_SIZE,
  uncleanedNativeResidualSchema,
} from "./contracts";

/** Task G module 5 + task K: the 4-category contract and the RPC-input hard-delete gate. */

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

describe("consistencyRepairRpc input hard-delete gate (.superRefine)", () => {
  const input = consistencyRepairRpc.input;

  test.each(["ephemeralOrphans", "uncleanedNativeResiduals"])(
    "rejects dryRun:false for %s without confirmTargetIds at parse time",
    (category) => {
      const parsed = input.safeParse({ categories: [category], dryRun: false });
      expect(parsed.success).toBe(false);
    },
  );

  test.each(["ephemeralOrphans", "uncleanedNativeResiduals"])(
    "rejects dryRun:false for %s with an empty confirmTargetIds list",
    (category) => {
      const parsed = input.safeParse({ categories: [category], dryRun: false, confirmTargetIds: [] });
      expect(parsed.success).toBe(false);
    },
  );

  test("rejects a mixed selection containing an irreversible category without confirmation", () => {
    const parsed = input.safeParse({
      categories: ["orphanWorkspaceAgents", "ephemeralOrphans"],
      dryRun: false,
    });
    expect(parsed.success).toBe(false);
  });

  test("accepts dry-run previews without confirmation", () => {
    const parsed = input.safeParse({
      categories: ["ephemeralOrphans", "uncleanedNativeResiduals"],
      dryRun: true,
    });
    expect(parsed.success).toBe(true);
  });

  test("accepts the reversible category without confirmation", () => {
    const parsed = input.safeParse({ categories: ["orphanWorkspaceAgents"], dryRun: false });
    expect(parsed.success).toBe(true);
  });

  test("accepts cross-host orphan archiving (reversible) without confirmation", () => {
    const parsed = input.safeParse({ categories: ["crossHostOrphanChildren"], dryRun: false });
    expect(parsed.success).toBe(true);
  });

  test("accepts irreversible execution with a non-empty confirmation", () => {
    const parsed = input.safeParse({
      categories: ["uncleanedNativeResiduals"],
      dryRun: false,
      confirmTargetIds: ["agent-1"],
    });
    expect(parsed.success).toBe(true);
  });

  test("defaults dryRun to true", () => {
    const parsed = input.parse({ categories: ["orphanWorkspaceAgents"] });
    expect(parsed.dryRun).toBe(true);
  });
});

describe("cleanup batch truncation output (A2-4.2)", () => {
  test("a legacy output without truncation fields parses as a complete batch", () => {
    const parsed = cleanupArchivedSessions.output.parse({ results: [] });
    expect(parsed).toEqual({ results: [], truncated: false, remainingIds: [] });
  });

  test("a truncated output carries the unprocessed ids in order", () => {
    const parsed = cleanupArchivedSessions.output.parse({
      results: [],
      truncated: true,
      remainingIds: ["agent-9", "agent-10"],
    });
    expect(parsed.truncated).toBe(true);
    expect(parsed.remainingIds).toEqual(["agent-9", "agent-10"]);
  });
});

describe("single-batch cap (P2-C)", () => {
  const ids = (count: number): string[] =>
    Array.from({ length: count }, (_, index) => `agent-${index}`);

  test("cleanup accepts exactly MAX_BATCH_SIZE ids and rejects one more", () => {
    expect(cleanupArchivedSessions.input.safeParse({ agentIds: ids(MAX_BATCH_SIZE) }).success).toBe(true);
    expect(cleanupArchivedSessions.input.safeParse({ agentIds: ids(MAX_BATCH_SIZE + 1) }).success).toBe(false);
  });

  test("an empty cleanup batch is still rejected", () => {
    expect(cleanupArchivedSessions.input.safeParse({ agentIds: [] }).success).toBe(false);
  });

  test("v0.6.0: the retired unarchive RPC is no longer part of the contract", () => {
    expect("unarchiveArchivedSessions" in contracts).toBe(false);
  });

  test("repair confirmTargetIds honour the same cap as a cleanup batch", () => {
    const base = { categories: ["ephemeralOrphans" as const], dryRun: false };
    expect(
      consistencyRepairRpc.input.safeParse({ ...base, confirmTargetIds: ids(MAX_BATCH_SIZE) }).success,
    ).toBe(true);
    expect(
      consistencyRepairRpc.input.safeParse({ ...base, confirmTargetIds: ids(MAX_BATCH_SIZE + 1) }).success,
    ).toBe(false);
  });
});
