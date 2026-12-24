/**
 * Dispatch 220-A / ASC-Z2-02-R1: every read-only live re-check immediately before a NEW
 * irreversible delete or task dispatch goes through the unified cancellation gate. Cancellation
 * arriving while the re-check awaits must produce ZERO new deleteNative / deleteNativeBatch calls
 * on every provider branch (Claude, DSH, external CLI, Antigravity non-batch and batch/fallback),
 * leaving the cancelled target unprocessed in remainingIds. Already-started deletions still finish
 * (covered by the existing G1-ASC-01 regressions in service.test.ts / service-batch-fallback-guard).
 */
import { afterEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "./cleanup";
import { antigravityAdapter } from "./adapters/antigravity";
import { claudeAdapter } from "./adapters/claude";
import { codexAdapter } from "./adapters/codex";
import { dshAdapter } from "./adapters/dsh";
import { deleteProviderSession as realDeleteProviderSession } from "./adapters/registry";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import { cleanupArchivedSessions } from "./service";

const UUIDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
] as const;

function fixtureRecord(id: string, provider: string, nativeId: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider,
    cwd: "C:\\project",
    workspaceId: "ws-archived",
    title: `Title ${id}`,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider, sessionId: nativeId },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "closed",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function makeGateway(recordsRef: { current: PaseoAgentRecord[] }, abortAtListCall: number, controller: AbortController) {
  let listCalls = 0;
  const list = vi.fn(async () => {
    listCalls += 1;
    if (listCalls === abortAtListCall) controller.abort();
    return [...recordsRef.current];
  });
  const gateway = {
    listAgents: list,
    listLocalAgents: list,
    refreshAgent: vi.fn(async (_paseo: unknown, id: string) => recordsRef.current.find((agent) => agent.id === id) ?? null),
    deleteAgent: vi.fn(async (agentId: string) => {
      recordsRef.current = recordsRef.current.filter((agent) => agent.id !== agentId);
    }),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  const paseo = { agents: { ref: vi.fn(() => ({ reload: vi.fn() })) } } as unknown as PaseoApi;
  return { gateway, paseo, listCalls: () => listCalls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ASC-Z2-02-R1 unified cancellation gate: worst-case cancellation during the first dispatch-phase recheck", () => {
  // list call #1 = batch-head snapshot; #2 = main loop's dispatch-phase recheckLiveBeforeDelete.
  // The test aborts inside #2 and lets it resolve ok; the old code still dispatched/deleted.
  const cancelDuringFirstRecheck = async (provider: string, adapterDelete: { mockResolvedValue(value: "deleted" | "missing" | "unsupported"): unknown }, extra: Record<string, unknown> = {}) => {
    const recordsRef = { current: [fixtureRecord("ag-0", provider, UUIDS[0]!)] };
    const controller = new AbortController();
    const { gateway, paseo, listCalls } = makeGateway(recordsRef, 2, controller);
    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo,
      gateway,
      signal: controller.signal,
      ...extra,
    });
    expect(listCalls()).toBe(2);
    expect(controller.signal.aborted).toBe(true);
    expect(adapterDelete).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    expect(outcome.results).toEqual([]);
    expect(outcome.remainingIds).toEqual(["ag-0"]);
    expect(outcome.truncated).toBe(true);
    return { recordsRef, gateway };
  };

  test("Claude branch: cancel during recheck -> zero deleteNative calls, target remains unprocessed", async () => {
    const perItem = vi.spyOn(claudeAdapter, "deleteNative").mockResolvedValue("deleted");
    await cancelDuringFirstRecheck("claude", perItem);
  });

  test("DSH branch: cancel during recheck -> zero deleteNative calls, target remains unprocessed", async () => {
    const perItem = vi.spyOn(dshAdapter, "deleteNative").mockResolvedValue("deleted");
    await cancelDuringFirstRecheck("dsh", perItem);
  });

  test("external CLI branch (codex): cancel during recheck -> zero deleteNative calls, target remains unprocessed", async () => {
    const perItem = vi.spyOn(codexAdapter, "deleteNative").mockResolvedValue("deleted");
    await cancelDuringFirstRecheck("codex", perItem);
  });

  test("Antigravity non-batch branch (injected deleteProviderSession): cancel during recheck -> zero deleteNative calls", async () => {
    const perItem = vi.spyOn(antigravityAdapter, "deleteNative").mockResolvedValue("deleted");
    await cancelDuringFirstRecheck("antigravity", perItem, {
      // Injection disables the batch path while still routing to the real registry -> adapter.deleteNative.
      deleteProviderSession: (record: ArchivedAgentRecord) => realDeleteProviderSession(record),
    });
  });
});

describe("ASC-Z2-02-R1 unified cancellation gate: Antigravity batch and per-item fallback", () => {
  test("Antigravity batch branch: cancel during the batch-phase recheck -> zero deleteNativeBatch and zero deleteNative calls", async () => {
    const recordsRef = { current: [fixtureRecord("ag-0", "antigravity", UUIDS[0]!)] };
    const controller = new AbortController();
    // #1 snapshot, #2 dispatch recheck, #3 batch-phase pre-delete recheck.
    const { gateway, paseo, listCalls } = makeGateway(recordsRef, 3, controller);
    const batch = vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockResolvedValue(new Map([[UUIDS[0]!, "deleted" as const]]));
    const perItem = vi.spyOn(antigravityAdapter, "deleteNative").mockResolvedValue("deleted");
    const outcome = await cleanupArchivedSessions(["ag-0"], { paseo, gateway, signal: controller.signal });
    expect(listCalls()).toBe(3);
    expect(controller.signal.aborted).toBe(true);
    expect(batch).not.toHaveBeenCalled();
    expect(perItem).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    expect(outcome.results).toEqual([]);
    expect(outcome.remainingIds).toEqual(["ag-0"]);
  });

  test("Antigravity fallback worst case ②: batch leaves the target unsettled, cancel during the fallback recheck -> zero per-item deleteNative calls", async () => {
    const recordsRef = { current: [fixtureRecord("ag-0", "antigravity", UUIDS[0]!)] };
    const controller = new AbortController();
    // #1 snapshot, #2 dispatch recheck, #3 batch-phase recheck, #4 per-item fallback recheck.
    const { gateway, paseo, listCalls } = makeGateway(recordsRef, 4, controller);
    const batch = vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockResolvedValue(new Map());
    const perItem = vi.spyOn(antigravityAdapter, "deleteNative").mockResolvedValue("deleted");
    const outcome = await cleanupArchivedSessions(["ag-0"], { paseo, gateway, signal: controller.signal });
    expect(listCalls()).toBe(4);
    expect(controller.signal.aborted).toBe(true);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(perItem).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    expect(outcome.results).toEqual([]);
    expect(outcome.remainingIds).toEqual(["ag-0"]);
    expect(outcome.truncated).toBe(true);
  });
});
