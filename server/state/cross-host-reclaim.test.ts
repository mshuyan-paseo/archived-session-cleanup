import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { DeletionAuditEntry } from "../audit/audit-log";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { createArchiveGuard } from "../safety/archive-guard";
import { createCrossHostReclaimer } from "./cross-host-reclaim";

/**
 * Task K module B: parent-archive-triggered cross-host child reclaim.
 * The REAL fail-closed archive guard runs against stub remote APIs, so status
 * protection and descendant protection are exercised end to end.
 */

const SELF = "srv_local";
const PARENT = "434dda37-cf97-4674-a1b8-cf7f02f93386";

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "antigravity-forms",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "antigravity-forms", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    ...overrides,
  };
}

function remoteChild(id: string, parentServerId: string, parentAgentId: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return record(id, {
    labels: { "paseo.parent-server-id": parentServerId, "paseo.parent-agent-id": parentAgentId },
    ...overrides,
  });
}

interface RemoteStub {
  api: PaseoApi;
  archive: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

function makeRemoteStub(serverId: string, agents: PaseoAgentRecord[], statuses: Record<string, string | null> = {}): RemoteStub {
  const archive = vi.fn(async () => {});
  const dispose = vi.fn(async () => {});
  const api = {
    __serverId: serverId,
    dispose,
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => {
          const status = statuses[agentId] ?? agents.find((agent) => agent.id === agentId)?.status ?? null;
          if (status === "refresh-error") throw new Error("refresh RPC failed");
          return { agent: { id: agentId, status } };
        },
        archive,
      }),
    },
  } as unknown as PaseoApi;
  return { api, archive, dispose };
}

function makeFixture(options: {
  hosts: Array<{ serverId: string | null; label?: string | null; status?: string; enabled?: boolean }>;
  remotes: Record<string, { agents: PaseoAgentRecord[]; statuses?: Record<string, string | null> }>;
  clientError?: (serverId: string) => Error | null;
  localApiError?: Error;
  hostsListError?: Error;
}) {
  const stubs = new Map<string, RemoteStub>();
  for (const [serverId, remote] of Object.entries(options.remotes)) {
    stubs.set(serverId, makeRemoteStub(serverId, remote.agents, remote.statuses));
  }
  const clientSpy = vi.fn(async (serverId: string) => {
    const error = options.clientError?.(serverId);
    if (error) throw error;
    const stub = stubs.get(serverId);
    if (!stub) throw new Error(`no stub for ${serverId}`);
    return stub.api;
  });
  const localApi = {
    hosts: {
      list: vi.fn(async () => {
        if (options.hostsListError) throw options.hostsListError;
        return {
          self: { serverId: SELF, label: "local" },
          hosts: options.hosts.map((host, index) => ({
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
          })),
        };
      }),
      client: clientSpy,
    },
  } as unknown as PaseoApi;
  const gateway = {
    listAgents: vi.fn(async (api: PaseoApi) => {
      const serverId = (api as unknown as { __serverId?: string }).__serverId;
      if (!serverId) return [];
      return options.remotes[serverId]?.agents ?? [];
    }),
  } as unknown as PaseoGateway;
  const auditEntries: DeletionAuditEntry[] = [];
  const warnings: unknown[][] = [];
  const reclaimer = createCrossHostReclaimer({
    getLocalApi: async () => {
      if (options.localApiError) throw options.localApiError;
      return localApi;
    },
    gateway,
    guard: createArchiveGuard({ logger: { warn: () => {} } }),
    appendAudit: async (entry) => {
      auditEntries.push(entry);
    },
    now: () => new Date("2026-12-09T12:00:00.000Z"),
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  });
  return { reclaimer, stubs, clientSpy, auditEntries, warnings, gateway };
}

describe("reclaim hits and guard outcomes", () => {
  test("idle cross-host child of the archived parent is archived and audited", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home", label: "家-pc" }],
      remotes: { srv_home: { agents: [remoteChild("child-1", SELF, PARENT)] } },
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.selfServerId).toBe(SELF);
    expect(result.hostsChecked).toBe(1);
    expect(result.children).toEqual([
      { serverId: "srv_home", hostLabel: "家-pc", agentId: "child-1", outcome: { status: "archived" } },
    ]);
    expect(fixture.stubs.get("srv_home")!.archive).toHaveBeenCalledTimes(1);
    expect(fixture.auditEntries).toEqual([
      {
        timestamp: "2026-12-09T12:00:00.000Z",
        source: "cross_host_reclaim",
        category: "crossHostOrphanChildren",
        targetId: "child-1",
        provider: "antigravity-forms",
        nativeSessionId: "native-child-1",
        status: "repaired",
        error: null,
      },
    ]);
    expect(fixture.stubs.get("srv_home")!.dispose).toHaveBeenCalledTimes(1);
  });

  test("running child is skipped by the fail-closed guard and audited as skipped", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: {
          agents: [remoteChild("child-1", SELF, PARENT, { status: "running" })],
          statuses: { "child-1": "running" },
        },
      },
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.children[0]!.outcome.status).toBe("skipped");
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
    expect(fixture.auditEntries[0]).toMatchObject({ status: "skipped" });
    expect(fixture.auditEntries[0]!.error).toContain("protected");
  });

  test("a protected unarchived grandchild blocks archiving the child", async () => {
    const grandchild = record("grandchild-1", {
      status: "running",
      labels: { "paseo.parent-agent-id": "child-1" },
    });
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: { agents: [remoteChild("child-1", SELF, PARENT), grandchild] },
      },
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.children[0]!.outcome).toMatchObject({ status: "skipped" });
    expect(result.children[0]!.outcome.status === "skipped" && result.children[0]!.outcome.reason).toContain("grandchild-1");
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
  });

  test("refresh failure refuses the archive (fail-closed)", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: {
          agents: [remoteChild("child-1", SELF, PARENT)],
          statuses: { "child-1": "refresh-error" },
        },
      },
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.children[0]!.outcome).toMatchObject({ status: "skipped" });
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
    expect(fixture.auditEntries[0]).toMatchObject({ status: "skipped" });
  });
});

describe("candidate filtering", () => {
  test("children of another parent server, another parent agent, or already archived are untouched", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: {
          agents: [
            remoteChild("other-server", "srv_elsewhere", PARENT),
            remoteChild("other-parent", SELF, "someone-else"),
            remoteChild("already-archived", SELF, PARENT, { archivedAt: "2026-12-09T00:00:00.000Z" }),
            record("no-labels"),
          ],
        },
      },
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.children).toEqual([]);
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
    expect(fixture.auditEntries).toEqual([]);
  });

  test("the self host entry is never queried (core cascade owns same-host children)", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: SELF, label: "local" }, { serverId: "srv_home" }],
      remotes: { srv_home: { agents: [] } },
    });
    await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(fixture.clientSpy).toHaveBeenCalledTimes(1);
    expect(fixture.clientSpy).toHaveBeenCalledWith("srv_home");
  });
});

describe("host availability and failure containment", () => {
  test("offline/disabled hosts are recorded and skipped without a client call", async () => {
    const fixture = makeFixture({
      hosts: [
        { serverId: "srv_off", status: "offline" },
        { serverId: "srv_disabled", enabled: false },
        { serverId: null },
      ],
      remotes: {},
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.hostsChecked).toBe(0);
    expect(result.hostsSkipped).toEqual([
      { serverId: "srv_off", label: null, reason: 'host status "offline"' },
      { serverId: "srv_disabled", label: null, reason: "host disabled" },
    ]);
    expect(fixture.clientSpy).not.toHaveBeenCalled();
  });

  test("an unreachable host is recorded and the pass continues to the next host", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_bad", label: "bad" }, { serverId: "srv_home" }],
      remotes: { srv_home: { agents: [remoteChild("child-1", SELF, PARENT)] } },
      clientError: (serverId) => (serverId === "srv_bad" ? new Error("host offline") : null),
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("bad");
    expect(result.hostsSkipped).toEqual([
      expect.objectContaining({ serverId: "srv_bad" }),
    ]);
    expect(result.children).toEqual([
      expect.objectContaining({ serverId: "srv_home", agentId: "child-1" }),
    ]);
  });

  test("a remote list failure warns, disposes the api, and never archives", async () => {
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [remoteChild("child-1", SELF, PARENT)] } },
    });
    (fixture.gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("route closed"));
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.warnings[0]).toContain("route closed");
    expect(result.children).toEqual([]);
    expect(fixture.stubs.get("srv_home")!.dispose).toHaveBeenCalledTimes(1);
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
  });

  test("local API or hosts.list failure records a warning and stops the pass (no throw)", async () => {
    const apiFailure = makeFixture({
      hosts: [],
      remotes: {},
      localApiError: new Error("gateway disposed"),
    });
    const apiResult = await apiFailure.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(apiResult.warnings[0]).toContain("gateway disposed");
    expect(apiResult.children).toEqual([]);

    const listFailure = makeFixture({
      hosts: [],
      remotes: {},
      hostsListError: new Error("daemon busy"),
    });
    const listResult = await listFailure.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(listResult.warnings[0]).toContain("daemon busy");
  });

  test("audit write failures are logged but never break the reclaim pass", async () => {
    const warnings: unknown[][] = [];
    const archive = vi.fn(async () => {});
    const remoteApi = {
      __serverId: "srv_home",
      dispose: vi.fn(async () => {}),
      agents: {
        ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }), archive }),
      },
    } as unknown as PaseoApi;
    const reclaimer = createCrossHostReclaimer({
      getLocalApi: async () =>
        ({
          hosts: {
            list: async () => ({
              self: { serverId: SELF, label: "local" },
              hosts: [
                {
                  registrationId: "hst_1", serverId: "srv_home", label: null,
                  source: { id: "s", key: "k" }, metadata: {}, enabled: true, status: "online",
                  targetDescription: "", lastOnlineAt: null, nextRetryAt: null, error: null,
                },
              ],
            }),
            client: async () => remoteApi,
          },
        }) as unknown as PaseoApi,
      gateway: { listAgents: async () => [remoteChild("child-1", SELF, PARENT)] } as unknown as PaseoGateway,
      guard: createArchiveGuard({ logger: { warn: () => {} } }),
      appendAudit: async () => {
        throw new Error("disk full");
      },
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });
    const result = await reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.children[0]!.outcome).toEqual({ status: "archived" });
    expect(archive).toHaveBeenCalledTimes(1);
    expect(warnings.some((args) => String(args[0]).includes("audit log write failed"))).toBe(true);
  });
});