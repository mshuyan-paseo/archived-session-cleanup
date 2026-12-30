/**
 * R218 (Wave 2A) + R223 (Wave 2B) — regressions for Paseo 0.23.0 scoped
 * `context.paseo` disposal and the explicit `server.paseo` service identity:
 *
 *  - `createScopedPaseo()` mirrors the 0.23.0 caller-scoped API: every call is
 *    valid while the RPC handler runs, then `dispose()` makes every later
 *    property read / method call throw the exact host error
 *    `Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.`
 *  - `contribute()` must resolve the long-lived service API once directly
 *    from the 0.23.0 `server.paseo` property. The former 0.22.4 transitional
 *    hook/RPC capture fallback is deleted (R223): a host without
 *    `server.paseo` fails closed at contribution time with an explicit
 *    Paseo >=0.23.0 error, before registering any handler/hook or touching
 *    the gateway. Background audit / repair / cleanup must keep working
 *    after the triggering RPC's scoped API was disposed, and cleanup
 *    protection must still refuse a target restored mid-flight.
 *  - `handleSanitizedSubscription` must forward the host context losslessly
 *    (0.23.0 added required `account` and `origin`), never rebuilding a narrow
 *    `{ paseo, signal, push }` literal that drops them. R223 pins the strict
 *    0.23.0 handler context types (`account`/`origin`) and the typed
 *    registration host surface used by the sanitizing boundary.
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import type {
  PluginAccount,
  PluginCallOrigin,
  PluginHandlerContext,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import {
  SANITIZED_SUBSCRIPTION,
  handleSanitizedSubscription,
  type SanitizedRegistrationHost,
} from "../server/rpc-sanitize";
import { operationRecoverySubscription } from "../shared/contracts";
import type { PaseoApi } from "@getpaseo/client";
import type { PaseoAgentRecord } from "../server/paseo/gateway";

const hoisted = vi.hoisted(() => ({
  gateway: null as null | Record<string, unknown>,
  convergence: null as null | {
    notifyObservation: ReturnType<typeof vi.fn>;
    notifyBatchSettled: ReturnType<typeof vi.fn>;
    flushNow: ReturnType<typeof vi.fn>;
    whenIdle: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("../server/paseo/gateway", () => ({
  createPaseoGateway: () => hoisted.gateway,
}));

vi.mock("../server/state/revocation-convergence", () => ({
  RESURRECTION_CONVERGENCE_INTERVAL_MS: 15_000,
  createResurrectionConvergence: () => {
    hoisted.convergence = {
      notifyObservation: vi.fn(),
      notifyBatchSettled: vi.fn(),
      flushNow: vi.fn(async () => {}),
      whenIdle: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    };
    return hoisted.convergence;
  },
}));

/**
 * Exact host message emitted by @getpaseo/server 0.23.0 after an RPC handler
 * settles and its caller-scoped API is disposed (plugin-process.js).
 */
export const CALL_SCOPE_ENDED_MESSAGE =
  "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";

/**
 * Faithful 0.23.0 caller-scoped PaseoApi double. Before dispose it forwards
 * (wrapping returned handles/objects); after dispose ANY property read or
 * method invocation throws the host's caller-scope-ended error.
 */
export function createScopedPaseo(backing: PaseoApi) {
  let disposed = false;
  const assertAlive = (): void => {
    if (disposed) throw new Error(CALL_SCOPE_ENDED_MESSAGE);
  };
  const wrap = (value: unknown): unknown => {
    if (value === null) return value;
    if (typeof value !== "object" && typeof value !== "function") return value;
    return new Proxy(value as object, {
      get(target, property, receiver) {
        assertAlive();
        const member = Reflect.get(target, property, receiver);
        if (typeof member === "function") {
          return (...args: unknown[]) => {
            assertAlive();
            const result = Reflect.apply(member, target, args);
            if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
              assertAlive();
              return Promise.resolve(result).then((resolved) => wrap(resolved));
            }
            return wrap(result);
          };
        }
        return wrap(member);
      },
      apply(target, _thisArg, args) {
        assertAlive();
        const result = Reflect.apply(target as (...a: unknown[]) => unknown, undefined, args);
        return wrap(result);
      },
    });
  };
  return {
    paseo: wrap(backing) as PaseoApi,
    dispose: () => {
      disposed = true;
    },
    isDisposed: () => disposed,
  };
}

type Handler = (input: unknown, context: unknown) => unknown;
type HookHandler = (payload: unknown, context: unknown) => unknown;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function agentRecord(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\fixture",
    workspaceId: null,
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

interface FakeGateway {
  snapshot: PaseoAgentRecord[];
  listLocalAgents: ReturnType<typeof vi.fn>;
  startObservation: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  deleteAgent: ReturnType<typeof vi.fn>;
  refreshLocalAgent: ReturnType<typeof vi.fn>;
  listAgents: ReturnType<typeof vi.fn>;
  resolveWorkspaceStatuses: ReturnType<typeof vi.fn>;
}

function makeGateway(snapshot: PaseoAgentRecord[]): FakeGateway {
  const gateway: FakeGateway = {
    snapshot,
    listLocalAgents: vi.fn(async () => snapshot),
    startObservation: vi.fn((callbacks: { onSnapshot?: (records: PaseoAgentRecord[]) => void }) => {
      callbacks.onSnapshot?.(snapshot);
      return () => {};
    }),
    dispose: vi.fn(async () => {}),
    deleteAgent: vi.fn(async () => {}),
    refreshLocalAgent: vi.fn(async (agentId: string) => snapshot.find((record) => record.id === agentId) ?? null),
    listAgents: vi.fn(async (api: PaseoApi) => {
      const result = await api.agents.list({
        filter: { includeArchived: true, includeBackground: true, includeInternal: false },
        page: { limit: 200 },
      });
      return result.entries.map((entry) => entry.agent as unknown as PaseoAgentRecord);
    }),
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] })),
  };
  return gateway;
}

const originalEnv = new Map<string, string | undefined>();
const ENV_KEYS = [
  "PASEO_HOME",
  "ANTIGRAVITY_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "DSH_HOME",
  "XDG_DATA_HOME",
  "OPENCODE_DB",
] as const;

let tempHome: string | null = null;
let cleanupContribution: (() => Promise<void>) | null = null;

async function mountContribution(gateway: FakeGateway, servicePaseo: PaseoApi) {
  hoisted.gateway = gateway as unknown as Record<string, unknown>;
  hoisted.convergence = null;
  const handlers = new Map<string, Handler>();
  const hooks = new Map<string, HookHandler>();
  const server: Record<string, unknown> = {
    handle: vi.fn((contract: { name: string }, handler: Handler) => {
      handlers.set(contract.name, handler);
    }),
    addHook: vi.fn((name: string, handler: HookHandler) => {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    }),
    paseo: servicePaseo,
  };
  const mod = await import("../index.server");
  const cleanup = mod.default(server as never);
  cleanupContribution = cleanup as () => Promise<void>;
  return { handlers, hooks, cleanup: cleanup as () => Promise<void>, server };
}

/**
 * R223: a host without the 0.23.0 `server.paseo` service API must be rejected
 * explicitly at contribution time. `includeUndefinedProperty` covers both a
 * missing property (pre-0.23 shape) and an explicit `paseo: undefined`.
 */
async function mountMissingServicePaseo(gateway: FakeGateway, includeUndefinedProperty: boolean) {
  hoisted.gateway = gateway as unknown as Record<string, unknown>;
  hoisted.convergence = null;
  const handlers = new Map<string, Handler>();
  const hooks = new Map<string, HookHandler>();
  const server: Record<string, unknown> = {
    handle: vi.fn((contract: { name: string }, handler: Handler) => {
      handlers.set(contract.name, handler);
    }),
    addHook: vi.fn((name: string, handler: HookHandler) => {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    }),
  };
  if (includeUndefinedProperty) server.paseo = undefined;
  const mod = await import("../index.server");
  const contribute = mod.default;
  return {
    handlers,
    hooks,
    server,
    contribute: () => contribute(server as never),
  };
}

async function callStatus(handlers: Map<string, Handler>, operationId?: string) {
  const handler = handlers.get("archived-cleanup.op.status");
  if (!handler) throw new Error("op.status not registered");
  const out = (await handler(
    operationId ? { operationId } : {},
    { paseo: {}, account: ACCOUNT, origin: ORIGIN },
  )) as {
    operation: null | { status?: string; [key: string]: unknown };
  };
  return out.operation;
}

async function waitForStatus(
  handlers: Map<string, Handler>,
  predicate: (operation: null | { status?: string; [key: string]: unknown }) => boolean,
  attempts = 600,
) {
  for (let i = 0; i < attempts; i += 1) {
    const op = await callStatus(handlers);
    if (predicate(op)) return op!;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("operation status condition not reached");
}

async function waitFor(predicate: () => boolean, attempts = 300): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

const ACCOUNT = { id: "account-1", displayName: "Owner", permissions: ["daemon.manage"] };
const ORIGIN = { kind: "rpc", requestId: "req-r218" };

function rpcContext(paseo: PaseoApi) {
  return { paseo, account: ACCOUNT, origin: ORIGIN };
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  tempHome = await mkdtemp(path.join(os.tmpdir(), "asc-r218-service-paseo-"));
  process.env.PASEO_HOME = tempHome;
  for (const key of ENV_KEYS) {
    if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  }
  const providerRoots: Record<(typeof ENV_KEYS)[number], string> = {
    PASEO_HOME: tempHome,
    ANTIGRAVITY_HOME: path.join(tempHome, "antigravity"),
    CLAUDE_CONFIG_DIR: path.join(tempHome, "claude"),
    CODEX_HOME: path.join(tempHome, "codex"),
    DSH_HOME: path.join(tempHome, "dsh"),
    XDG_DATA_HOME: path.join(tempHome, "xdg"),
    OPENCODE_DB: path.join(tempHome, "xdg", "opencode", "opencode.db"),
  };
  for (const key of ENV_KEYS) {
    const value = providerRoots[key];
    process.env[key] = value;
    if (key !== "PASEO_HOME" && key !== "OPENCODE_DB") await mkdir(value, { recursive: true });
  }
});

afterEach(async () => {
  if (cleanupContribution) {
    try {
      await cleanupContribution();
    } catch {
      // best-effort unload of timers/hooks
    }
    cleanupContribution = null;
  }
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
  if (tempHome) {
    await rm(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    tempHome = null;
  }
  hoisted.gateway = null;
  hoisted.convergence = null;
  vi.restoreAllMocks();
});

describe("R218 D-A5: 0.23.0 server.paseo keeps background tasks alive after scoped context disposal", () => {
  it("audit: uses server.paseo for hosts.list/hosts.client instead of the disposed handler context", async () => {
    const gate = deferred<void>();
    const child = agentRecord("child-1", {
      labels: {
        "paseo.parent-server-id": "remote-host",
        "paseo.parent-agent-id": "parent-1",
      },
    });
    const parent = agentRecord("parent-1", { archivedAt: "2026-12-20T00:00:00.000Z" });
    const remoteApi = {
      agents: {
        list: vi.fn(async () => ({
          entries: [{ agent: parent }],
          pageInfo: { hasMore: false, nextCursor: null },
        })),
      },
      dispose: vi.fn(async () => {}),
    };
    const servicePaseo = {
      hosts: {
        list: vi.fn(async () => ({
          self: { serverId: "local-host" },
          hosts: [{ serverId: "remote-host", label: "Remote", enabled: true, status: "online" }],
        })),
        client: vi.fn(async () => remoteApi),
      },
      agents: { ref: vi.fn(), list: vi.fn() },
    } as unknown as PaseoApi;
    const gateway = makeGateway([child]);
    gateway.listLocalAgents = vi.fn(async () => {
      await gate.promise;
      return [child];
    });
    const scopedBacking = {
      hosts: { list: vi.fn(), client: vi.fn() },
      agents: { ref: vi.fn(), list: vi.fn() },
    } as unknown as PaseoApi;
    const scope = createScopedPaseo(scopedBacking);
    const { handlers } = await mountContribution(gateway, servicePaseo);

    const start = handlers.get("archived-cleanup.op.start")!;
    const started = (await start({ kind: "audit" }, rpcContext(scope.paseo))) as {
      operation: { id: string; status: string };
    };
    expect(started.operation.status).toBe("running");
    // The host disposes the caller-scoped API as soon as the handler settles.
    scope.dispose();
    expect(scope.isDisposed()).toBe(true);
    gate.resolve();

    const done = await waitForStatus(
      handlers,
      (op) => op?.id === started.operation.id && op.status === "completed",
    );
    const report = done.auditReport as {
      warnings: string[];
      crossHostOrphanChildren: Array<Record<string, unknown>>;
    };
    expect(report.warnings).toEqual([]);
    expect(report.crossHostOrphanChildren).toContainEqual(
      expect.objectContaining({
        agentId: "child-1",
        parentAgentId: "parent-1",
        classification: "orphan",
        reason: "parent_archived",
      }),
    );
    expect((servicePaseo.hosts.list as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((servicePaseo.hosts.client as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith("remote-host");
    expect((scopedBacking.hosts.list as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((scopedBacking.hosts.client as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("repair: archives an orphan through server.paseo after the handler context was disposed", async () => {
    const gate = deferred<void>();
    const orphan = agentRecord("orphan-1", { workspaceId: "ws-archived" });
    const archivedAt = "2026-12-21T00:00:00.000Z";
    const refresh = vi.fn(async () => ({ agent: { ...orphan, status: "idle", archivedAt: null } }));
    const archive = vi.fn(async () => ({ ...orphan, status: "idle", archivedAt }));
    const ref = vi.fn(() => ({ refresh, archive }));
    const servicePaseo = {
      agents: { ref, list: vi.fn() },
    } as unknown as PaseoApi;
    const gateway = makeGateway([orphan]);
    gateway.listLocalAgents = vi.fn(async () => {
      await gate.promise;
      return [orphan];
    });
    gateway.resolveWorkspaceStatuses = vi.fn(async () => ({
      statuses: new Map([["ws-archived", "archived"]]),
      warnings: [],
    }));
    const scope = createScopedPaseo({
      agents: { ref: vi.fn(), list: vi.fn() },
    } as unknown as PaseoApi);
    const { handlers } = await mountContribution(gateway, servicePaseo);

    const start = handlers.get("archived-cleanup.op.start")!;
    const started = (await start(
      { kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: false },
      rpcContext(scope.paseo),
    )) as { operation: { id: string; status: string } };
    expect(started.operation.status).toBe("running");
    scope.dispose();
    gate.resolve();

    const done = await waitForStatus(
      handlers,
      (op) => op?.id === started.operation.id && op.status === "completed",
    );
    expect(done.repairReport).toMatchObject({
      dryRun: false,
      results: [
        {
          category: "orphanWorkspaceAgents",
          targetId: "orphan-1",
          status: "repaired",
          error: null,
        },
      ],
    });
    expect(ref).toHaveBeenCalledWith("orphan-1");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledTimes(1);
  });

  it("cleanup: refreshes and deletes the still-archived target via the opted-in gateway read face and still refuses a mid-flight restored target (fail-closed)", async () => {
    const gate = deferred<void>();
    const archivedAt = "2026-12-20T00:00:00.000Z";
    const archOk = agentRecord("arch-ok", { archivedAt, persistence: null });
    const archRestored = agentRecord("arch-restored", { archivedAt, persistence: null });
    const refreshed: Record<string, PaseoAgentRecord> = {
      "arch-ok": { ...archOk, archivedAt },
      "arch-restored": { ...archRestored, archivedAt: null },
    };
    const ref = vi.fn();
    const servicePaseo = {
      agents: { ref, list: vi.fn() },
    } as unknown as PaseoApi;
    const gateway = makeGateway([archOk, archRestored]);
    const refreshedCalls: string[] = [];
    gateway.refreshLocalAgent = vi.fn(async (agentId: string) => {
      refreshedCalls.push(agentId);
      return refreshed[agentId] ?? null;
    });
    gateway.listLocalAgents = vi.fn(async () => {
      await gate.promise;
      return [archOk, archRestored];
    });
    const scope = createScopedPaseo({
      agents: { ref: vi.fn(), list: vi.fn() },
    } as unknown as PaseoApi);
    const { handlers } = await mountContribution(gateway, servicePaseo);

    const start = handlers.get("archived-cleanup.op.start")!;
    const started = (await start(
      { kind: "cleanup", agentIds: ["arch-ok", "arch-restored"] },
      rpcContext(scope.paseo),
    )) as { operation: { id: string; status: string; agentIds: string[] } };
    expect(started.operation).toMatchObject({
      status: "running",
      agentIds: ["arch-ok", "arch-restored"],
    });
    scope.dispose();
    gate.resolve();

    const done = await waitForStatus(
      handlers,
      (op) => op?.id === started.operation.id && op.status === "completed",
    );
    const results = done.cleanupResults as Array<Record<string, unknown>>;
    expect(results).toHaveLength(2);
    const ok = results.find((row) => row.agentId === "arch-ok");
    expect(ok).toMatchObject({
      agentId: "arch-ok",
      status: "deleted",
      providerDeleted: false,
      paseoDeleted: true,
      partialDeletion: false,
      error: null,
      receipt: { targetId: "arch-ok", status: "deleted", paseoDeleted: true },
    });
    const restored = results.find((row) => row.agentId === "arch-restored");
    expect(restored).toMatchObject({
      agentId: "arch-restored",
      status: "not_archived",
      providerDeleted: false,
      paseoDeleted: false,
      partialDeletion: false,
      error: "目标已不再归档",
      receipt: { targetId: "arch-restored", status: "skipped", reason: "not_archived", paseoDeleted: false },
    });
    for (const row of results) {
      expect(String(row.error ?? "")).not.toContain("Caller-scoped");
    }
    // R237 / S-B1: the guard refresh rides the gateway's opted-in local read
    // face, never the blind server.paseo exact-id path.
    expect(gateway.refreshLocalAgent).toHaveBeenCalledWith("arch-ok");
    expect(gateway.refreshLocalAgent).toHaveBeenCalledWith("arch-restored");
    expect([...refreshedCalls].sort()).toEqual(["arch-ok", "arch-restored"]);
    expect(ref).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).toHaveBeenCalledTimes(1);
    expect(gateway.deleteAgent).toHaveBeenCalledWith("arch-ok");
    expect(done.cleanupSummary).toMatchObject({
      submitted: 2,
      processed: 2,
      deleted: 1,
      providerDeletedCount: 0,
      paseoDeletedCount: 1,
    });
  });

  it("archive hook: the cross-host reclaimer uses server.paseo, never the hook's scoped context.paseo", async () => {
    const servicePaseo = {
      hosts: { list: vi.fn(async () => ({ self: { serverId: "local-host" }, hosts: [] })), client: vi.fn() },
      agents: { ref: vi.fn(), list: vi.fn() },
    } as unknown as PaseoApi;
    const scopedBacking = {
      hosts: { list: vi.fn(), client: vi.fn() },
      agents: { ref: vi.fn(), list: vi.fn() },
    } as unknown as PaseoApi;
    const scope = createScopedPaseo(scopedBacking);
    const gateway = makeGateway([]);
    const { hooks } = await mountContribution(gateway, servicePaseo);
    const archiveHook = hooks.get("agent.archive.after");
    expect(typeof archiveHook).toBe("function");
    await archiveHook!({ agent: { id: "parent-1" } }, rpcContext(scope.paseo));
    scope.dispose();

    await waitFor(() => (servicePaseo.hosts.list as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect((servicePaseo.hosts.list as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((scopedBacking.hosts.list as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((call) => call.map(String).join(" "))
      .join("\n");
    expect(warned).not.toContain("Caller-scoped");
  });
});

describe("R223: server.paseo is mandatory — the 0.22.4 legacy capture fallback is removed", () => {
  async function expectFailClosed(includeUndefinedProperty: boolean): Promise<void> {
    const gateway = makeGateway([]);
    const missing = await mountMissingServicePaseo(gateway, includeUndefinedProperty);
    expect(() => missing.contribute()).toThrow(
      /requires Paseo >=0\.23\.0.*server\.paseo|server\.paseo.*Paseo >=0\.23\.0/i,
    );
    // Fail-fast at the top of contribute(): no RPC/hook registration, no
    // observation start, no background cleanup fallback through a later
    // caller-scoped context.paseo.
    expect(missing.handlers.size).toBe(0);
    expect(missing.hooks.size).toBe(0);
    expect(gateway.startObservation).not.toHaveBeenCalled();
    expect(gateway.dispose).not.toHaveBeenCalled();
  }

  it("contribute() fails closed on a host with missing property server.paseo before registering anything", async () => {
    await expectFailClosed(false);
  });

  it("contribute() fails closed on a host with explicit undefined server.paseo before registering anything", async () => {
    await expectFailClosed(true);
  });

  it("index.server.ts no longer contains any 0.22.4 capture or background fallback path", async () => {
    const source = await readFile(new URL("../index.server.ts", import.meta.url), "utf8");
    for (const forbidden of [
      "legacyHookPaseo",
      "legacyRpcPaseo",
      "captureLegacyHookPaseo",
      "captureLegacyRpcPaseo",
      "resolveBackgroundPaseo",
    ]) {
      expect(source).not.toContain(forbidden);
    }
    expect(source).toContain("server.paseo");
    expect(source).toContain("Paseo >=0.23.0");
  });
});

describe("R223 D-A6: strict 0.23.0 sanitized subscription context is forwarded losslessly", () => {
  type RecoveryEvent = { type: "recovery_available"; operationId: string };
  type TypedSubscriptionHandler = (
    input: unknown,
    context: PluginSubscriptionContext<RecoveryEvent>,
  ) => unknown;

  it("preserves typed account, origin and every other host context field, while still redacting pushed events", async () => {
    const registered: Array<{ contract: PluginSubscriptionContract; handler: TypedSubscriptionHandler }> = [];
    const fakeServer = {
      handle(contract: PluginSubscriptionContract, handler: TypedSubscriptionHandler) {
        registered.push({ contract, handler });
      },
    };
    const outerPush = vi.fn(async (_event: unknown) => {});
    const signal = new AbortController().signal;
    const scopedPaseo = { marker: "paseo-identity" } as unknown as PaseoApi;
    const account: PluginAccount = {
      id: "account-1",
      service: false,
      label: "Owner",
      permissions: ["daemon.manage"],
      metadata: { tier: "owner" },
    };
    const origin: PluginCallOrigin = {
      sessionId: "session-r223",
      agentId: "agent-r223",
      scheduleId: "schedule-r223",
      transport: "local_ipc",
    };
    const extra = { featureFlag: true, nested: { keep: "verbatim" } };
    const hostContext: PluginSubscriptionContext<RecoveryEvent> & { extra: typeof extra } = {
      paseo: scopedPaseo,
      signal,
      push: outerPush,
      account,
      origin,
      extra,
    };
    let received: (PluginSubscriptionContext<RecoveryEvent> & { extra: typeof extra }) | null = null;
    handleSanitizedSubscription(fakeServer as unknown as SanitizedRegistrationHost, operationRecoverySubscription, (_input, context) => {
      // Strict 0.23.0 type assertions: the sanitized handler context exposes
      // the required `account` and `origin` members with their real types.
      const typed: PluginHandlerContext = context;
      const accountId: string = typed.account.id;
      const originSession: string | undefined = typed.origin.sessionId;
      expect(accountId).toBe(account.id);
      expect(originSession).toBe(origin.sessionId);
      received = context as PluginSubscriptionContext<RecoveryEvent> & { extra: typeof extra };
    });
    expect(registered).toHaveLength(1);
    expect(registered[0]!.contract).toBe(operationRecoverySubscription);
    expect(registered[0]!.contract.permissions).toEqual(["daemon.manage"]);
    expect(
      (registered[0]!.handler as unknown as Record<symbol, unknown>)[SANITIZED_SUBSCRIPTION],
    ).toBe(true);

    await registered[0]!.handler({}, hostContext);
    expect(received).not.toBeNull();
    const safe = received!;
    // 0.23.0 PluginHandlerContext added required account + origin; any extra
    // host-provided field must survive the sanitizing boundary too.
    expect(safe.account).toBe(account);
    expect(safe.account.permissions).toEqual(["daemon.manage"]);
    expect(safe.account.metadata).toEqual({ tier: "owner" });
    expect(safe.origin).toBe(origin);
    expect(safe.origin.agentId).toBe("agent-r223");
    expect(safe.extra).toBe(extra);
    expect(safe.paseo).toBe(scopedPaseo);
    expect(safe.signal).toBe(signal);
    expect(safe.push).not.toBe(outerPush);

    // The push wrapper still redacts diagnostic fields before leaving.
    await safe.push({
      type: "recovery_available",
      operationId: "op-1",
      error: "failure at C:\\Users\\privuser\\secret-dir\\state.json",
    } as RecoveryEvent & { error: string });
    expect(outerPush).toHaveBeenCalledTimes(1);
    const pushed = outerPush.mock.calls[0]![0] as Record<string, unknown>;
    expect(pushed.operationId).toBe("op-1");
    expect(String(pushed.error)).not.toContain("privuser");
    expect(String(pushed.error)).not.toContain("secret-dir");
  });
});
