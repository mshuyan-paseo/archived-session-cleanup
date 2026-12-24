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
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "antigravity", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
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
  /** A2-4.3: deterministic debounce/cache driving (ignored by the old code). */
  debounceMs?: number;
  hostCacheTtlMs?: number;
  scheduler?: { setTimeout: (callback: () => void, delayMs: number) => unknown; clearTimeout: (handle: unknown) => void };
  nowFn?: () => Date;
  /** P4-8: override getLocalApi (e.g. a deferred) to drive the dispose window. */
  getLocalApiOverride?: () => Promise<PaseoApi>;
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
  const hostsListSpy = vi.fn(async () => {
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
  });
  const localApi = {
    hosts: {
      list: hostsListSpy,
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
    getLocalApi:
      options.getLocalApiOverride ??
      (async () => {
        if (options.localApiError) throw options.localApiError;
        return localApi;
      }),
    gateway,
    guard: createArchiveGuard({ logger: { warn: () => {} } }),
    appendAudit: async (entry) => {
      auditEntries.push(entry);
    },
    now: options.nowFn ?? (() => new Date("2026-12-09T12:00:00.000Z")),
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    debounceMs: options.debounceMs,
    hostCacheTtlMs: options.hostCacheTtlMs,
    scheduler: options.scheduler,
  });
  return { reclaimer, stubs, clientSpy, hostsListSpy, auditEntries, warnings, gateway, localApi };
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
        provider: "antigravity",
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

  test("Z2-211-05: offline/disabled host skips are no longer silent — each lands in a sanitized cross_host_reclaim audit record and a structured log line", async () => {
    const fixture = makeFixture({
      hosts: [
        { serverId: "srv_off", label: "离线主机", status: "offline" },
        { serverId: "srv_disabled", label: "停用主机", enabled: false },
        { serverId: null },
      ],
      remotes: {},
    });
    const result = await fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(result.hostsSkipped).toHaveLength(2);
    const hostAudits = fixture.auditEntries.filter((entry) => entry.category === "crossHostReclaimHost");
    expect(hostAudits).toEqual([
      expect.objectContaining({ source: "cross_host_reclaim", category: "crossHostReclaimHost", targetId: "srv_off", status: "skipped", provider: null, nativeSessionId: null, error: 'host status "offline"' }),
      expect.objectContaining({ source: "cross_host_reclaim", category: "crossHostReclaimHost", targetId: "srv_disabled", status: "skipped", error: "host disabled" }),
    ]);
    const logged = fixture.warnings.map((args) => args.map((arg) => String(arg)).join(" ")).join("\n");
    expect(logged).toContain("[cross-host-reclaim] host skipped");
    expect(logged).toContain('离线主机: host status "offline"');
    expect(logged).toContain("停用主机: host disabled");
  });

  test("Z2-211-05: unreachable host, directory failure and child-scan failure warnings are persisted and logged through the redaction funnel", async () => {
    const secretError = "connect failed for alice@example.com. at C:\\Users\\private-user\\Vault\\queue.json; token=SUPERSECRET123";
    const forbidden = ["alice", "example.com", "private-user", "Vault", "queue.json", "SUPERSECRET123"];
    const assertSanitized = (fixture: ReturnType<typeof makeFixture>) => {
      const audits = JSON.stringify(fixture.auditEntries);
      const logs = fixture.warnings.map((args) => args.map((arg) => String(arg)).join(" ")).join("\n");
      for (const fragment of forbidden) {
        expect(audits).not.toContain(fragment);
        expect(logs).not.toContain(fragment);
      }
      expect(audits).toContain("<EMAIL>");
      expect(audits).toContain("〔路径已脱敏〕");
      expect(logs).toContain("[cross-host-reclaim]");
      return { audits, logs };
    };

    const unreachable = makeFixture({
      hosts: [{ serverId: "srv_bad", label: "bad" }],
      remotes: {},
      clientError: () => new Error(secretError),
    });
    const unreachableResult = await unreachable.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(unreachableResult.warnings).toHaveLength(1);
    const unreachableChecked = assertSanitized(unreachable);
    const warningAudit = unreachable.auditEntries.find((entry) => entry.category === "crossHostReclaimHost" && entry.status === "failed");
    expect(warningAudit).toMatchObject({ source: "cross_host_reclaim", targetId: "srv_bad", provider: null, nativeSessionId: null });
    expect(warningAudit!.error).toContain("bad unreachable");
    expect(unreachable.auditEntries.some((entry) => entry.category === "crossHostReclaimHost" && entry.status === "skipped" && entry.targetId === "srv_bad")).toBe(true);
    expect(unreachableChecked.logs).toContain("host skipped");

    const directoryFailure = makeFixture({ hosts: [], remotes: {}, localApiError: new Error(secretError) });
    const directoryResult = await directoryFailure.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(directoryResult.warnings).toHaveLength(1);
    assertSanitized(directoryFailure);
    expect(directoryFailure.auditEntries).toEqual([
      expect.objectContaining({ source: "cross_host_reclaim", category: "crossHostReclaimHost", targetId: PARENT, status: "failed" }),
    ]);

    const scanFailure = makeFixture({
      hosts: [{ serverId: "srv_home", label: "home" }],
      remotes: { srv_home: { agents: [] } },
    });
    (scanFailure.gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error(secretError));
    const scanResult = await scanFailure.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(scanResult.warnings[0]).toContain("child scan failed");
    assertSanitized(scanFailure);
    expect(scanFailure.auditEntries).toEqual([
      expect.objectContaining({ source: "cross_host_reclaim", category: "crossHostReclaimHost", targetId: "srv_home", status: "failed" }),
    ]);
  });

  test("Z2-211-05: merged multi-parent pass reports a shared host-level failure once, not once per parent", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_bad", label: "bad" }, { serverId: "srv_off", label: "off", status: "offline" }],
      remotes: {},
      clientError: () => new Error("route closed for alice@example.com."),
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    await fixture.reclaimer.flush();
    const [resultA, resultB] = await Promise.all([first, second]);
    expect(resultA.warnings).toHaveLength(1);
    expect(resultB.warnings).toHaveLength(1);
    expect(resultA.hostsSkipped).toHaveLength(2);
    expect(resultB.hostsSkipped).toHaveLength(2);
    const hostAudits = fixture.auditEntries.filter((entry) => entry.category === "crossHostReclaimHost");
    expect(hostAudits.map((entry) => [entry.targetId, entry.status])).toEqual([
      ["srv_bad", "failed"],
      ["srv_bad", "skipped"],
      ["srv_off", "skipped"],
    ]);
    expect(hostAudits.every((entry) => entry.error !== null && !entry.error.includes("alice") && !entry.error.includes("example.com"))).toBe(true);
    const logged = fixture.warnings.map((args) => args.map((arg) => String(arg)).join(" "));
    expect(logged.filter((line) => line.includes("[cross-host-reclaim] reclaim warning"))).toHaveLength(1);
    expect(logged.filter((line) => line.includes("[cross-host-reclaim] host skipped"))).toHaveLength(2);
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

// ---------------------------------------------------------------------------
// A2-4.3: hosts.list TTL cache + debounce batch merging, driven by a fake
// clock / fake scheduler / deferred promises — never real-timer races.
// ---------------------------------------------------------------------------

const PARENT_2 = "646dda37-cf97-4674-a1b8-cf7f02f93388";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

function makeFakeClock(startMs = 0) {
  let currentMs = startMs;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler = {
    setTimeout: (callback: () => void, delayMs: number) => {
      const handle = nextHandle++;
      timers.set(handle, { at: currentMs + delayMs, callback });
      return handle;
    },
    clearTimeout: (handle: unknown) => {
      timers.delete(handle as number);
    },
  };
  return {
    scheduler,
    now: () => new Date(currentMs),
    setNow: (ms: number) => {
      currentMs = ms;
    },
    timerCount: () => timers.size,
    /** Advance the fake clock, firing due timers in chronological order. */
    advance: async (ms: number) => {
      const target = currentMs + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        const [handle, timer] = due;
        timers.delete(handle);
        currentMs = Math.max(currentMs, timer.at);
        timer.callback();
        await drainMicrotasks();
      }
      currentMs = target;
      await drainMicrotasks();
    },
  };
}

describe("A2-4.3 debounce batch merging", () => {
  test("parents triggered within one window merge into a single pass: one hosts.list, one client + one scan per host", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [
        { serverId: "srv_home", label: "home" },
        { serverId: "srv_office", label: "office" },
      ],
      remotes: {
        srv_home: {
          agents: [remoteChild("child-a", SELF, PARENT), remoteChild("child-b", SELF, PARENT_2)],
        },
        srv_office: { agents: [remoteChild("child-c", SELF, PARENT)] },
      },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    const duplicate = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    expect(clock.timerCount()).toBe(1);

    await fixture.reclaimer.flush();
    const [resultA, resultB, resultDup] = await Promise.all([first, second, duplicate]);

    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);
    expect(fixture.clientSpy).toHaveBeenCalledTimes(2);
    expect(fixture.clientSpy).toHaveBeenCalledWith("srv_home");
    expect(fixture.clientSpy).toHaveBeenCalledWith("srv_office");
    // One paginated scan per host for the whole merged batch; the guard's
    // real-time descendant list adds one per archived child (3) — that third
    // protection layer must never be optimized away.
    expect(fixture.gateway.listAgents).toHaveBeenCalledTimes(2 + 3);
    expect(resultA.children.map((child) => child.agentId)).toEqual(["child-a", "child-c"]);
    expect(resultB.children.map((child) => child.agentId)).toEqual(["child-b"]);
    expect(resultDup).toEqual(resultA);
    expect(fixture.stubs.get("srv_home")!.archive).toHaveBeenCalledTimes(2);
    expect(fixture.stubs.get("srv_office")!.archive).toHaveBeenCalledTimes(1);
    expect(fixture.auditEntries).toHaveLength(3);
    expect(clock.timerCount()).toBe(0);
  });

  test("the window fires from the fake scheduler without flush and is not reset by later triggers", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: {
          agents: [remoteChild("child-a", SELF, PARENT), remoteChild("child-b", SELF, PARENT_2)],
        },
      },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await clock.advance(100);
    expect(fixture.hostsListSpy).not.toHaveBeenCalled();
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    expect(clock.timerCount()).toBe(1); // the original window is NOT reset
    await clock.advance(100); // t=200: the original window expires
    const [resultA, resultB] = await Promise.all([first, second]);

    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);
    expect(resultA.children.map((child) => child.agentId)).toEqual(["child-a"]);
    expect(resultB.children.map((child) => child.agentId)).toEqual(["child-b"]);
    expect(clock.timerCount()).toBe(0);
  });

  test("flush with an empty window performs no RPC", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    await fixture.reclaimer.flush();
    expect(fixture.hostsListSpy).not.toHaveBeenCalled();
    expect(clock.timerCount()).toBe(0);
  });
});

describe("A2-4.3 hosts.list TTL cache", () => {
  test("a successful directory is reused within the TTL and refetched exactly at expiry", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await first;
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);

    clock.setNow(29_999);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    await fixture.reclaimer.flush();
    await second;
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1); // cache hit

    clock.setNow(30_000);
    const third = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await third;
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(2); // expired exactly at the TTL
  });

  test("a failed hosts.list is never cached: the next pass queries again", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    fixture.hostsListSpy.mockRejectedValueOnce(new Error("daemon busy"));

    const failing = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    const failResult = await failing;
    expect(failResult.warnings[0]).toContain("daemon busy");
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);

    const retry = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    const retryResult = await retry;
    expect(retryResult.warnings).toEqual([]);
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(2);
  });

  test("an injected hostCacheTtlMs shortens the reuse window", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
      hostCacheTtlMs: 1_000,
    });

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await first;
    clock.setNow(999);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await second;
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);
    clock.setNow(1_000);
    const third = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await third;
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(2);
  });
});

describe("A2-4.3 dispose leaves zero timers and zero late RPCs", () => {
  test("dispose during the debounce window cancels the timer and settles waiters without any RPC", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [remoteChild("child-a", SELF, PARENT)] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    expect(clock.timerCount()).toBe(1);

    fixture.reclaimer.dispose();
    expect(clock.timerCount()).toBe(0);

    const [resultA, resultB] = await Promise.all([first, second]);
    expect(resultA.warnings.join(" ")).toContain("disposed");
    expect(resultB.warnings.join(" ")).toContain("disposed");
    expect(resultA.children).toEqual([]);
    expect(fixture.hostsListSpy).not.toHaveBeenCalled();
    expect(fixture.clientSpy).not.toHaveBeenCalled();
    expect(fixture.gateway.listAgents).not.toHaveBeenCalled();

    // After dispose: no new timers, no RPCs, flush is a no-op.
    const late = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const lateResult = await late;
    expect(lateResult.warnings.join(" ")).toContain("disposed");
    expect(clock.timerCount()).toBe(0);
    await fixture.reclaimer.flush();
    await clock.advance(1_000);
    expect(fixture.hostsListSpy).not.toHaveBeenCalled();
  });

  test("dispose while hosts.list is in flight stops the pass before any remote host call", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [remoteChild("child-a", SELF, PARENT)] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    const gate = deferred<Awaited<ReturnType<typeof fixture.hostsListSpy>>>();
    fixture.hostsListSpy.mockImplementationOnce(() => gate.promise);

    const pending = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const flushed = fixture.reclaimer.flush();
    await drainMicrotasks();
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);

    fixture.reclaimer.dispose();
    gate.resolve({
      self: { serverId: SELF, label: "local" },
      hosts: [
        {
          registrationId: "hst_0",
          serverId: "srv_home",
          label: null,
          source: { id: "s", key: "k" },
          metadata: {},
          enabled: true,
          status: "online",
          targetDescription: "",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
      ],
    });
    await flushed;
    const result = await pending;

    expect(fixture.clientSpy).not.toHaveBeenCalled();
    expect(fixture.gateway.listAgents).not.toHaveBeenCalled();
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
    expect(result.warnings.join(" ")).toContain("disposed");
    expect(clock.timerCount()).toBe(0);
  });

  test("dispose between guarded archives stops further children and still releases the remote api", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: {
          agents: [remoteChild("child-a", SELF, PARENT), remoteChild("child-b", SELF, PARENT)],
        },
      },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    const stub = fixture.stubs.get("srv_home")!;
    const gate = deferred<void>();
    stub.archive.mockImplementationOnce(() => gate.promise);

    const pending = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const flushed = fixture.reclaimer.flush();
    await drainMicrotasks();
    expect(stub.archive).toHaveBeenCalledTimes(1); // child-a archive in flight

    fixture.reclaimer.dispose();
    gate.resolve();
    await flushed;
    const result = await pending;

    expect(stub.archive).toHaveBeenCalledTimes(1); // child-b never started
    expect(stub.dispose).toHaveBeenCalledTimes(1); // remote api still released
    expect(result.children.map((child) => child.agentId)).toEqual(["child-a"]);
    expect(result.warnings.join(" ")).toContain("disposed");
  });
});

// ---------------------------------------------------------------------------
// P4 rework (R2-1 / R2-3 / R2-4): child-granularity failure isolation in the
// merged batch, the dispose window before hosts.list, and availability-aware
// directory caching. Deterministic: fake clock / fake scheduler / deferred.
// ---------------------------------------------------------------------------

describe("P4-7 merged-batch failure isolation (R2-1)", () => {
  test("a guard exception for one parent's child does not skip another parent's child in the same batch", async () => {
    const clock = makeFakeClock();
    const agents = [remoteChild("child-a", SELF, PARENT), remoteChild("child-b", SELF, PARENT_2)];
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    const listAgents = fixture.gateway.listAgents as ReturnType<typeof vi.fn>;
    // Call 1 = merged directory scan; call 2 = the REAL guard's real-time
    // descendant list for child-a (transient RPC failure makes the guard
    // throw); call 3+ = the guard's live list for child-b.
    listAgents
      .mockImplementationOnce(async () => agents)
      .mockImplementationOnce(async () => {
        throw new Error("transient live-list failure");
      })
      .mockImplementation(async () => agents);

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    await fixture.reclaimer.flush();
    const [resultA, resultB] = await Promise.all([first, second]);

    // B is fully isolated from A's guard failure (pre-merge semantics restored:
    // mirrors scratch-R2/repro-old-code-comparison.test.ts expectations).
    expect(resultB.children).toEqual([
      { serverId: "srv_home", hostLabel: null, agentId: "child-b", outcome: { status: "archived" } },
    ]);
    expect(resultB.warnings).toEqual([]);
    expect(fixture.stubs.get("srv_home")!.archive).toHaveBeenCalledTimes(1);
    // A's failing child is contained at CHILD granularity: a synthesized
    // skipped outcome plus a parent-scoped warning, never a host-wide abort.
    expect(resultA.children).toHaveLength(1);
    expect(resultA.children[0]!.agentId).toBe("child-a");
    expect(resultA.children[0]!.outcome.status).toBe("skipped");
    expect(
      resultA.children[0]!.outcome.status === "skipped" && resultA.children[0]!.outcome.reason,
    ).toContain("transient live-list failure");
    expect(resultA.warnings.join(" ")).toContain("child-a");
    expect(resultA.warnings.join(" ")).toContain("transient live-list failure");
    // One scan per host is preserved: scan(1) + guard live-lists(2) = 3.
    expect(listAgents).toHaveBeenCalledTimes(3);
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);
    expect(fixture.auditEntries.map((entry) => [entry.targetId, entry.status])).toEqual([
      ["child-a", "skipped"],
      ["child-b", "repaired"],
    ]);
  });

  test("a guard exception for one child does not skip the next child of the same parent", async () => {
    const clock = makeFakeClock();
    const agents = [remoteChild("child-a1", SELF, PARENT), remoteChild("child-a2", SELF, PARENT)];
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    const listAgents = fixture.gateway.listAgents as ReturnType<typeof vi.fn>;
    listAgents
      .mockImplementationOnce(async () => agents)
      .mockImplementationOnce(async () => {
        throw new Error("transient live-list failure");
      })
      .mockImplementation(async () => agents);

    const pending = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    const result = await pending;

    expect(result.children.map((child) => [child.agentId, child.outcome.status])).toEqual([
      ["child-a1", "skipped"],
      ["child-a2", "archived"],
    ]);
    expect(fixture.stubs.get("srv_home")!.archive).toHaveBeenCalledTimes(1);
    expect(fixture.auditEntries.map((entry) => entry.status)).toEqual(["skipped", "repaired"]);
  });

  test("a host-level scan failure still warns every parent and archives nothing", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: {
        srv_home: { agents: [remoteChild("child-a", SELF, PARENT), remoteChild("child-b", SELF, PARENT_2)] },
      },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });
    (fixture.gateway.listAgents as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("route closed"));

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT_2);
    await fixture.reclaimer.flush();
    const [resultA, resultB] = await Promise.all([first, second]);

    expect(resultA.warnings[0]).toContain("child scan failed");
    expect(resultB.warnings[0]).toContain("child scan failed");
    expect(resultA.children).toEqual([]);
    expect(resultB.children).toEqual([]);
    expect(fixture.stubs.get("srv_home")!.archive).not.toHaveBeenCalled();
    expect(fixture.stubs.get("srv_home")!.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("P4-8 dispose window before hosts.list (R2-3)", () => {
  test("dispose during getLocalApi starts no hosts.list and settles waiters", async () => {
    const clock = makeFakeClock();
    const gate = deferred<PaseoApi>();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home" }],
      remotes: { srv_home: { agents: [remoteChild("child-a", SELF, PARENT)] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
      getLocalApiOverride: () => gate.promise,
    });

    const pending = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    const flushed = fixture.reclaimer.flush();
    await drainMicrotasks();
    expect(fixture.hostsListSpy).not.toHaveBeenCalled();

    // dispose lands while getLocalApi() is still pending.
    fixture.reclaimer.dispose();
    gate.resolve(fixture.localApi);
    await flushed;
    const result = await pending;

    expect(fixture.hostsListSpy).not.toHaveBeenCalled();
    expect(fixture.clientSpy).not.toHaveBeenCalled();
    expect(fixture.gateway.listAgents).not.toHaveBeenCalled();
    expect(result.warnings.join(" ")).toContain("disposed");
    expect(clock.timerCount()).toBe(0);
  });
});

describe("P4-9 availability-aware directory caching (R2-4)", () => {
  test("an offline host is not cached: recovery within the TTL is re-probed and reclaimed", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home", status: "offline" }],
      remotes: { srv_home: { agents: [remoteChild("child-a", SELF, PARENT)] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });

    const offline = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    const offlineResult = await offline;
    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(1);
    expect(offlineResult.hostsSkipped).toEqual([
      { serverId: "srv_home", label: null, reason: 'host status "offline"' },
    ]);
    expect(fixture.clientSpy).not.toHaveBeenCalled();

    // t0+1s: the host recovered online. The offline directory must NOT have
    // been cached, so this trigger re-queries hosts.list and reclaims.
    fixture.hostsListSpy.mockImplementation(async () => ({
      self: { serverId: SELF, label: "local" },
      hosts: [
        {
          registrationId: "hst_0",
          serverId: "srv_home",
          label: null,
          source: { id: "s", key: "k" },
          metadata: {},
          enabled: true,
          status: "online",
          targetDescription: "",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
      ],
    }));
    clock.setNow(1_000);
    const recovered = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    const recoveredResult = await recovered;

    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(2);
    expect(recoveredResult.children.map((child) => child.agentId)).toEqual(["child-a"]);
    expect(fixture.stubs.get("srv_home")!.archive).toHaveBeenCalledTimes(1);
  });

  test("a disabled host also prevents caching the directory", async () => {
    const clock = makeFakeClock();
    const fixture = makeFixture({
      hosts: [{ serverId: "srv_home", enabled: false }],
      remotes: { srv_home: { agents: [] } },
      scheduler: clock.scheduler,
      nowFn: clock.now,
    });

    const first = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await first;
    clock.setNow(1_000);
    const second = fixture.reclaimer.reclaimChildrenOfArchivedParent(PARENT);
    await fixture.reclaimer.flush();
    await second;

    expect(fixture.hostsListSpy).toHaveBeenCalledTimes(2);
  });
});
