import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { collectCrossHostOrphanChildren } from "./cross-host-children";

/**
 * Task K module C: cross-host orphan-child classification. Orphan only when
 * the parent is VERIFIED archived/missing on its online host; every
 * unreachability path yields unverified (never repairable) plus a warning.
 */

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: null,
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function crossChild(id: string, parentServerId: string, parentAgentId: string | null): PaseoAgentRecord {
  const labels: Record<string, string> = { "paseo.parent-server-id": parentServerId };
  if (parentAgentId) labels["paseo.parent-agent-id"] = parentAgentId;
  return record(id, { labels });
}

interface Fixture {
  deps: Parameters<typeof collectCrossHostOrphanChildren>[0];
  clientSpy: ReturnType<typeof vi.fn>;
  disposeSpies: Map<string, ReturnType<typeof vi.fn>>;
  remoteLists: Map<string, PaseoAgentRecord[]>;
}

function makeFixture(options: {
  localAgents: PaseoAgentRecord[];
  hosts?: Array<{ serverId: string | null; label?: string | null; status?: string; enabled?: boolean }>;
  remoteLists?: Record<string, PaseoAgentRecord[]>;
  clientError?: (serverId: string) => Error | null;
  listError?: (serverId: string) => Error | null;
  hostsListError?: Error;
}): Fixture {
  const remoteLists = new Map(Object.entries(options.remoteLists ?? {}));
  const disposeSpies = new Map<string, ReturnType<typeof vi.fn>>();
  const remoteApis = new Map<string, PaseoApi>();
  const clientSpy = vi.fn(async (serverId: string) => {
    const error = options.clientError?.(serverId);
    if (error) throw error;
    let api = remoteApis.get(serverId);
    if (!api) {
      const dispose = vi.fn(async () => {});
      disposeSpies.set(serverId, dispose);
      api = { __serverId: serverId, dispose } as unknown as PaseoApi;
      remoteApis.set(serverId, api);
    }
    return api;
  });
  const gateway = {
    listAgents: vi.fn(async (api: PaseoApi) => {
      const serverId = (api as unknown as { __serverId?: string }).__serverId;
      if (!serverId) return options.localAgents;
      const error = options.listError?.(serverId);
      if (error) throw error;
      return remoteLists.get(serverId) ?? [];
    }),
  } as unknown as PaseoGateway;
  const hosts = (options.hosts ?? []).map((host, index) => ({
    registrationId: `hst_${index}`,
    serverId: host.serverId,
    label: host.label ?? null,
    source: { id: "s", key: "k" },
    metadata: {},
    enabled: host.enabled ?? true,
    status: host.status ?? "online",
    targetDescription: "",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
  }));
  const paseo = {
    hosts: {
      list: vi.fn(async () => {
        if (options.hostsListError) throw options.hostsListError;
        return { self: { serverId: "srv_local", label: "local" }, hosts };
      }),
      client: clientSpy,
    },
  } as unknown as PaseoApi;
  return {
    deps: { paseo, gateway, agents: options.localAgents },
    clientSpy,
    disposeSpies,
    remoteLists,
  };
}

describe("orphan classification (verified parent)", () => {
  test("parent archived on its online host -> orphan/parent_archived", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-1")],
      hosts: [{ serverId: "srv_remote", label: "家-pc" }],
      remoteLists: {
        srv_remote: [record("parent-1", { archivedAt: "2026-12-09T10:59:57.000Z" })],
      },
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      {
        agentId: "child-1",
        provider: "antigravity",
        title: null,
        parentAgentId: "parent-1",
        parentServerId: "srv_remote",
        parentHostLabel: "家-pc",
        classification: "orphan",
        reason: "parent_archived",
      },
    ]);
    expect(result.warnings).toEqual([]);
    expect(fixture.disposeSpies.get("srv_remote")).toHaveBeenCalledTimes(1);
  });

  test("parent absent from the host's full list -> orphan/parent_missing", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-gone")],
      hosts: [{ serverId: "srv_remote" }],
      remoteLists: { srv_remote: [record("someone-else")] },
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ classification: "orphan", reason: "parent_missing" }),
    ]);
  });

  test("a live unarchived parent means the child is NOT an orphan", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-1")],
      hosts: [{ serverId: "srv_remote" }],
      remoteLists: { srv_remote: [record("parent-1")] },
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([]);
  });
});

describe("unverified classification (never repairable)", () => {
  test("parent host unregistered -> unverified/parent_host_unregistered", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_unknown", "parent-1")],
      hosts: [{ serverId: "srv_other" }],
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ classification: "unverified", reason: "parent_host_unregistered", parentHostLabel: null }),
    ]);
    expect(fixture.clientSpy).not.toHaveBeenCalled();
  });

  test.each(["offline", "error", "connecting"])("parent host status %s -> unverified/parent_host_offline", async (status) => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-1")],
      hosts: [{ serverId: "srv_remote", status }],
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ classification: "unverified", reason: "parent_host_offline" }),
    ]);
    expect(fixture.clientSpy).not.toHaveBeenCalled();
  });

  test("disabled parent host -> unverified/parent_host_offline", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-1")],
      hosts: [{ serverId: "srv_remote", enabled: false }],
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ classification: "unverified", reason: "parent_host_offline" }),
    ]);
  });

  test("hosts.client failure -> unverified/parent_query_failed + one warning", async () => {
    const fixture = makeFixture({
      localAgents: [
        crossChild("child-1", "srv_remote", "parent-1"),
        crossChild("child-2", "srv_remote", "parent-1"),
      ],
      hosts: [{ serverId: "srv_remote" }],
      clientError: () => new Error("host handshake failed"),
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toHaveLength(2);
    for (const item of result.items) {
      expect(item).toMatchObject({ classification: "unverified", reason: "parent_query_failed" });
    }
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("srv_remote");
  });

  test("parent-host list failure -> unverified + warning; the remote api is still disposed", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-1")],
      hosts: [{ serverId: "srv_remote" }],
      listError: () => new Error("route closed"),
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ classification: "unverified", reason: "parent_query_failed" }),
    ]);
    expect(result.warnings[0]).toContain("route closed");
    expect(fixture.disposeSpies.get("srv_remote")).toHaveBeenCalledTimes(1);
  });

  test("missing parent-agent-id label -> unverified/parent_agent_id_missing", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", null)],
      hosts: [{ serverId: "srv_remote" }],
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ classification: "unverified", reason: "parent_agent_id_missing" }),
    ]);
  });

  test("hosts.list failure -> empty items + explicit warning (fail-safe)", async () => {
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_remote", "parent-1")],
      hostsListError: new Error("daemon busy"),
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([]);
    expect(result.warnings[0]).toContain("hosts directory unavailable");
    expect(result.warnings[0]).toContain("daemon busy");
  });
});

describe("candidate filtering and connection reuse", () => {
  test("archived children, same-host parents and unlabeled agents are ignored", async () => {
    const fixture = makeFixture({
      localAgents: [
        crossChild("archived-child", "srv_remote", "parent-1"),
        crossChild("same-host-child", "srv_local", "parent-1"),
        record("no-labels"),
      ],
      hosts: [{ serverId: "srv_remote" }],
    });
    // Only the archived cross-host child carries the remote parent label.
    fixture.deps.agents[0]!.archivedAt = "2026-12-09T00:00:00.000Z";
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([]);
    expect(fixture.clientSpy).not.toHaveBeenCalled();
  });

  test("two children of the same parent host share ONE client connection", async () => {
    const fixture = makeFixture({
      localAgents: [
        crossChild("child-1", "srv_remote", "parent-1"),
        crossChild("child-2", "srv_remote", "parent-2"),
      ],
      hosts: [{ serverId: "srv_remote" }],
      remoteLists: {
        srv_remote: [
          record("parent-1", { archivedAt: "2026-12-09T00:00:00.000Z" }),
          record("parent-2"),
        ],
      },
    });
    const result = await collectCrossHostOrphanChildren(fixture.deps);
    expect(result.items).toEqual([
      expect.objectContaining({ agentId: "child-1", classification: "orphan" }),
    ]);
    expect(fixture.clientSpy).toHaveBeenCalledTimes(1);
    expect(fixture.disposeSpies.get("srv_remote")).toHaveBeenCalledTimes(1);
  });
});

describe("240-J-r3 AbortSignal stops read-only cross-host traversal", () => {
  test("an already-aborted signal returns immediately without hosts.list or any remote client", async () => {
    const controller = new AbortController();
    controller.abort();
    const fixture = makeFixture({
      localAgents: [crossChild("child-1", "srv_a", "parent-a")],
      hosts: [{ serverId: "srv_a" }],
      remoteLists: { srv_a: [record("parent-a", { archivedAt: "2026-12-09T00:00:00.000Z" })] },
    });
    const result = await collectCrossHostOrphanChildren({ ...fixture.deps, signal: controller.signal });
    expect(result).toEqual({ items: [], warnings: [] });
    expect(fixture.deps.paseo.hosts.list).not.toHaveBeenCalled();
    expect(fixture.clientSpy).not.toHaveBeenCalled();
  });

  test("abort while the first parent host is queried returns early: no classification and no later host client", async () => {
    const controller = new AbortController();
    const fixture = makeFixture({
      localAgents: [
        crossChild("child-a", "srv_a", "parent-a"),
        crossChild("child-b", "srv_b", "parent-b"),
      ],
      hosts: [{ serverId: "srv_a" }, { serverId: "srv_b" }],
    });
    const listAgents = fixture.deps.gateway.listAgents as unknown as ReturnType<typeof vi.fn>;
    listAgents.mockImplementation(async (api: PaseoApi) => {
      const serverId = (api as unknown as { __serverId?: string }).__serverId;
      if (serverId === "srv_a") {
        controller.abort();
        return [record("parent-a", { archivedAt: "2026-12-09T00:00:00.000Z" })];
      }
      return [record("parent-b", { archivedAt: "2026-12-09T00:00:00.000Z" })];
    });
    const result = await collectCrossHostOrphanChildren({ ...fixture.deps, signal: controller.signal });
    expect(fixture.clientSpy).toHaveBeenCalledTimes(1);
    expect(fixture.clientSpy).toHaveBeenCalledWith("srv_a");
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(result.items).toEqual([]);
    // The in-flight remote api is still disposed even on cancellation.
    expect(fixture.disposeSpies.get("srv_a")).toHaveBeenCalledTimes(1);
  });
});
