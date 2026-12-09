import { describe, expect, test } from "vitest";

import {
  auditCategorySchema,
  cleanupResultSchema,
  consistencyRepairRpc,
  uncleanedNativeResidualSchema,
} from "./contracts";

/** Task G module 5: the 3-category contract and the RPC-input hard-delete gate. */

describe("auditCategorySchema", () => {
  test("converges to exactly three categories", () => {
    expect(auditCategorySchema.options).toEqual([
      "orphanWorkspaceAgents",
      "ephemeralOrphans",
      "uncleanedNativeResiduals",
    ]);
    expect(auditCategorySchema.safeParse("unsyncedNativeArchives").success).toBe(false);
    expect(auditCategorySchema.safeParse("pendingDeleteRetries").success).toBe(false);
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