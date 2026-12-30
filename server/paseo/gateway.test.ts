import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoAgent, PaseoApi, PaseoWorkspace } from "@getpaseo/client";

import {
  agentRecordFromSnapshot,
  createPaseoGateway,
  FULL_AGENT_FILTER,
  FULL_AGENT_SORT,
  type GatewayClientConfig,
  type GatewayDaemonClient,
  type PaseoAgentRecord,
} from "./gateway";

/**
 * Task G module 1 gateway tests. Includes the scenarios migrated from the
 * former workspace-restore.test.ts (managed connection, loopback-only address,
 * credential wiring) plus full pagination, reload mapping, concurrent-connect
 * dedup and observation dispatch.
 */

function agentSnapshot(id: string, overrides: Record<string, unknown> = {}): PaseoAgent {
  return {
    id,
    provider: "codex",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: `Title ${id}`,
    archivedAt: null,
    persistence: { provider: "codex", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: {},
    background: false,
    status: "idle",
    ...overrides,
  } as unknown as PaseoAgent;
}

function listResult(
  agents: PaseoAgent[],
  pageInfo: { hasMore: boolean; nextCursor: string | null },
) {
  return {
    requestId: "req-1",
    subscriptionId: null,
    entries: agents.map((agent) => ({ agent, project: null })),
    pageInfo: { prevCursor: null, ...pageInfo },
  };
}

const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-gateway-test-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function makeFakeDaemon() {
  const client = {
    isConnected: false,
    connect: vi.fn(async () => {
      client.isConnected = true;
    }),
    close: vi.fn(async () => {
      client.isConnected = false;
    }),
    deleteAgent: vi.fn(async (_agentId: string) => {}),
    // R237 R2 F01: exact read-only `fetch_workspace_request`. Default fixture
    // has no active workspace outside the batched list, so the exact probe
    // cleanly reports null and the archive/missing path proceeds.
    fetchWorkspace: vi.fn(async (_workspaceId: string) => null),
    listArchivedWorkspaces: vi.fn(
      async (_options: {
        limit: number;
        workspaceId?: string;
        includeBackground?: boolean;
      }): Promise<{ workspaces: Array<Record<string, unknown>>; hasMore: boolean }> => ({
        workspaces: [],
        hasMore: false,
      }),
    ),
    subscribe: vi.fn((_handler: (event: unknown) => void) => () => {}),
  };
  return client;
}

describe("agentRecordFromSnapshot", () => {
  test("maps every ArchivedAgentRecord field plus the live status", () => {
    const record = agentRecordFromSnapshot(
      agentSnapshot("a1", {
        archivedAt: "2026-11-01T00:00:00.000Z",
        status: "running",
        labels: { "paseo.parent-agent-id": "parent-1" },
        background: true,
        runtimeInfo: { provider: "codex", sessionId: "native-a1" },
        waitingOn: 2,
        backgroundWork: { count: 2, runningCount: 1 },
      }),
    );
    expect(record).toEqual({
      id: "a1",
      provider: "codex",
      cwd: "C:\\project",
      workspaceId: "ws-1",
      title: "Title a1",
      archivedAt: "2026-11-01T00:00:00.000Z",
      persistence: { provider: "codex", sessionId: "native-a1" },
      runtimeInfo: { provider: "codex", sessionId: "native-a1" },
      labels: { "paseo.parent-agent-id": "parent-1" },
      background: true,
      metadata: null,
      status: "running",
      waitingOn: 2,
      backgroundWork: { count: 2, runningCount: 1 },
    });
  });

  test("normalizes missing optional fields to null/false", () => {
    const record = agentRecordFromSnapshot(
      agentSnapshot("a2", {
        workspaceId: undefined,
        title: null,
        persistence: null,
        runtimeInfo: undefined,
        labels: undefined,
        archivedAt: undefined,
      }),
    );
    expect(record.workspaceId).toBeNull();
    expect(record.title).toBeNull();
    expect(record.persistence).toBeNull();
    expect(record.runtimeInfo).toBeNull();
    expect(record.labels).toBeNull();
    expect(record.archivedAt).toBeNull();
    expect(record.background).toBe(false);
    expect(record.metadata).toBeNull();
    expect(record.waitingOn).toBeNull();
    expect(record.backgroundWork).toBeNull();
  });
});

describe("refreshLocalAgent (R237 CL-F1 read-only opted-in live refresh)", () => {
  function gatewayWithManagedApi(api: PaseoApi) {
    const daemon = makeFakeDaemon();
    const createApi = vi.fn(() => api);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi,
    });
    return { gateway, daemon };
  }

  test("maps the refreshed snapshot and never calls reload()", async () => {
    const reload = vi.fn();
    const refresh = vi.fn(async () => ({
      agent: agentSnapshot("a1", {
        archivedAt: "2026-11-01T00:00:00.000Z",
        status: "closed",
      }),
      project: null,
    }));
    const ref = vi.fn(() => ({ refresh, reload }));
    const dispose = vi.fn(async () => {});
    const api = { agents: { ref }, dispose } as unknown as PaseoApi;
    const { gateway, daemon } = gatewayWithManagedApi(api);
    const record = await gateway.refreshLocalAgent("a1");
    expect(record).toMatchObject({
      id: "a1",
      archivedAt: "2026-11-01T00:00:00.000Z",
      status: "closed",
    });
    expect(ref).toHaveBeenCalledWith("a1");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("a null refresh result (no such agent) maps to null", async () => {
    const refresh = vi.fn(async () => null);
    const dispose = vi.fn(async () => {});
    const api = { agents: { ref: () => ({ refresh }) }, dispose } as unknown as PaseoApi;
    const { gateway } = gatewayWithManagedApi(api);
    expect(await gateway.refreshLocalAgent("a1")).toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("a refresh failure propagates so the caller can fail closed", async () => {
    const refresh = vi.fn(async () => {
      throw new Error("daemon offline");
    });
    const dispose = vi.fn(async () => {});
    const api = { agents: { ref: () => ({ refresh }) }, dispose } as unknown as PaseoApi;
    const { gateway } = gatewayWithManagedApi(api);
    await expect(gateway.refreshLocalAgent("a1")).rejects.toThrow("daemon offline");
    expect(dispose).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("an unsafe agent id is refused before any RPC", async () => {
    const ref = vi.fn();
    const dispose = vi.fn(async () => {});
    const api = { agents: { ref }, dispose } as unknown as PaseoApi;
    const { gateway, daemon } = gatewayWithManagedApi(api);
    await expect(gateway.refreshLocalAgent("../evil")).rejects.toThrow(
      /Refusing unsafe Paseo agent ID/,
    );
    expect(ref).not.toHaveBeenCalled();
    expect(daemon.connect).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    await gateway.dispose();
  });
});

describe("listAgents pagination", () => {
  test("pulls every page through the official filter and maps all records", async () => {
    const pages = [
      listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "c1" }),
      listResult([agentSnapshot("a2")], { hasMore: true, nextCursor: "c2" }),
      listResult([agentSnapshot("a3", { archivedAt: "2026-11-01T00:00:00.000Z" })], {
        hasMore: false,
        nextCursor: null,
      }),
    ];
    const list = vi.fn(
      async (_options?: {
        filter?: unknown;
        sort?: Array<{ key: string; direction: string }>;
        page?: { limit: number; cursor?: string };
      }) =>
        pages.shift()!,
    );
    const paseo = { agents: { list } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });

    const records = await gateway.listAgents(paseo);

    expect(records.map((record) => record.id)).toEqual(["a1", "a2", "a3"]);
    expect(records[2]!.archivedAt).toBe("2026-11-01T00:00:00.000Z");
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[0]![0]).toMatchObject({
      filter: FULL_AGENT_FILTER,
      sort: FULL_AGENT_SORT,
    });
    expect(FULL_AGENT_SORT).toEqual([{ key: "created_at", direction: "asc" }]);
    for (const call of list.mock.calls) {
      expect(call[0]!.sort).toEqual([{ key: "created_at", direction: "asc" }]);
    }
    expect(list.mock.calls[0]![0]!.page).toEqual({ limit: 200 });
    expect(list.mock.calls[1]![0]!.page).toEqual({ limit: 200, cursor: "c1" });
    expect(list.mock.calls[2]![0]!.page).toEqual({ limit: 200, cursor: "c2" });
    expect(FULL_AGENT_FILTER).toEqual({
      includeArchived: true,
      includeBackground: true,
      includeInternal: false,
    });
    await gateway.dispose();
  });

  test("a single non-paged response returns immediately", async () => {
    const list = vi.fn(async () =>
      listResult([agentSnapshot("a1")], { hasMore: false, nextCursor: null }),
    );
    const paseo = { agents: { list } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });
    expect((await gateway.listAgents(paseo)).map((r) => r.id)).toEqual(["a1"]);
    expect(list).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("R237: hasMore without a nextCursor fails closed instead of returning a partial list", async () => {
    const list = vi.fn(async () =>
      listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: null }),
    );
    const paseo = { agents: { list } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });
    await expect(gateway.listAgents(paseo)).rejects.toThrow(/incomplete|nextCursor/i);
    expect(list).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("a stalled repeated cursor fails loudly instead of spinning", async () => {
    const list = vi.fn(async () =>
      listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "same" }),
    );
    const paseo = { agents: { list } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });
    await expect(gateway.listAgents(paseo)).rejects.toThrow(/stalled/);
    await gateway.dispose();
  });
});

describe("managed local connection", () => {
  test("deleteAgent lazily connects once with the gateway client identity", async () => {
    const daemon = makeFakeDaemon();
    const factory = vi.fn((_address: string, _config: GatewayClientConfig) => daemon as unknown as GatewayDaemonClient);
    const gateway = createPaseoGateway({ paseoHome: home, createDaemonClient: factory });

    await gateway.deleteAgent("agent-1");

    expect(factory).toHaveBeenCalledTimes(1);
    const [address, config] = factory.mock.calls[0]!;
    expect(address).toBe("127.0.0.1:7777");
    expect(config).toMatchObject({
      clientId: "archived-session-cleanup-gateway",
      clientType: "cli",
      connectTimeoutMs: 5_000,
      reconnect: { enabled: true },
      suppressSendErrors: true,
    });
    expect("legacyLocalCredential" in config).toBe(false);
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    expect(daemon.deleteAgent).toHaveBeenCalledWith("agent-1");
    await gateway.dispose();
    expect(daemon.close).toHaveBeenCalledTimes(1);
  });

  test("concurrent deletes share one connect (dedup)", async () => {
    const daemon = makeFakeDaemon();
    let releaseConnect!: () => void;
    daemon.connect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseConnect = () => {
            daemon.isConnected = true;
            resolve();
          };
        }),
    );
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });

    const first = gateway.deleteAgent("agent-1");
    const second = gateway.deleteAgent("agent-2");
    await flush(2);
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    releaseConnect();
    await Promise.all([first, second]);

    expect(daemon.deleteAgent.mock.calls.map((call) => call[0])).toEqual(["agent-1", "agent-2"]);
    await gateway.dispose();
  });

  test("reconnects on demand after the connection dropped", async () => {
    const daemon = makeFakeDaemon();
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });
    await gateway.deleteAgent("agent-1");
    daemon.isConnected = false; // transport drop
    await gateway.deleteAgent("agent-2");
    expect(daemon.connect).toHaveBeenCalledTimes(2);
    await gateway.dispose();
  });

  test("a failed first connect releases the instance; the next attempt re-reads paseo.pid", async () => {
    const failedDaemon = makeFakeDaemon();
    failedDaemon.connect.mockRejectedValue(new Error("connect refused"));
    const freshDaemon = makeFakeDaemon();
    const factory = vi.fn((_address: string, _config: GatewayClientConfig) => freshDaemon as unknown as GatewayDaemonClient);
    factory.mockReturnValueOnce(failedDaemon as unknown as GatewayDaemonClient);
    const gateway = createPaseoGateway({ paseoHome: home, createDaemonClient: factory });

    await expect(gateway.deleteAgent("agent-1")).rejects.toThrow("connect refused");
    expect(failedDaemon.close).toHaveBeenCalledTimes(1);

    // The daemon restarted on a new port: the pid file now advertises it.
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:8888" }), "utf8");
    await gateway.deleteAgent("agent-1");

    expect(factory).toHaveBeenCalledTimes(2);
    expect(factory.mock.calls[1]![0]).toBe("127.0.0.1:8888");
    expect(freshDaemon.deleteAgent).toHaveBeenCalledWith("agent-1");
    expect(failedDaemon.deleteAgent).not.toHaveBeenCalled();

    // The fresh instance stays managed: the next delete reuses it without reconnecting.
    await gateway.deleteAgent("agent-2");
    expect(factory).toHaveBeenCalledTimes(2);
    expect(freshDaemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("concurrent callers sharing a failed connect all see the error and recover together", async () => {
    const failedDaemon = makeFakeDaemon();
    let releaseConnect!: (error?: Error) => void;
    failedDaemon.connect.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          releaseConnect = (error) => reject(error ?? new Error("connect refused"));
        }),
    );
    const freshDaemon = makeFakeDaemon();
    const factory = vi.fn((_address: string, _config: GatewayClientConfig) => freshDaemon as unknown as GatewayDaemonClient);
    factory.mockReturnValueOnce(failedDaemon as unknown as GatewayDaemonClient);
    const gateway = createPaseoGateway({ paseoHome: home, createDaemonClient: factory });

    const first = gateway.deleteAgent("agent-1");
    const second = gateway.deleteAgent("agent-2");
    await flush(2);
    expect(factory).toHaveBeenCalledTimes(1);
    releaseConnect();
    await expect(first).rejects.toThrow("connect refused");
    await expect(second).rejects.toThrow("connect refused");

    await gateway.deleteAgent("agent-2");
    expect(factory).toHaveBeenCalledTimes(2);
    expect(freshDaemon.deleteAgent).toHaveBeenCalledWith("agent-2");
    await gateway.dispose();
  });

  test.each(["../evil", "--force", "a/b"])("refuses unsafe id %s before connecting", async (badId) => {
    const daemon = makeFakeDaemon();
    const factory = vi.fn(() => daemon as unknown as GatewayDaemonClient);
    const gateway = createPaseoGateway({ paseoHome: home, createDaemonClient: factory });
    await expect(gateway.deleteAgent(badId)).rejects.toThrow(/unsafe/);
    expect(factory).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("propagates daemon rejection without retrying", async () => {
    const daemon = makeFakeDaemon();
    daemon.deleteAgent.mockRejectedValue(new Error("Daemon rejected delete"));
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });
    await expect(gateway.deleteAgent("agent-1")).rejects.toThrow("Daemon rejected delete");
    expect(daemon.deleteAgent).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("dispose closes once and later calls fail closed", async () => {
    const daemon = makeFakeDaemon();
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });
    await gateway.deleteAgent("agent-1");
    await gateway.dispose();
    await gateway.dispose();
    expect(daemon.close).toHaveBeenCalledTimes(1);
    await expect(gateway.deleteAgent("agent-2")).rejects.toThrow(/disposed/);
  });

  test("P2-D: dispose during an in-flight connect closes the instance and fails the pending call closed", async () => {
    const daemon = makeFakeDaemon();
    let releaseConnect!: () => void;
    daemon.connect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseConnect = () => {
            daemon.isConnected = true;
            resolve();
          };
        }),
    );
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });

    const pendingDelete = gateway.deleteAgent("agent-1");
    await flush(2);
    expect(daemon.connect).toHaveBeenCalledTimes(1);

    // Dispose while the connect is still in flight, then let it resolve.
    const disposing = gateway.dispose();
    releaseConnect();
    await disposing;

    // The in-flight operation fails closed and the instance is closed exactly once.
    await expect(pendingDelete).rejects.toThrow(/disposed/);
    expect(daemon.close).toHaveBeenCalledTimes(1);
    expect(daemon.deleteAgent).not.toHaveBeenCalled();
  });

  test("refuses a non-loopback daemon address before constructing a client", async () => {
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "192.168.1.5:6767" }), "utf8");
    const factory = vi.fn();
    const gateway = createPaseoGateway({ paseoHome: home, createDaemonClient: factory });
    await expect(gateway.deleteAgent("agent-1")).rejects.toThrow(/loopback/);
    expect(factory).not.toHaveBeenCalled();
    await gateway.dispose();
  });
});

describe("startObservation", () => {
  // Dispatch 100-A stability hardening: poll for the expected mock call count
  // instead of a fixed sleep, so scheduler jitter under parallel load cannot
  // flake the recovery counts. Every assertion is unchanged; negative "no
  // further retry" windows keep their fixed sleeps. The 3s deadline fails fast
  // into the real count assertion instead of the 5s test timeout.
  const waitForMockCalls = async (mock: ReturnType<typeof vi.fn>, count: number) => {
    const deadline = Date.now() + 3_000;
    while (mock.mock.calls.length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  function makeObservationApi(initialAgents: PaseoAgent[]) {
    const handlers: {
      update: ((message: unknown) => void) | null;
      snapshot: ((snapshot: unknown) => void) | null;
      eventsUpdate: ((message: unknown) => void) | null;
    } = { update: null, snapshot: null, eventsUpdate: null };
    // R17 R2-1: align the double with the real 0.22.0 SDK contract
    // (@getpaseo/client connection/owned.js): subscribing a RELEASED handle throws
    // synchronously, and every subscribed list creates a FRESH handle.
    const makeSubscription = () => {
      let released = false;
      return {
        subscriptionId: "sub-1",
        ready: Promise.resolve(listResult(initialAgents, { hasMore: false, nextCursor: null })),
        subscribe: vi.fn((observer: { update: (m: unknown) => void; snapshot: (s: unknown) => void }) => {
          if (released) throw new Error("Subscription released");
          handlers.update = observer.update;
          handlers.snapshot = observer.snapshot;
          return () => {};
        }),
        release: vi.fn(async () => {
          released = true;
        }),
      };
    };
    const subscription = makeSubscription();
    const subscriptions = [subscription];
    let subscribedListCalls = 0;
    const eventsSubscription = {
      subscriptionId: "ev-1",
      ready: Promise.resolve({}),
      subscribe: vi.fn((observer: { update: (m: unknown) => void }) => {
        handlers.eventsUpdate = observer.update;
        return () => {};
      }),
      release: vi.fn(async () => {}),
    };
    const list = vi.fn(async (options?: { subscribe?: object }) => {
      const base = listResult(initialAgents, { hasMore: false, nextCursor: null });
      if (options?.subscribe) {
        subscribedListCalls += 1;
        // The first handle stays exposed as `subscription` for existing assertions;
        // later subscribed lists return fresh handles like the real SDK.
        const sub = subscribedListCalls === 1 ? subscription : makeSubscription();
        if (subscribedListCalls > 1) subscriptions.push(sub);
        return { ...base, subscription: sub, subscriptionId: "sub-1" };
      }
      return base;
    });
    const api = {
      agents: { list, ref: vi.fn() },
      observeEvents: vi.fn(() => eventsSubscription),
      // ASC-02: faithful SDK contract — dispose releases every API-owned
      // subscription handle (the gateway no longer releases them separately).
      dispose: vi.fn(async () => {
        await Promise.all([
          ...subscriptions.map((sub) => sub.release()),
          eventsSubscription.release(),
        ]);
      }),
    };
    return { api, handlers, subscription, subscriptions, eventsSubscription, list };
  }

  function makeGatewayWithObservation(initialAgents: PaseoAgent[]) {
    const daemon = makeFakeDaemon();
    let daemonEventHandler: ((event: unknown) => void) | null = null;
    daemon.subscribe.mockImplementation((handler: (event: unknown) => void) => {
      daemonEventHandler = handler;
      return () => {};
    });
    const obs = makeObservationApi(initialAgents);
    const createApi = vi.fn((_client: GatewayDaemonClient, _signal: AbortSignal) => obs.api as unknown as PaseoApi);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi,
    });
    const callbacks = {
      onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
      onUpdate: vi.fn((_record: PaseoAgentRecord) => {}),
      onDeleted: vi.fn((_agentId: string) => {}),
      onError: vi.fn((_error: unknown) => {}),
    };
    return { gateway, daemon, obs, callbacks, createApi, emitDaemonEvent: (e: unknown) => daemonEventHandler?.(e) };
  }

  test("dispatches the initial full snapshot, upserts and both deletion shapes", async () => {
    const { gateway, obs, callbacks, emitDaemonEvent } = makeGatewayWithObservation([
      agentSnapshot("a1"),
      agentSnapshot("a2"),
    ]);
    const stop = gateway.startObservation(callbacks);
    await flush();

    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot.mock.calls[0]![0].map((r) => r.id)).toEqual(["a1", "a2"]);

    obs.handlers.update!({
      type: "agent_update",
      payload: { kind: "upsert", agent: agentSnapshot("a3", { status: "running" }) },
    });
    expect(callbacks.onUpdate).toHaveBeenCalledTimes(1);
    expect(callbacks.onUpdate.mock.calls[0]![0]).toMatchObject({ id: "a3", status: "running" });

    obs.handlers.update!({ type: "agent_update", payload: { kind: "remove", agentId: "a1" } });
    expect(callbacks.onDeleted).toHaveBeenCalledWith("a1");

    emitDaemonEvent({ type: "agent_deleted", agentId: "a2" });
    expect(callbacks.onDeleted).toHaveBeenCalledWith("a2");
    expect(callbacks.onError).not.toHaveBeenCalled();

    stop();
    await gateway.dispose();
  });

  test("merges follow-up pages so the initial snapshot is complete", async () => {
    const { gateway, obs, callbacks } = makeGatewayWithObservation([agentSnapshot("a1")]);
    // First (subscribed) page is partial; the plain list returns page two.
    obs.list.mockImplementation(async (options?: { subscribe?: object; page?: { cursor?: string } }) => {
      if (options?.subscribe) {
        const base = listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "c1" });
        return { ...base, subscription: obs.subscription, subscriptionId: "sub-1" };
      }
      if (options?.page?.cursor === "c1") {
        return listResult([agentSnapshot("a2")], { hasMore: false, nextCursor: null });
      }
      return listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "c1" });
    });
    gateway.startObservation(callbacks);
    await flush();
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot.mock.calls[0]![0].map((r) => r.id)).toEqual(["a1", "a2"]);
    await gateway.dispose();
  });

  test("reconnect snapshot and server_info resync both re-emit full state", async () => {
    const { gateway, obs, callbacks } = makeGatewayWithObservation([agentSnapshot("a1")]);
    gateway.startObservation(callbacks);
    await flush();
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);

    obs.handlers.snapshot!(listResult([agentSnapshot("a9")], { hasMore: false, nextCursor: null }));
    await flush();
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(2);
    expect(callbacks.onSnapshot.mock.calls[1]![0].map((r) => r.id)).toEqual(["a9"]);

    obs.handlers.eventsUpdate!({ type: "status", payload: { status: "server_info" } });
    await flush();
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(3);
    await gateway.dispose();
  });

  test("observation reuses the SAME managed daemon client", async () => {
    const { gateway, daemon, createApi } = makeGatewayWithObservation([agentSnapshot("a1")]);
    await gateway.deleteAgent("agent-0");
    gateway.startObservation({ onSnapshot: () => {}, onUpdate: () => {}, onDeleted: () => {} });
    await flush();
    expect(createApi).toHaveBeenCalledTimes(1);
    expect(createApi.mock.calls[0]![0]).toBe(daemon);
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("stop releases subscriptions; dispose also stops observation and closes", async () => {
    const { gateway, obs, callbacks } = makeGatewayWithObservation([agentSnapshot("a1")]);
    const stop = gateway.startObservation(callbacks);
    await flush();
    await stop();
    expect(obs.subscription.release).toHaveBeenCalledTimes(1);
    expect(obs.eventsSubscription.release).toHaveBeenCalledTimes(1);

    // After stop, events no longer reach the callbacks.
    obs.handlers.update!({ type: "agent_update", payload: { kind: "remove", agentId: "a1" } });
    expect(callbacks.onDeleted).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("setup failure surfaces through onError instead of crashing", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValue(new Error("daemon offline"));
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      logger: { warn: () => {} },
    });
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    await flush();
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("G1-12: a throwing onError does not break the retry chain or escape as unhandledRejection", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const obs = makeObservationApi([agentSnapshot("a1")]);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 50, maxDelayMs: 100 },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const callbacks = {
        onSnapshot: vi.fn(),
        onUpdate: vi.fn(),
        onDeleted: vi.fn(),
        onError: vi.fn(() => { throw new Error("onError boom"); }),
      };
      gateway.startObservation(callbacks);
      await flush(2);
      expect(callbacks.onError).toHaveBeenCalledTimes(1);
      await waitForMockCalls(daemon.connect as ReturnType<typeof vi.fn>, 2);
      await flush(2);
      expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);
      expect(daemon.connect).toHaveBeenCalledTimes(2);
      await gateway.dispose();
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
    await flush(2);
    expect(unhandled).toHaveLength(0);
  });

  test("G1-12: onError that synchronously stops observation leaves no stray retry timer", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValue(new Error("daemon offline"));
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 50, maxDelayMs: 50 },
    });
    let stop: () => void = () => {};
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(() => { stop(); }),
    };
    stop = gateway.startObservation(callbacks);
    await flush(2);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    const connectCalls = (daemon.connect as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    await flush(2);
    expect((daemon.connect as ReturnType<typeof vi.fn>).mock.calls.length).toBe(connectCalls);
    await gateway.dispose();
  });

  test("G1-12: collectRemainingPages reaching the page cap logs an incomplete-snapshot warning", async () => {
    const daemon = makeFakeDaemon();
    const obs = makeObservationApi([agentSnapshot("a1")]);
    let pageCalls = 0;
    obs.list.mockImplementation(async (options?: { subscribe?: object }) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "c0" }),
          subscription: obs.subscription,
          subscriptionId: "sub-1",
        };
      }
      pageCalls += 1;
      return listResult([agentSnapshot(`a${pageCalls}`)], { hasMore: true, nextCursor: `c${pageCalls}` });
    });
    const warnLines: string[] = [];
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: (...args: unknown[]) => { warnLines.push(args.map((a) => String(a)).join(" ")); } },
    });
    const callbacks = { onSnapshot: vi.fn(), onUpdate: vi.fn(), onDeleted: vi.fn(), onError: vi.fn() };
    gateway.startObservation(callbacks);
    await flush(3);
    expect(warnLines.some((line) => line.includes("page cap"))).toBe(true);
    await gateway.dispose();
  });

  test("P2-D: observation init failure retries with bounded backoff and recovers", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const obs = makeObservationApi([agentSnapshot("a1")]);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 100, maxDelayMs: 200 },
    });
    const callbacks = {
      onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    await flush(2);
    // First attempt failed and scheduled a retry; no snapshot yet.
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot).not.toHaveBeenCalled();

    // Let the backoff elapse; the second attempt connects and emits the snapshot.
    await waitForMockCalls(daemon.connect as ReturnType<typeof vi.fn>, 2);
    await flush(2);
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot.mock.calls[0]![0].map((r) => r.id)).toEqual(["a1"]);
    expect(daemon.connect).toHaveBeenCalledTimes(2);
    await gateway.dispose();
  });

  test("R16 B1-1: observation init keeps retrying beyond the former attempt budget and recovers without duplicate listeners", async () => {
    const daemon = makeFakeDaemon();
    // Fail the first 8 connects — more than the former 5-attempt / ~15s budget —
    // then succeed. The old give-up branch left observation dead until reload.
    for (let i = 0; i < 8; i += 1) daemon.connect.mockRejectedValueOnce(new Error("daemon offline"));
    let daemonEventHandler: ((event: unknown) => void) | null = null;
    daemon.subscribe.mockImplementation((handler: (event: unknown) => void) => {
      daemonEventHandler = handler;
      return () => {};
    });
    const obs = makeObservationApi([agentSnapshot("a1")]);
    const createApi = vi.fn((_client: GatewayDaemonClient, _signal: AbortSignal) => obs.api as unknown as PaseoApi);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi,
      logger: { warn: () => {}, info: () => {} },
      observationRetry: { baseDelayMs: 1, maxDelayMs: 2 },
    });
    const callbacks = {
      onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    // Let all 8 failures plus the 9th (successful) attempt elapse (tiny delays).
    await waitForMockCalls(daemon.connect as ReturnType<typeof vi.fn>, 9);
    await flush();

    // Observation recovered: one snapshot, exactly one successful setup.
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot.mock.calls[0]![0].map((r) => r.id)).toEqual(["a1"]);
    expect(daemon.connect).toHaveBeenCalledTimes(9);
    expect(callbacks.onError).toHaveBeenCalledTimes(8);
    expect(createApi).toHaveBeenCalledTimes(1);
    // Each listener registered exactly once — no duplication across the retries.
    expect(obs.subscription.subscribe).toHaveBeenCalledTimes(1);
    expect(obs.eventsSubscription.subscribe).toHaveBeenCalledTimes(1);
    expect(daemon.subscribe).toHaveBeenCalledTimes(1);

    // Post-recovery dispatch fires once per event, proving no duplicate handlers.
    daemonEventHandler!({ type: "agent_deleted", agentId: "a1" });
    expect(callbacks.onDeleted).toHaveBeenCalledTimes(1);
    expect(callbacks.onDeleted).toHaveBeenCalledWith("a1");
    obs.handlers.eventsUpdate!({ type: "status", payload: { status: "server_info" } });
    await flush();
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(2); // initial + one resync
    await gateway.dispose();
  });

  test("R16 B1-1: a partially-built observation is released before retry so listeners are never duplicated", async () => {
    const daemon = makeFakeDaemon();
    const releases: Array<ReturnType<typeof vi.fn>> = [];
    let daemonEventHandler: ((event: unknown) => void) | null = null;
    daemon.subscribe.mockImplementation((handler: (event: unknown) => void) => {
      daemonEventHandler = handler;
      const rel = vi.fn();
      releases.push(rel);
      return rel;
    });
    const obs = makeObservationApi([agentSnapshot("a1")]);
    // First setup registers the list subscription + agent_deleted, then fails at
    // observeEvents; the retry must release those partial registrations first.
    obs.api.observeEvents.mockImplementationOnce(() => {
      throw new Error("events unavailable");
    });
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {}, info: () => {} },
      observationRetry: { baseDelayMs: 1, maxDelayMs: 2 },
    });
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    // The failed attempt keeps the connected client; the retry re-registers
    // the agent_deleted handler, so subscribe (not connect) counts attempts.
    await waitForMockCalls(daemon.subscribe as ReturnType<typeof vi.fn>, 2);
    await flush();

    // Two setup attempts ran; the first one's partial registrations were released.
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(daemon.subscribe).toHaveBeenCalledTimes(2);
    expect(releases[0]).toHaveBeenCalledTimes(1); // first agent_deleted handler released
    expect(obs.subscription.release).toHaveBeenCalledTimes(1); // first list subscription released
    expect(obs.eventsSubscription.subscribe).toHaveBeenCalledTimes(1); // only the successful attempt
    expect(callbacks.onSnapshot).toHaveBeenCalled();
    // The SECOND handler is the only live one: one dispatch, not two.
    daemonEventHandler!({ type: "agent_deleted", agentId: "a9" });
    expect(callbacks.onDeleted).toHaveBeenCalledTimes(1);
    expect(callbacks.onDeleted).toHaveBeenCalledWith("a9");
    await gateway.dispose();
  });

  test("P2-D: stop during the backoff window cancels the pending retry", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValue(new Error("daemon offline"));
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 150, maxDelayMs: 150 },
    });
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    const stop = gateway.startObservation(callbacks);
    await flush(2);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flush(2);
    // The scheduled retry was cancelled: no further connect attempts.
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("R17 R2-1: stop during snapshot pagination releases the subscription and registers no listeners", async () => {
    const daemon = makeFakeDaemon();
    const obs = makeObservationApi([agentSnapshot("a1")]);
    // Gate the SECOND page so setup is provably inside emitSnapshot's pagination await
    // when stop() runs. The explicit stopped recheck (not the SDK throw-on-released
    // fallback) must prevent every post-snapshot registration.
    let openPage2!: () => void;
    const page2Gate = new Promise<void>((resolve) => {
      openPage2 = resolve;
    });
    let signalPage2Entered!: () => void;
    const page2Entered = new Promise<void>((resolve) => {
      signalPage2Entered = resolve;
    });
    obs.list.mockImplementation(
      async (options?: { subscribe?: object; page?: { cursor?: string } }) => {
        if (options?.subscribe) {
          const base = listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "c1" });
          return { ...base, subscription: obs.subscription, subscriptionId: "sub-1" };
        }
        if (options?.page?.cursor === "c1") {
          signalPage2Entered();
          await page2Gate;
          return listResult([agentSnapshot("a2")], { hasMore: false, nextCursor: null });
        }
        return listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: "c1" });
      },
    );
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {}, info: () => {} },
    });
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    const stop = gateway.startObservation(callbacks);
    await page2Entered;
    stop();
    openPage2();
    await flush();

    // No listener registration may happen after stop — the explicit recheck returns first.
    expect(obs.subscription.subscribe).not.toHaveBeenCalled();
    expect(daemon.subscribe).not.toHaveBeenCalled();
    expect(obs.api.observeEvents).not.toHaveBeenCalled();
    // The subscription is released (stop releases it; the stopped branch is idempotent).
    expect(obs.subscription.release).toHaveBeenCalled();
    expect(callbacks.onSnapshot).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("R17 R2-5: init failure logs throttle at first + every 10th, redact secrets, and log one recovery", async () => {
    const daemon = makeFakeDaemon();
    // 11 consecutive connect failures (> the throttle window), then success.
    for (let i = 0; i < 11; i += 1) {
      daemon.connect.mockRejectedValueOnce(new Error("daemon offline api_key=SUPERSECRETVALUE123"));
    }
    const warnLines: string[] = [];
    const infoLines: string[] = [];
    const obs = makeObservationApi([agentSnapshot("a1")]);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: {
        warn: (...args: unknown[]) => {
          warnLines.push(args.map((a) => String(a)).join(" "));
        },
        info: (...args: unknown[]) => {
          infoLines.push(args.map((a) => String(a)).join(" "));
        },
      },
      observationRetry: { baseDelayMs: 1, maxDelayMs: 2 },
    });
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    await waitForMockCalls(daemon.connect as ReturnType<typeof vi.fn>, 12);
    await flush();

    expect(daemon.connect).toHaveBeenCalledTimes(12);
    expect(callbacks.onError).toHaveBeenCalledTimes(11);
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);

    // Throttle: exactly the 1st and the 10th failure log; #2..#9 and #11 stay silent.
    const unavailable = warnLines.filter((line) => line.includes("observation unavailable"));
    expect(unavailable).toHaveLength(2);
    expect(unavailable[0]).toContain("attempt 1)");
    expect(unavailable[1]).toContain("attempt 10)");

    // Redaction: the credential material never reaches any log line.
    for (const line of [...warnLines, ...infoLines]) {
      expect(line).not.toContain("SUPERSECRETVALUE123");
    }
    expect(unavailable[0]).toContain("api_key=<REDACTED>");

    // Recovery: exactly one recovery line naming the failed-attempt streak
    // (11 failed attempts, then the 12th attempt succeeds).
    const recovered = infoLines.filter((line) => line.includes("recovered"));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain("11 failed attempt(s)");
    await gateway.dispose();
  });

  test("G1-06: a throwing onError on the server_info resync path does not escape as unhandledRejection", async () => {
    const daemon = makeFakeDaemon();
    const obs = makeObservationApi([agentSnapshot("a1")]);
    const originalList = obs.list.getMockImplementation()!;
    let failResync = true;
    obs.list.mockImplementation(async (options?: { subscribe?: object }) => {
      // resync uses the plain (non-subscribe) list; setup keeps working.
      if (!options?.subscribe && failResync) throw new Error("resync list failed");
      return originalList(options);
    });
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {} },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const callbacks = {
        onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
        onUpdate: vi.fn(),
        onDeleted: vi.fn(),
        onError: vi.fn(() => {
          throw new Error("onError boom");
        }),
      };
      gateway.startObservation(callbacks);
      await flush();
      expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);

      // Daemon restart resync fails; the throwing onError must stay contained.
      obs.handlers.eventsUpdate!({ type: "status", payload: { status: "server_info" } });
      await flush();
      expect(callbacks.onError).toHaveBeenCalledTimes(1);

      // The observation stays alive: a later successful resync re-emits state.
      failResync = false;
      obs.handlers.eventsUpdate!({ type: "status", payload: { status: "server_info" } });
      await flush();
      expect(callbacks.onSnapshot).toHaveBeenCalledTimes(2);
      await gateway.dispose();
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
    await flush(2);
    expect(unhandled).toHaveLength(0);
  });

  test("G1-06: a throwing onError on the reconnect snapshot path does not escape as unhandledRejection", async () => {
    const daemon = makeFakeDaemon();
    const obs = makeObservationApi([agentSnapshot("a1")]);
    obs.list.mockImplementation(async (options?: { subscribe?: object; page?: { cursor?: string } }) => {
      if (options?.subscribe) {
        return {
          ...listResult([agentSnapshot("a1")], { hasMore: false, nextCursor: null }),
          subscription: obs.subscription,
          subscriptionId: "sub-1",
        };
      }
      // The reconnect snapshot's follow-up page fails.
      if (options?.page?.cursor === "c1") throw new Error("page fetch failed");
      return listResult([agentSnapshot("a1")], { hasMore: false, nextCursor: null });
    });
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {} },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const callbacks = {
        onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
        onUpdate: vi.fn((_record: PaseoAgentRecord) => {}),
        onDeleted: vi.fn(),
        onError: vi.fn(() => {
          throw new Error("onError boom");
        }),
      };
      const stop = gateway.startObservation(callbacks);
      await flush();
      expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);

      // Reconnect restore: a partial snapshot whose remaining page fails.
      obs.handlers.snapshot!(listResult([agentSnapshot("a9")], { hasMore: true, nextCursor: "c1" }));
      await flush();
      expect(callbacks.onError).toHaveBeenCalledTimes(1);

      // Observation still dispatches live updates afterwards (chain intact).
      obs.handlers.update!({
        type: "agent_update",
        payload: { kind: "upsert", agent: agentSnapshot("a2") },
      });
      expect(callbacks.onUpdate).toHaveBeenCalledTimes(1);
      stop();
      await gateway.dispose();
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
    await flush(2);
    expect(unhandled).toHaveLength(0);
  });
});

describe("resolveWorkspaceStatuses (W3: official workspace membership)", () => {
  function workspaceDescriptor(id: string, overrides: Record<string, unknown> = {}): PaseoWorkspace {
    return { id, background: false, ...overrides } as unknown as PaseoWorkspace;
  }

  function workspaceListResult(
    entries: PaseoWorkspace[],
    pageInfo: { hasMore: boolean; nextCursor: string | null },
  ) {
    return {
      requestId: "req-ws",
      subscriptionId: null,
      entries,
      pageInfo: { prevCursor: null, ...pageInfo },
    };
  }

  function archivedWorkspaceRow(workspaceId: string) {
    return {
      workspaceId,
      projectId: "proj-1",
      projectName: "Project 1",
      name: workspaceId,
      branch: null,
      archivedAt: "2026-11-01T00:00:00.000Z",
      agents: [],
    };
  }

  type WorkspaceListOptions = {
    includeBackground?: boolean;
    filter?: Record<string, unknown>;
    page?: { limit: number; cursor?: string };
  };

  function makeMembershipGateway(
    list: ReturnType<typeof vi.fn>,
    daemon: ReturnType<typeof makeFakeDaemon>,
  ) {
    const paseo = { workspaces: { list } } as unknown as PaseoApi;
    // G1-05: the active workspace list rides the opted-in managed connection;
    // the injected API factory serves the same paginated list mock.
    const api = { workspaces: { list }, dispose: vi.fn(async () => {}) };
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => api as unknown as PaseoApi,
    });
    return { paseo, gateway };
  }

  test("active workspaces across pages (background included) are never orphans", async () => {
    const pages = [
      workspaceListResult([workspaceDescriptor("ws-a")], { hasMore: true, nextCursor: "c1" }),
      workspaceListResult([workspaceDescriptor("ws-bg", { background: true })], {
        hasMore: false,
        nextCursor: null,
      }),
    ];
    const list = vi.fn(async (_options?: WorkspaceListOptions) => pages.shift()!);
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-a", "ws-bg"]);

    expect([...resolution.statuses.entries()]).toEqual([
      ["ws-a", "active"],
      ["ws-bg", "active"],
    ]);
    expect(resolution.warnings).toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0]![0]).toMatchObject({
      includeBackground: true,
      filter: { includeBackground: true, includeInternal: false },
      page: { limit: 200 },
    });
    expect(list.mock.calls[1]![0]!.page).toEqual({ limit: 200, cursor: "c1" });
    // G1-05: active membership rides the managed connection but needs no archive probe.
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("an exact archive hit is archived; a successful empty query is missing", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    daemon.listArchivedWorkspaces.mockImplementation(
      async (options: { workspaceId?: string }) =>
        options.workspaceId === "ws-archived"
          ? { workspaces: [archivedWorkspaceRow("ws-archived")], hasMore: false }
          : { workspaces: [], hasMore: false },
    );
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-archived", "ws-gone"]);

    expect(resolution.statuses.get("ws-archived")).toBe("archived");
    expect(resolution.statuses.get("ws-gone")).toBe("missing");
    expect(resolution.warnings).toEqual([]);
    expect(daemon.listArchivedWorkspaces).toHaveBeenCalledTimes(2);
    expect(daemon.listArchivedWorkspaces.mock.calls[0]![0]).toEqual({
      workspaceId: "ws-archived",
      limit: 1,
      includeBackground: true,
    });
    expect(daemon.listArchivedWorkspaces.mock.calls[1]![0]).toEqual({
      workspaceId: "ws-gone",
      limit: 1,
      includeBackground: true,
    });
    // Both probes share ONE managed connection.
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("a non-matching archive row never passes as an exact hit", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    daemon.listArchivedWorkspaces.mockResolvedValue({
      workspaces: [archivedWorkspaceRow("ws-other")],
      hasMore: false,
    });
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-gone"]);

    expect(resolution.statuses.get("ws-gone")).toBe("missing");
    expect(resolution.warnings).toEqual([]);
    await gateway.dispose();
  });

  test("a failed active list marks ALL ids unknown and never probes archives", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) => {
      throw new Error("daemon offline");
    });
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-a", "ws-b"]);

    expect(resolution.statuses.get("ws-a")).toBe("unknown");
    expect(resolution.statuses.get("ws-b")).toBe("unknown");
    expect(resolution.warnings.some((warning) => warning.includes("workspace list failed"))).toBe(true);
    expect(resolution.warnings.some((warning) => warning.includes("daemon offline"))).toBe(true);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    // G1-05: the managed connection is dialed; the active LIST query fails.
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("a failing archive probe marks only that id unknown; the rest stay classified", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    daemon.listArchivedWorkspaces.mockImplementation(async (options: { workspaceId?: string }) => {
      if (options.workspaceId === "ws-broken") throw new Error("rpc timeout");
      if (options.workspaceId === "ws-archived") {
        return { workspaces: [archivedWorkspaceRow("ws-archived")], hasMore: false };
      }
      return { workspaces: [], hasMore: false };
    });
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, [
      "ws-archived",
      "ws-broken",
      "ws-gone",
    ]);

    expect(resolution.statuses.get("ws-archived")).toBe("archived");
    expect(resolution.statuses.get("ws-broken")).toBe("unknown");
    expect(resolution.statuses.get("ws-gone")).toBe("missing");
    expect(resolution.warnings).toHaveLength(1);
    expect(resolution.warnings[0]).toContain("archived workspace query failed for ws-broken");
    expect(resolution.warnings[0]).toContain("rpc timeout");
    await gateway.dispose();
  });

  test("an empty id list performs no queries at all", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, []);

    expect(resolution.statuses.size).toBe(0);
    expect(resolution.warnings).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    expect(daemon.connect).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("duplicate ids are deduplicated into one probe", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-gone", "ws-gone"]);

    expect(resolution.statuses.size).toBe(1);
    expect(resolution.statuses.get("ws-gone")).toBe("missing");
    expect(daemon.listArchivedWorkspaces).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("an unsafe workspace id becomes unknown without any RPC", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["../evil"]);

    expect(resolution.statuses.get("../evil")).toBe("unknown");
    expect(resolution.warnings.some((warning) => /unsafe/.test(warning))).toBe(true);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    // G1-05: the active list still rides the managed connection; the unsafe id
    // never reaches an archive probe.
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("stalled workspace pagination fails safe to unknown instead of looping", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([workspaceDescriptor("ws-a")], { hasMore: true, nextCursor: "same" }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-a", "ws-b"]);

    expect(resolution.statuses.get("ws-a")).toBe("unknown");
    expect(resolution.statuses.get("ws-b")).toBe("unknown");
    expect(resolution.warnings.some((warning) => warning.includes("stalled"))).toBe(true);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("a disposed gateway fails closed to unknown for the whole membership resolution", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([workspaceDescriptor("ws-active")], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);
    await gateway.dispose();

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-active", "ws-gone"]);

    // G1-05: the active list also rides the managed connection, so a disposed
    // gateway withholds EVERY classification (stronger fail-closed).
    expect(resolution.statuses.get("ws-active")).toBe("unknown");
    expect(resolution.statuses.get("ws-gone")).toBe("unknown");
    expect(resolution.warnings.some((warning) => warning.includes("disposed"))).toBe(true);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
  });

  test("240-J-r3: an already-aborted audit signal returns before active-list pagination or any archive probe", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([workspaceDescriptor("ws-a")], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);
    const controller = new AbortController();
    controller.abort();

    const resolution = await gateway.resolveWorkspaceStatuses(
      paseo,
      ["ws-a", "ws-archived", "ws-gone"],
      controller.signal,
    );

    expect(resolution.statuses.size).toBe(0);
    expect(resolution.warnings).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    expect(daemon.connect).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("240-J-r3: abort during the first workspace archive probe stops before later workspace probes", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const controller = new AbortController();
    daemon.listArchivedWorkspaces.mockImplementation(async (options: { workspaceId?: string }) => {
      if (options.workspaceId === "ws-first") controller.abort();
      return options.workspaceId === "ws-first"
        ? { workspaces: [], hasMore: false }
        : { workspaces: [], hasMore: false };
    });
    const { paseo, gateway } = makeMembershipGateway(list, daemon);

    const resolution = await gateway.resolveWorkspaceStatuses(
      paseo,
      ["ws-first", "ws-second", "ws-third"],
      controller.signal,
    );

    expect(daemon.listArchivedWorkspaces).toHaveBeenCalledTimes(1);
    expect(daemon.listArchivedWorkspaces).toHaveBeenCalledWith({
      workspaceId: "ws-first",
      limit: 1,
      includeBackground: true,
    });
    // The cancelled in-flight probe is not classified; later workspaces were never probed.
    expect(resolution.statuses.size).toBe(0);
    expect(resolution.warnings).toEqual([]);
    await gateway.dispose();
  });
});
