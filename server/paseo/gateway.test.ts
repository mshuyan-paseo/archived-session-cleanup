import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoAgent, PaseoApi, PaseoWorkspace } from "@getpaseo/client";

import {
  agentRecordFromSnapshot,
  createPaseoGateway,
  FULL_AGENT_FILTER,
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
  await writeFile(path.join(home, "local-credential"), "x".repeat(43), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Default daemon recovery state: an archived workspace that can be unarchived. */
const RECOVERABLE_UNARCHIVE = {
  kind: "recoverable",
  workspaceId: "ws-1",
  workspaceName: "Workspace 1",
  action: "unarchive",
  branch: null,
} as const;

function unavailable(reason: string, message = `Workspace unavailable: ${reason}`) {
  return { kind: "unavailable", workspaceId: "ws-1", reason, message } as const;
}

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
    inspectWorkspaceRecovery: vi.fn(
      async (_workspaceId: string): Promise<Record<string, unknown>> => RECOVERABLE_UNARCHIVE,
    ),
    restoreWorkspace: vi.fn(async (_workspaceId: string) => {}),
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
      status: "running",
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
      async (_options?: { filter?: unknown; page?: { limit: number; cursor?: string } }) =>
        pages.shift()!,
    );
    const paseo = { agents: { list } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });

    const records = await gateway.listAgents(paseo);

    expect(records.map((record) => record.id)).toEqual(["a1", "a2", "a3"]);
    expect(records[2]!.archivedAt).toBe("2026-11-01T00:00:00.000Z");
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[0]![0]).toMatchObject({ filter: FULL_AGENT_FILTER });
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

  test("hasMore without a nextCursor terminates instead of looping", async () => {
    const list = vi.fn(async () =>
      listResult([agentSnapshot("a1")], { hasMore: true, nextCursor: null }),
    );
    const paseo = { agents: { list } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });
    expect((await gateway.listAgents(paseo)).map((r) => r.id)).toEqual(["a1"]);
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

describe("reloadAgent", () => {
  test("uses ref.reload() and maps the refreshed snapshot", async () => {
    const reload = vi.fn(async () => ({
      agent: agentSnapshot("a1", { archivedAt: null, status: "closed" }),
      project: null,
    }));
    const ref = vi.fn(() => ({ reload }));
    const paseo = { agents: { ref } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });

    const record = await gateway.reloadAgent(paseo, "a1");

    expect(ref).toHaveBeenCalledWith("a1");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({ id: "a1", archivedAt: null, status: "closed" });
    await gateway.dispose();
  });

  test("returns null when reload yields no snapshot", async () => {
    const paseo = {
      agents: { ref: () => ({ reload: async () => null }) },
    } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });
    expect(await gateway.reloadAgent(paseo, "a1")).toBeNull();
    await gateway.dispose();
  });

  test("refuses an unsafe agent id before touching the API", async () => {
    const ref = vi.fn();
    const paseo = { agents: { ref } } as unknown as PaseoApi;
    const gateway = createPaseoGateway({ paseoHome: home });
    await expect(gateway.reloadAgent(paseo, "../evil")).rejects.toThrow(/unsafe/);
    expect(ref).not.toHaveBeenCalled();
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
    expect(config.localCredential()).toBe("x".repeat(43));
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

  test("restoreWorkspace reuses the same connection (no per-call connect/close)", async () => {
    const daemon = makeFakeDaemon();
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });

    await gateway.deleteAgent("agent-1");
    await gateway.restoreWorkspace("workspace-1");

    expect(daemon.connect).toHaveBeenCalledTimes(1);
    expect(daemon.close).not.toHaveBeenCalled();
    expect(daemon.restoreWorkspace).toHaveBeenCalledWith("workspace-1");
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

    // The fresh instance stays managed: restore reuses it without reconnecting.
    await gateway.restoreWorkspace("workspace-1");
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
    const second = gateway.restoreWorkspace("workspace-1");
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
    await expect(gateway.restoreWorkspace(badId)).rejects.toThrow(/unsafe/);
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

describe("restoreWorkspace recovery inspection", () => {
  type FakeDaemon = ReturnType<typeof makeFakeDaemon>;
  type InspectResult = Promise<Record<string, unknown>>;

  function makeGateway(daemon: FakeDaemon) {
    return createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });
  }

  test.each(["unarchive", "restore"] as const)(
    "inspects first, then restores a recoverable workspace (action %s)",
    async (action) => {
      const daemon = makeFakeDaemon();
      daemon.inspectWorkspaceRecovery.mockResolvedValue({ ...RECOVERABLE_UNARCHIVE, action });
      const gateway = makeGateway(daemon);

      await expect(gateway.restoreWorkspace("workspace-1")).resolves.toBeUndefined();

      expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledTimes(1);
      expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledWith("workspace-1");
      expect(daemon.restoreWorkspace).toHaveBeenCalledTimes(1);
      expect(daemon.restoreWorkspace).toHaveBeenCalledWith("workspace-1");
      expect(daemon.inspectWorkspaceRecovery.mock.invocationCallOrder[0]!).toBeLessThan(
        daemon.restoreWorkspace.mock.invocationCallOrder[0]!,
      );
      await gateway.dispose();
    },
  );

  test("an already-active workspace (workspace_not_archived) skips the restore", async () => {
    const daemon = makeFakeDaemon();
    daemon.inspectWorkspaceRecovery.mockResolvedValue(unavailable("workspace_not_archived"));
    const gateway = makeGateway(daemon);

    await expect(gateway.restoreWorkspace("workspace-1")).resolves.toBeUndefined();

    expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledTimes(1);
    expect(daemon.restoreWorkspace).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test.each([
    "workspace_not_found",
    "project_not_found",
    "project_directory_missing",
    "workspace_directory_missing",
    "worktree_branch_missing",
  ])("fails closed on unavailable reason %s without calling restore", async (reason) => {
    const daemon = makeFakeDaemon();
    const state = unavailable(reason);
    daemon.inspectWorkspaceRecovery.mockResolvedValue(state);
    const gateway = makeGateway(daemon);

    await expect(gateway.restoreWorkspace("workspace-1")).rejects.toThrow(state.message);

    expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledTimes(1);
    expect(daemon.restoreWorkspace).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("an unavailable workspace without a daemon message still gets a descriptive error", async () => {
    const daemon = makeFakeDaemon();
    daemon.inspectWorkspaceRecovery.mockResolvedValue(unavailable("project_not_found", ""));
    const gateway = makeGateway(daemon);

    await expect(gateway.restoreWorkspace("workspace-1")).rejects.toThrow(
      "Workspace workspace-1 is unavailable (project_not_found)",
    );
    expect(daemon.restoreWorkspace).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("a restore rejected because a concurrent caller restored it first is a success", async () => {
    const daemon = makeFakeDaemon();
    daemon.inspectWorkspaceRecovery
      .mockResolvedValueOnce(RECOVERABLE_UNARCHIVE)
      .mockResolvedValueOnce(unavailable("workspace_not_archived"));
    daemon.restoreWorkspace.mockRejectedValue(
      new Error("This workspace is not archived, but it is unavailable from the host."),
    );
    const gateway = makeGateway(daemon);

    await expect(gateway.restoreWorkspace("workspace-1")).resolves.toBeUndefined();

    expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledTimes(2);
    expect(daemon.restoreWorkspace).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test.each<[string, (workspaceId: string) => InspectResult]>([
    ["still recoverable", async () => RECOVERABLE_UNARCHIVE],
    ["another unavailable reason", async () => unavailable("workspace_directory_missing")],
    ["a failing re-inspect", async () => {
      throw new Error("inspect failed");
    }],
  ])("rethrows the original restore error when the re-inspect reports %s", async (_label, reinspect) => {
    const daemon = makeFakeDaemon();
    daemon.inspectWorkspaceRecovery
      .mockResolvedValueOnce(RECOVERABLE_UNARCHIVE)
      .mockImplementationOnce(reinspect);
    const original = new Error("restore blew up");
    daemon.restoreWorkspace.mockRejectedValue(original);
    const gateway = makeGateway(daemon);

    await expect(gateway.restoreWorkspace("workspace-1")).rejects.toBe(original);

    expect(daemon.restoreWorkspace).toHaveBeenCalledTimes(1);
    expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledTimes(2);
    await gateway.dispose();
  });
});

describe("startObservation", () => {
  function makeObservationApi(initialAgents: PaseoAgent[]) {
    const handlers: {
      update: ((message: unknown) => void) | null;
      snapshot: ((snapshot: unknown) => void) | null;
      eventsUpdate: ((message: unknown) => void) | null;
    } = { update: null, snapshot: null, eventsUpdate: null };
    const subscription = {
      subscriptionId: "sub-1",
      ready: Promise.resolve(listResult(initialAgents, { hasMore: false, nextCursor: null })),
      subscribe: vi.fn((observer: { update: (m: unknown) => void; snapshot: (s: unknown) => void }) => {
          handlers.update = observer.update;
          handlers.snapshot = observer.snapshot;
          return () => {};
        }),
      release: vi.fn(async () => {}),
    };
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
      if (options?.subscribe) return { ...base, subscription, subscriptionId: "sub-1" };
      return base;
    });
    const api = {
      agents: { list, ref: vi.fn() },
      observeEvents: vi.fn(() => eventsSubscription),
      dispose: vi.fn(async () => {}),
    };
    return { api, handlers, subscription, eventsSubscription, list };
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
    stop();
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

  test("P2-D: observation init failure retries with bounded backoff and recovers", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const obs = makeObservationApi([agentSnapshot("a1")]);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => obs.api as unknown as PaseoApi,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 100, maxDelayMs: 200, maxAttempts: 4 },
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
    await new Promise((resolve) => setTimeout(resolve, 250));
    await flush(2);
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);
    expect(callbacks.onSnapshot.mock.calls[0]![0].map((r) => r.id)).toEqual(["a1"]);
    expect(daemon.connect).toHaveBeenCalledTimes(2);
    await gateway.dispose();
  });

  test("P2-D: observation init gives up after the bounded attempt count", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValue(new Error("daemon offline"));
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 1, maxDelayMs: 2, maxAttempts: 3 },
    });
    const callbacks = {
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flush();
    expect(daemon.connect).toHaveBeenCalledTimes(3);
    expect(callbacks.onError).toHaveBeenCalledTimes(3);
    expect(callbacks.onSnapshot).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("P2-D: stop during the backoff window cancels the pending retry", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValue(new Error("daemon offline"));
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      logger: { warn: () => {} },
      observationRetry: { baseDelayMs: 150, maxDelayMs: 150, maxAttempts: 5 },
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
});

describe("getBackgroundApi (task K)", () => {
  test("lazily connects once and reuses ONE api across callers", async () => {
    const daemon = makeFakeDaemon();
    const apiDispose = vi.fn(async () => {});
    const api = { dispose: apiDispose } as unknown as PaseoApi;
    const createApi = vi.fn((_client: GatewayDaemonClient, _signal: AbortSignal) => api);
    const factory = vi.fn(() => daemon as unknown as GatewayDaemonClient);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: factory,
      createApi,
    });
    const first = await gateway.getBackgroundApi();
    const second = await gateway.getBackgroundApi();
    expect(first).toBe(second);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(createApi).toHaveBeenCalledTimes(1);
    expect(createApi.mock.calls[0]![0]).toBe(daemon);
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
    expect(apiDispose).toHaveBeenCalledTimes(1);
  });

  test("dispose aborts the background signal; later calls reject", async () => {
    const daemon = makeFakeDaemon();
    let capturedSignal: AbortSignal | null = null;
    const api = { dispose: vi.fn(async () => {}) } as unknown as PaseoApi;
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: (_client, signal) => {
        capturedSignal = signal;
        return api;
      },
    });
    await gateway.getBackgroundApi();
    expect(capturedSignal!.aborted).toBe(false);
    await gateway.dispose();
    expect(capturedSignal!.aborted).toBe(true);
    await expect(gateway.getBackgroundApi()).rejects.toThrow(/disposed/);
  });

  test("a failed connect leaves no stale background api; the next call reconnects", async () => {
    const daemon = makeFakeDaemon();
    daemon.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const api = { dispose: vi.fn(async () => {}) } as unknown as PaseoApi;
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => api,
      logger: { warn: () => {} },
    });
    await expect(gateway.getBackgroundApi()).rejects.toThrow("daemon offline");
    const recovered = await gateway.getBackgroundApi();
    expect(recovered).toBe(api);
    await gateway.dispose();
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
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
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
    // Active membership needs no managed connection and no archive probe.
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    expect(daemon.connect).not.toHaveBeenCalled();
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
    expect(daemon.connect).not.toHaveBeenCalled();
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
    expect(daemon.connect).not.toHaveBeenCalled();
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

  test("a disposed gateway fails closed to unknown for archive probes", async () => {
    const list = vi.fn(async (_options?: WorkspaceListOptions) =>
      workspaceListResult([workspaceDescriptor("ws-active")], { hasMore: false, nextCursor: null }),
    );
    const daemon = makeFakeDaemon();
    const { paseo, gateway } = makeMembershipGateway(list, daemon);
    await gateway.dispose();

    const resolution = await gateway.resolveWorkspaceStatuses(paseo, ["ws-active", "ws-gone"]);

    expect(resolution.statuses.get("ws-active")).toBe("active");
    expect(resolution.statuses.get("ws-gone")).toBe("unknown");
    expect(resolution.warnings.some((warning) => warning.includes("disposed"))).toBe(true);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
  });
});