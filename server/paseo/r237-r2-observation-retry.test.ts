/**
 * R237 R2 F03 / F06 (red-first regressions):
 *  - F03: observation resync (server_info) and reconnect snapshot failures
 *    must reuse the same bounded exponential backoff retry as observation init
 *    instead of waiting for a later server_info event or a second reconnect.
 *  - F06: collectRemainingPages counts the first (already fetched) page toward
 *    MAX_PAGES; total pages fetched must be <= MAX_PAGES (never initial + 1000).
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoAgent } from "@getpaseo/client";

import {
  createPaseoGateway,
  type GatewayDaemonClient,
  type PaseoAgentRecord,
} from "./gateway";

function agentSnapshot(id: string): PaseoAgent {
  return {
    id,
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: `Title ${id}`,
    archivedAt: null,
    persistence: { provider: "antigravity", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: {},
    background: false,
    status: "idle",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as PaseoAgent;
}

function listResult(
  agents: PaseoAgent[],
  pageInfo: { hasMore: boolean; nextCursor: string | null },
) {
  return {
    requestId: "req-r2",
    subscriptionId: null,
    entries: agents.map((agent) => ({ agent, project: null })),
    pageInfo: { prevCursor: null, ...pageInfo },
  };
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-r237-r2-obs-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const waitFor = async (predicate: () => boolean, timeoutMs = 1_500): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

function makeObservationApi(
  listImpl: (options?: { subscribe?: object; page?: { cursor?: string } }) => Promise<unknown>,
) {
  const handlers: { eventUpdate: ((message: unknown) => void) | null } = { eventUpdate: null };
  const subscription = {
    subscriptionId: "sub-r2",
    subscribe: vi.fn(
      (_observer: {
        snapshot?: (snapshot: unknown) => void;
        update?: (message: unknown) => void;
      }) => () => {},
    ),
    release: vi.fn(async () => {}),
  };
  const eventsSubscription = {
    subscribe: vi.fn((observer: { update: (message: unknown) => void }) => {
      handlers.eventUpdate = observer.update;
      return () => {};
    }),
    release: vi.fn(async () => {}),
  };
  const list = vi.fn(listImpl);
  const api = {
    agents: { list },
    observeEvents: vi.fn(() => eventsSubscription),
    dispose: vi.fn(async () => {
      await subscription.release();
      await eventsSubscription.release();
    }),
  };
  return { api, list, handlers, subscription, eventsSubscription };
}

function makeDaemon() {
  const daemon = {
    isConnected: false,
    connect: vi.fn(async () => {
      daemon.isConnected = true;
    }),
    close: vi.fn(async () => {
      daemon.isConnected = false;
    }),
    deleteAgent: vi.fn(async (_agentId: string) => {}),
    listArchivedWorkspaces: vi.fn(async () => ({ workspaces: [], hasMore: false })),
    subscribe: vi.fn((_handler: (event: unknown) => void) => () => {}),
  };
  return daemon;
}

function makeGateway(
  obs: ReturnType<typeof makeObservationApi>,
  options: {
    baseDelayMs: number;
    maxDelayMs: number;
    warnLines: string[];
  },
) {
  const daemon = makeDaemon();
  const gateway = createPaseoGateway({
    paseoHome: home,
    createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    createApi: () => obs.api as never,
    logger: {
      warn: (...args: unknown[]) => {
        options.warnLines.push(args.map((value) => String(value)).join(" "));
      },
      info: () => {},
    },
    observationRetry: { baseDelayMs: options.baseDelayMs, maxDelayMs: options.maxDelayMs },
  });
  return { gateway, daemon };
}

function callbacks() {
  return {
    onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
    onUpdate: vi.fn(),
    onDeleted: vi.fn(),
    onError: vi.fn(),
  };
}

describe("R237 R2 F03: resync / reconnect failures reuse bounded exponential backoff retry", () => {
  test("R237 R2 F03: a failed server_info resync retries automatically with capped backoff and recovers without another server_info event", async () => {
    let resyncAttempts = 0;
    const obs = makeObservationApi(async (options) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("a1")], { hasMore: false, nextCursor: null }),
          subscription: obs.subscription,
          subscriptionId: "sub-r2",
        };
      }
      resyncAttempts += 1;
      if (resyncAttempts <= 3) {
        throw new Error(`resync outage #${resyncAttempts} api_key=RESYNC_SECRET_123 alice@example.com`);
      }
      return listResult([agentSnapshot("a9")], { hasMore: false, nextCursor: null });
    });
    const warnLines: string[] = [];
    const { gateway } = makeGateway(obs, { baseDelayMs: 10, maxDelayMs: 20, warnLines });
    const cb = callbacks();
    const stop = gateway.startObservation(cb);
    await waitFor(() => cb.onSnapshot.mock.calls.length >= 1);
    expect(cb.onSnapshot.mock.calls[0]![0].map((record: PaseoAgentRecord) => record.id)).toEqual(["a1"]);

    // One server_info event only; the three subsequent failures must retry by
    // themselves with delays 10ms -> 20ms -> 20ms (capped) and then recover.
    obs.handlers.eventUpdate!({ type: "status", payload: { status: "server_info" } });
    await waitFor(() => cb.onSnapshot.mock.calls.length >= 2);

    expect(resyncAttempts).toBe(4);
    expect(cb.onError).toHaveBeenCalledTimes(3);
    expect(cb.onSnapshot).toHaveBeenCalledTimes(2);
    expect(cb.onSnapshot.mock.calls[1]![0].map((record: PaseoAgentRecord) => record.id)).toEqual(["a9"]);
    const retryWarnings = warnLines.filter((line) => line.includes("retrying in"));
    expect(retryWarnings).toHaveLength(3);
    expect(retryWarnings[0]).toContain("retrying in 10ms");
    expect(retryWarnings[1]).toContain("retrying in 20ms");
    expect(retryWarnings[2]).toContain("retrying in 20ms");
    for (const line of warnLines) {
      expect(line).not.toContain("RESYNC_SECRET_123");
      expect(line).not.toContain("alice@example.com");
    }
    await stop();
    await gateway.dispose();
  });

  test("R237 R2 F03: a failed reconnect snapshot retries automatically through the same bounded backoff and recovers without another server_info event", async () => {
    let reconnectResyncAttempts = 0;
    const obs2 = makeObservationApi(async (options) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("a1")], { hasMore: false, nextCursor: null }),
          subscription: obs2.subscription,
          subscriptionId: "sub-r2",
        };
      }
      if (options?.page?.cursor === "c1") {
        throw new Error("reconnect snapshot follow-up page failed");
      }
      reconnectResyncAttempts += 1;
      if (reconnectResyncAttempts === 1) {
        throw new Error("first retry resync failed too");
      }
      return listResult([agentSnapshot("a9")], { hasMore: false, nextCursor: null });
    });
    // Reach the reconnect snapshot callback through the subscription's stored
    // snapshot observer. The test API records it on `subscribe`.
    const stored: { snapshot?: (snapshot: unknown) => void } = {};
    obs2.subscription.subscribe.mockImplementation((observer: { snapshot?: (snapshot: unknown) => void }) => {
      stored.snapshot = observer.snapshot;
      return () => {};
    });
    const warnLines2: string[] = [];
    const { gateway: gateway2 } = makeGateway(obs2, { baseDelayMs: 10, maxDelayMs: 20, warnLines: warnLines2 });
    const cb2 = callbacks();
    const stop2 = gateway2.startObservation(cb2);
    await waitFor(() => cb2.onSnapshot.mock.calls.length >= 1);
    expect(stored.snapshot).toBeTypeOf("function");
    expect(cb2.onSnapshot.mock.calls[0]![0].map((record: PaseoAgentRecord) => record.id)).toEqual(["a1"]);

    stored.snapshot!(listResult([agentSnapshot("a9")], { hasMore: true, nextCursor: "c1" }));
    await waitFor(() => cb2.onSnapshot.mock.calls.length >= 2);

    expect(reconnectResyncAttempts).toBe(2);
    expect(cb2.onError).toHaveBeenCalledTimes(2);
    expect(cb2.onSnapshot).toHaveBeenCalledTimes(2);
    expect(cb2.onSnapshot.mock.calls[1]![0].map((record: PaseoAgentRecord) => record.id)).toEqual(["a9"]);
    const retryWarnings = warnLines2.filter((line) => line.includes("retrying in"));
    expect(retryWarnings.some((line) => line.includes("snapshot restore failed") && line.includes("retrying in 10ms"))).toBe(true);
    expect(retryWarnings.some((line) => line.includes("resync failed") && line.includes("retrying in 20ms"))).toBe(true);
    await stop2();
    await gateway2.dispose();
  });

  test("R237 R2 F03: stop cancels a pending resync retry timer and emits no further attempts", async () => {
    let resyncAttempts = 0;
    const obs = makeObservationApi(async (options) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("a1")], { hasMore: false, nextCursor: null }),
          subscription: obs.subscription,
          subscriptionId: "sub-r2",
        };
      }
      resyncAttempts += 1;
      throw new Error("resync outage");
    });
    const warnLines: string[] = [];
    const { gateway } = makeGateway(obs, { baseDelayMs: 80, maxDelayMs: 160, warnLines });
    const cb = callbacks();
    const stop = gateway.startObservation(cb);
    await waitFor(() => cb.onSnapshot.mock.calls.length >= 1);
    obs.handlers.eventUpdate!({ type: "status", payload: { status: "server_info" } });
    await waitFor(() => cb.onError.mock.calls.length >= 1);
    expect(resyncAttempts).toBe(1);
    await stop();
    await new Promise((resolve) => setTimeout(resolve, 240));
    expect(resyncAttempts).toBe(1);
    expect(cb.onError).toHaveBeenCalledTimes(1);
    expect(cb.onSnapshot).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });
});

describe("R237 R2 F06: MAX_PAGES includes the first page", () => {
  function pagedObservation() {
    return makeObservationApi(async (options) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("p1")], { hasMore: true, nextCursor: "c1" }),
          subscription: undefined as never,
          subscriptionId: "sub-r2",
        };
      }
      const cursor = options?.page?.cursor ?? "";
      const pageNumber = Number(cursor.replace(/^c/, ""));
      return listResult([agentSnapshot(`p${pageNumber + 1}`)], {
        hasMore: true,
        nextCursor: `c${pageNumber + 1}`,
      });
    });
  }

  test("R237 R2 F06: an endless unique-cursor stream throws after exactly MAX_PAGES pages total (first page included) and never fetches page 1001", async () => {
    const obs = pagedObservation();
    // attach a real subscription handle to the subscribe response
    const baseList = obs.list.getMockImplementation()!;
    obs.list.mockImplementation(async (options) => {
      const result = (await baseList(options)) as Record<string, unknown>;
      if (options?.subscribe) {
        return { ...result, subscription: obs.subscription, subscriptionId: "sub-r2" };
      }
      return result;
    });
    const warnLines: string[] = [];
    const { gateway } = makeGateway(obs, { baseDelayMs: 5_000, maxDelayMs: 5_000, warnLines });
    const cb = callbacks();
    const stop = gateway.startObservation(cb);
    await waitFor(() => cb.onError.mock.calls.length >= 1 || cb.onSnapshot.mock.calls.length >= 1);

    expect(cb.onSnapshot).not.toHaveBeenCalled();
    expect(cb.onError).toHaveBeenCalledTimes(1);
    // initial subscribe page (1) + follow-up pages 2..1000 = 1000 calls total.
    expect(obs.list).toHaveBeenCalledTimes(1000);
    const cursors = obs.list.mock.calls
      .map((call) => (call[0] as { page?: { cursor?: string } } | undefined)?.page?.cursor)
      .filter((cursor): cursor is string => typeof cursor === "string");
    expect(cursors).toHaveLength(999);
    expect(cursors[0]).toBe("c1");
    expect(cursors.at(-1)).toBe("c999");
    expect(warnLines.some((line) => line.includes("1000-page cap"))).toBe(true);
    await stop();
    await gateway.dispose();
  });

  test("R237 R2 F06: exactly MAX_PAGES total pages ending hasMore:false is a complete snapshot and is emitted", async () => {
    const obs = makeObservationApi(async (options) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("p1")], { hasMore: true, nextCursor: "c1" }),
          subscription: undefined as never,
          subscriptionId: "sub-r2",
        };
      }
      const cursor = options?.page?.cursor ?? "";
      const pageNumber = Number(cursor.replace(/^c/, ""));
      // cursor cN requests page N+1. Page 1000 ends the enumeration.
      return listResult([agentSnapshot(`p${pageNumber + 1}`)], {
        hasMore: pageNumber + 1 < 1000,
        nextCursor: pageNumber + 1 < 1000 ? `c${pageNumber + 1}` : null,
      });
    });
    const baseList = obs.list.getMockImplementation()!;
    obs.list.mockImplementation(async (options) => {
      const result = (await baseList(options)) as Record<string, unknown>;
      if (options?.subscribe) {
        return { ...result, subscription: obs.subscription, subscriptionId: "sub-r2" };
      }
      return result;
    });
    const warnLines: string[] = [];
    const { gateway } = makeGateway(obs, { baseDelayMs: 5_000, maxDelayMs: 5_000, warnLines });
    const cb = callbacks();
    const stop = gateway.startObservation(cb);
    await waitFor(() => cb.onSnapshot.mock.calls.length >= 1);

    expect(cb.onError).not.toHaveBeenCalled();
    expect(cb.onSnapshot).toHaveBeenCalledTimes(1);
    const records = cb.onSnapshot.mock.calls[0]![0] as PaseoAgentRecord[];
    expect(records).toHaveLength(1000);
    expect(records[0]!.id).toBe("p1");
    expect(records[999]!.id).toBe("p1000");
    expect(obs.list).toHaveBeenCalledTimes(1000);
    expect(warnLines.some((line) => line.includes("1000-page cap"))).toBe(false);
    await stop();
    await gateway.dispose();
  });
});
