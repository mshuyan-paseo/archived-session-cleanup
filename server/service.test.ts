/**
 * 232-B cleanup service scheduler tests (engine doubles): bounded concurrency,
 * input-order results, immediate onResult/progress, no-persistence ordering and
 * the Antigravity batch entry. End-to-end safety with the real RecordEngine is
 * covered by server/cleanup/service-reconciler-232.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import { createLiveListReader } from "./live-list";
import {
  CLEANUP_CONCURRENCY,
  cleanupArchivedSessions,
  cleanupResultFromReceipt,
  type CleanupEnginePort,
} from "./service";
import type { ArchivedRecord, RecordReceipt } from "./cleanup/types";

const ARCHIVED_AT = "2026-12-20T00:00:00.000Z";

function record(id: string, provider: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider,
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: ARCHIVED_AT,
    persistence: { provider, sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function gatewayOf(records: PaseoAgentRecord[]): PaseoGateway {
  return { listLocalAgents: vi.fn(async () => records) } as unknown as PaseoGateway;
}

function receipt(targetId: string, overrides: Partial<RecordReceipt> = {}): RecordReceipt {
  return {
    targetId,
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: true,
    nativeClean: true,
    error: null,
    ...overrides,
  };
}

describe("232-B cleanup scheduler (engine port)", () => {
  it("runs independent dsh/claude/no-persistence targets with at most CLEANUP_CONCURRENCY active and returns input order", async () => {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const providers = ["dsh", "claude", "dsh", "claude", "dsh", "claude"];
    const records = ids.map((id, index) => record(id, providers[index]!));
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const engine: CleanupEnginePort = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active -= 1;
        return receipt(target.id);
      }),
    };
    const progress: Array<Record<string, unknown>> = [];
    const settled: string[] = [];
    const pending = cleanupArchivedSessions(ids, {
      gateway: gatewayOf(records),
      engine,
      now: () => 0,
      onProgress: (update) => progress.push(update as Record<string, unknown>),
      onResult: (result) => {
        settled.push(result.agentId);
      },
    });
    // Give the pool a few microtask turns to start its first batch.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(maxActive).toBe(CLEANUP_CONCURRENCY);
    expect(releases).toHaveLength(CLEANUP_CONCURRENCY);
    // Resolve out of order: 2nd, then 1st, then release the rest in reverse.
    while (releases.length < 6 || active > 0) {
      const next = releases.shift();
      if (next) next();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      if (releases.length === 0 && active === 0) break;
    }
    const outcome = await pending;
    expect(maxActive).toBeLessThanOrEqual(CLEANUP_CONCURRENCY);
    expect(maxActive).toBe(CLEANUP_CONCURRENCY);
    expect(outcome.results.map((r) => r.agentId)).toEqual(ids);
    expect(outcome.results.every((r) => r.status === "deleted" && r.receipt?.status === "deleted")).toBe(true);
    expect(outcome.truncated).toBe(false);
    expect(outcome.remainingIds).toEqual([]);
    expect(settled).toHaveLength(6);
    expect(new Set(settled)).toEqual(new Set(ids));
    const finalCounters = progress.filter((entry) => entry.processed === 6).pop();
    expect(finalCounters).toMatchObject({ processed: 6, succeeded: 6, skipped: 0, failed: 0, detail: "已处理 6 / 6 项" });
    expect(progress[progress.length - 1]).toEqual({ phase: "finalizing" });
  });

  it("no-persistence records are normalized and still handed to the engine (never deleted directly by the service)", async () => {
    const calls: ArchivedRecord[] = [];
    const engine: CleanupEnginePort = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        calls.push(target);
        return receipt(target.id, { providerDeleted: false });
      }),
    };
    const outcome = await cleanupArchivedSessions(["np"], {
      gateway: gatewayOf([record("np", "dsh", { persistence: null })]),
      engine,
      now: () => 0,
    });
    expect(calls).toEqual([{ id: "np", provider: "dsh", cwd: "C:\\project", archivedAt: ARCHIVED_AT, persistence: null }]);
    expect(outcome.results[0]).toMatchObject({
      status: "deleted",
      providerDeleted: false,
      paseoDeleted: true,
      receipt: { status: "deleted", providerDeleted: false },
    });
  });

  it("unwraps plugin-envelope native ids before handing the target to the engine", async () => {
    const calls: ArchivedRecord[] = [];
    const engine: CleanupEnginePort = {
      cleanupArchived: vi.fn(async (target: ArchivedRecord) => {
        calls.push(target);
        return receipt(target.id);
      }),
    };
    await cleanupArchivedSessions(["wrapped"], {
      gateway: gatewayOf([
        record("wrapped", "dsh", {
          persistence: { provider: "dsh", sessionId: 'plugin:{"version":1,"data":{"sessionId":"native-real"}}' },
        }),
      ]),
      engine,
      now: () => 0,
    });
    expect(calls[0]?.persistence).toEqual({ provider: "dsh", sessionId: "native-real" });
  });

  it("Antigravity targets go through the engine batch entry in slices of 25; receipts settle into input slots", async () => {
    const ids = Array.from({ length: 26 }, (_, index) => `ag-${index}`);
    const records = ids.map((id) => record(id, "antigravity"));
    const perItem = vi.fn();
    const batch = vi.fn(async (targets: readonly ArchivedRecord[], options: { onReceipt?: (r: RecordReceipt, t: ArchivedRecord) => void | Promise<void> }) => {
      // Settle in reverse order to prove the scheduler restores input order.
      for (const target of [...targets].reverse()) {
        await options.onReceipt?.(receipt(target.id), target);
      }
      return targets.map((target) => receipt(target.id));
    });
    const engine: CleanupEnginePort = { cleanupArchived: perItem, cleanupArchivedBatch: batch };
    const outcome = await cleanupArchivedSessions(ids, {
      gateway: gatewayOf(records),
      engine,
      budgetMs: Number.POSITIVE_INFINITY,
      now: () => 0,
    });
    expect(perItem).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls.map((call) => call[0].length)).toEqual([25, 1]);
    expect(outcome.results.map((r) => r.agentId)).toEqual(ids);
    expect(outcome.results.every((r) => r.status === "deleted")).toBe(true);
    expect(outcome.remainingIds).toEqual([]);
  });

  it("falls back to engine.cleanupArchived for Antigravity only when the engine exposes no batch entry", async () => {
    const perItem = vi.fn(async (target: ArchivedRecord) => receipt(target.id));
    const outcome = await cleanupArchivedSessions(["ag-1", "ag-2"], {
      gateway: gatewayOf([record("ag-1", "antigravity"), record("ag-2", "antigravity")]),
      engine: { cleanupArchived: perItem },
      now: () => 0,
    });
    expect(perItem).toHaveBeenCalledTimes(2);
    expect(outcome.results.map((r) => [r.agentId, r.status])).toEqual([
      ["ag-1", "deleted"],
      ["ag-2", "deleted"],
    ]);
  });

  it("maps engine receipts onto legacy status fields without hiding needs_attention/cancelled/failed", () => {
    const original = record("a1", "antigravity", { persistence: { provider: "antigravity", sessionId: "native-a1" } });
    expect(cleanupResultFromReceipt(receipt("a1", { notice: { code: "deleted_with_ancillary_residue", message: "会话已删除，仍有附属数据", hint: "体检", categories: ["antigravity.brain"], residues: [] } }), original)).toMatchObject({
      status: "deleted",
      provider: "antigravity",
      nativeSessionId: "native-a1",
      receipt: { status: "deleted", notice: { code: "deleted_with_ancillary_residue" } },
    });
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "needs_attention", providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "no anchor", residues: [{ category: "claude.sibling", location: "sessions/<UUID>/" }] }),
        original,
      ),
    ).toMatchObject({ status: "provider_failed", paseoDeleted: false, receipt: { status: "needs_attention" } });
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "needs_attention", providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "unsupported", residues: [{ category: "provider_unsupported", location: "provider=x" }] }),
        original,
      ).status,
    ).toBe("provider_unsupported");
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "cancelled", providerDeleted: true, paseoDeleted: false, nativeClean: true, error: null, reason: "cancelled" }),
        original,
      ),
    ).toMatchObject({ status: "provider_failed", providerDeleted: true, paseoDeleted: false, receipt: { status: "cancelled" } });
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "failed", providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "删除 Paseo 记录失败: boom" }),
        original,
      ).status,
    ).toBe("paseo_failed");
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "skipped", providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "目标已不存在", reason: "not_found" }),
        original,
      ),
    ).toMatchObject({ status: "not_found", error: "目标已不存在" });
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "skipped", providerDeleted: true, paseoDeleted: false, nativeClean: true, error: "目标已不再归档", reason: "not_archived" }),
        original,
      ).status,
    ).toBe("not_archived");
    expect(
      cleanupResultFromReceipt(
        receipt("a1", { status: "skipped", providerDeleted: false, paseoDeleted: false, nativeClean: false, error: "shared", reason: "provider_shared" }),
        original,
      ).status,
    ).toBe("provider_shared");
  });

  it("liveListGuard reuses one full-list fetch only while healthy and quiescent; unhealthy, seq bump or no guard refetches", async () => {
    const fetch = vi.fn(async () => [record("a1", "dsh")]);
    const gateway = { listLocalAgents: fetch } as unknown as PaseoGateway;
    let seq = 3;
    let healthy = true;
    let clock = 1_000;
    const reader = createLiveListReader(gateway, { getMutationSeq: () => seq, isHealthy: () => healthy, maxAgeMs: 2_000 }, () => clock);
    expect((await reader.read()).map((r) => r.id)).toEqual(["a1"]);
    clock += 100;
    await reader.read();
    expect(fetch).toHaveBeenCalledTimes(1);
    // A create/open/update mutation bumps the sequence → mandatory real refetch.
    seq += 1;
    await reader.read();
    expect(fetch).toHaveBeenCalledTimes(2);
    // Unhealthy observation stream never reuses a cached list.
    healthy = false;
    await reader.read();
    await reader.read();
    expect(fetch).toHaveBeenCalledTimes(4);
    // TTL expiry while healthy refetches too.
    healthy = true;
    clock += 5_000;
    await reader.read();
    expect(fetch).toHaveBeenCalledTimes(5);
    // Without a guard every read real-fetches (legacy fixtures unchanged).
    const plain = createLiveListReader(gateway);
    await plain.read();
    await plain.read();
    expect(fetch).toHaveBeenCalledTimes(7);
    // Own deletion forgets the id from the cache without bumping the sequence.
    const cached = createLiveListReader(gateway, { getMutationSeq: () => seq, isHealthy: () => true });
    await cached.read();
    cached.forget("a1");
    expect(await cached.read()).toEqual([]);
  });
});
