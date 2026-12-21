/**
 * Fix-ASC-Speedup §3: observation-sequence-gated live-list reader contract.
 *
 * Pure unit tests against a mocked gateway (no real RPC, no production data).
 * Covers: no-guard always real-fetch; healthy + quiescent + within-TTL reuse
 * collapses repeated reads to ONE listAgents; seq bump / unhealthy / TTL expiry
 * force a refetch; a failed refetch rejects (fail-closed); forget() drops an id
 * in place; concurrent reads merge into ONE in-flight fetch; the sequence is
 * captured BEFORE the fetch so a mutation landing mid-fetch forces the next
 * read to refetch.
 */
import { describe, expect, test, vi } from "vitest";

import {
  createLiveListReader,
  DEFAULT_LIVE_LIST_MAX_AGE_MS,
  type LiveListGuard,
} from "./live-list";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";

function record(id: string): PaseoAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "codex", sessionId: `thread-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeGuard(overrides: Partial<{ seq: number; healthy: boolean; maxAgeMs: number }> = {}) {
  const state = { seq: overrides.seq ?? 0, healthy: overrides.healthy ?? true, maxAgeMs: overrides.maxAgeMs };
  const guard: LiveListGuard = {
    getMutationSeq: () => state.seq,
    isHealthy: () => state.healthy,
    ...(state.maxAgeMs !== undefined ? { maxAgeMs: state.maxAgeMs } : {}),
  };
  return { guard, state };
}

describe("createLiveListReader without a guard (legacy backward compatibility)", () => {
  test("every read real-fetches the full list", async () => {
    const listAgents = vi.fn(async () => [record("a")]);
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway);
    await reader.read();
    await reader.read();
    await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(3);
  });

  test("the default TTL constant is 2000ms", () => {
    expect(DEFAULT_LIVE_LIST_MAX_AGE_MS).toBe(2_000);
  });
});

describe("createLiveListReader with a healthy quiescent guard", () => {
  test("first read real-fetches; repeated reads within TTL reuse ONE fetch", async () => {
    let clock = 1_000;
    const listAgents = vi.fn(async () => [record("a"), record("b")]);
    const { guard } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);

    const first = await reader.read();
    clock += 100;
    const second = await reader.read();
    clock += 500;
    const third = await reader.read();

    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(first.map((r) => r.id)).toEqual(["a", "b"]);
    expect(second.map((r) => r.id)).toEqual(["a", "b"]);
    expect(third.map((r) => r.id)).toEqual(["a", "b"]);
  });

  test("a mutation-sequence bump forces a refetch", async () => {
    let clock = 0;
    const listAgents = vi.fn(async () => [record("a")]);
    const { guard, state } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);
    await reader.read();
    state.seq += 1; // e.g. an agent_update / create / open landed
    await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  test("an unhealthy observation stream forces a refetch", async () => {
    let clock = 0;
    const listAgents = vi.fn(async () => [record("a")]);
    const { guard, state } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);
    await reader.read();
    state.healthy = false; // observation onError
    await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  test("TTL expiry (>= 2000ms) forces a refetch", async () => {
    let clock = 0;
    const listAgents = vi.fn(async () => [record("a")]);
    const { guard } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);
    await reader.read();
    clock += DEFAULT_LIVE_LIST_MAX_AGE_MS; // exactly the TTL boundary -> not reusable
    await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  test("a custom maxAgeMs overrides the default TTL", async () => {
    let clock = 0;
    const listAgents = vi.fn(async () => [record("a")]);
    const { guard } = makeGuard({ maxAgeMs: 50 });
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);
    await reader.read();
    clock += 49;
    await reader.read(); // still fresh
    expect(listAgents).toHaveBeenCalledTimes(1);
    clock += 1; // 50ms total -> expired
    await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  test("a failed refetch rejects so the caller still refuses to delete (fail-closed)", async () => {
    let clock = 0;
    const listAgents = vi
      .fn<() => Promise<PaseoAgentRecord[]>>()
      .mockResolvedValueOnce([record("a")])
      .mockRejectedValueOnce(new Error("daemon offline"));
    const { guard, state } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);
    await reader.read();
    state.seq += 1; // force a refetch
    await expect(reader.read()).rejects.toThrow("daemon offline");
  });
});

describe("forget() and in-flight merging", () => {
  test("forget removes an id from the cached list in place (no refetch)", async () => {
    let clock = 0;
    const listAgents = vi.fn(async () => [record("a"), record("b"), record("c")]);
    const { guard } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard, () => clock);
    await reader.read();
    reader.forget("b"); // this plugin's own delete
    const next = await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(next.map((r) => r.id)).toEqual(["a", "c"]);
  });

  test("concurrent reads share ONE in-flight fetch (no duplicate paginated burst)", async () => {
    const gate = deferred<PaseoAgentRecord[]>();
    const listAgents = vi.fn(() => gate.promise);
    const { guard } = makeGuard();
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard);

    const reads = [reader.read(), reader.read(), reader.read(), reader.read()];
    expect(listAgents).toHaveBeenCalledTimes(1);
    gate.resolve([record("a")]);
    const results = await Promise.all(reads);
    expect(listAgents).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result.map((r) => r.id)).toEqual(["a"]);
  });

  test("the sequence is captured BEFORE the fetch: a mid-fetch mutation forces the next refetch", async () => {
    const gate = deferred<PaseoAgentRecord[]>();
    const listAgents = vi.fn(() => gate.promise);
    const { guard, state } = makeGuard({ seq: 5 });
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard);

    const first = reader.read(); // captures seq 5, then awaits the fetch
    state.seq = 6; // a mutation lands DURING the fetch
    gate.resolve([record("a")]);
    await first;
    // The cached list predates the mutation (cache.seq 5 != live 6) -> refetch.
    listAgents.mockResolvedValueOnce([record("a"), record("b")]);
    const second = await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);
    expect(second.map((r) => r.id)).toEqual(["a", "b"]);
  });

  test("G1-ASC-02: mid-flight mutationSeq bump prevents concurrent read() from reusing stale inflight", async () => {
    const gate1 = deferred<PaseoAgentRecord[]>();
    const gate2 = deferred<PaseoAgentRecord[]>();
    const listAgents = vi
      .fn<() => Promise<PaseoAgentRecord[]>>()
      .mockImplementationOnce(() => gate1.promise)
      .mockImplementationOnce(() => gate2.promise);
    const { guard, state } = makeGuard({ seq: 1 });
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard);

    const readA = reader.read(); // seq=1
    state.seq = 2; // mutation lands while readA is in flight
    const readB = reader.read(); // MUST start a fresh fetch, not reuse readA
    expect(listAgents).toHaveBeenCalledTimes(2);

    gate1.resolve([record("a")]);
    gate2.resolve([record("a"), record("sharer")]);
    expect((await readA).map((r) => r.id)).toEqual(["a"]);
    expect((await readB).map((r) => r.id)).toEqual(["a", "sharer"]);
  });

  test("G1-ASC-02: late-resolving older fetch (smaller seqBefore) cannot overwrite newer cache", async () => {
    const gateOld = deferred<PaseoAgentRecord[]>();
    const gateNew = deferred<PaseoAgentRecord[]>();
    const listAgents = vi
      .fn<() => Promise<PaseoAgentRecord[]>>()
      .mockImplementationOnce(() => gateOld.promise)
      .mockImplementationOnce(() => gateNew.promise);
    const { guard, state } = makeGuard({ seq: 1 });
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard);

    const readOld = reader.read(); // seq=1
    state.seq = 2;
    const readNew = reader.read(); // seq=2
    gateNew.resolve([record("a"), record("sharer")]);
    await readNew;
    gateOld.resolve([record("a")]);
    await readOld;

    const cached = await reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);
    expect(cached.map((r) => r.id)).toEqual(["a", "sharer"]);
  });

  test("G1-ASC-02: mid-flight unhealthy observation prevents reusing stale inflight", async () => {
    const gate1 = deferred<PaseoAgentRecord[]>();
    const gate2 = deferred<PaseoAgentRecord[]>();
    const listAgents = vi
      .fn<() => Promise<PaseoAgentRecord[]>>()
      .mockImplementationOnce(() => gate1.promise)
      .mockImplementationOnce(() => gate2.promise);
    const { guard, state } = makeGuard({ seq: 1, healthy: true });
    const reader = createLiveListReader({ listLocalAgents: listAgents } as unknown as PaseoGateway, guard);

    const readA = reader.read();
    state.healthy = false;
    const readB = reader.read();
    expect(listAgents).toHaveBeenCalledTimes(2);

    gate1.resolve([record("a")]);
    gate2.resolve([record("a"), record("fresh")]);
    expect((await readA).map((r) => r.id)).toEqual(["a"]);
    expect((await readB).map((r) => r.id)).toEqual(["a", "fresh"]);
  });
});
