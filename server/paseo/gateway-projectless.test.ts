/**
 * Dispatch 100-A G1-05: projectless opt-in consistency design.
 *
 * The host double faithfully replicates the Paseo 0.23.1
 * COMPAT(projectlessWorkspaces) gates (server/session.js): for a client that
 * did NOT advertise `projectless_workspaces`,
 *  - fetch_agents_response / fetch_workspaces_response entries with a null
 *    project are filtered out;
 *  - workspace.archive.list.response rows with projectId === null are filtered;
 *  - an agent_update upsert whose payload.project === null is DOWNGRADED to
 *    kind:"remove";
 *  - exact-id `fetch_agent_response` also returns `agent: null` for a
 *    projectless agent (0.23.1 `handleFetchAgent`), so `refresh()` through a
 *    non-opted-in API cannot see it either.
 * An opted-in client receives everything intact.
 *
 * The gateway's managed lean connection must opt in, and the integrity-critical
 * LOCAL reads (full active agent list + workspace membership) must route through
 * that SAME opted-in connection — otherwise a projectless session is "observable
 * but not re-checkable/cleanable" (the asymmetry trap). context.paseo /
 * server.paseo stay for hooks/config/hosts; R237 makes the per-target refresh
 * a gateway-owned opted-in read too (`refreshLocalAgent`, which uses the same
 * managed connection as `listLocalAgents`), so the live archived guard never
 * calls the blind exact-id path. Remote hosts.client reads keep the
 * host-controlled upstream boundary (documented, not worked around).
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoAgent, PaseoApi } from "@getpaseo/client";

import { cleanupArchivedSessions, listArchivedSessions } from "../service";
import { runConsistencyRepair, type AuditDependencies } from "../audit/reconciler";
import type { ProviderLifecycleAdapter as EngineAdapter } from "../cleanup/types";
import { createResidualLedger } from "../cleanup/ledger";
import { createSessionEngine } from "../cleanup/runtime";
import type { EphemeralExecutor } from "../cleanup/record-engine";
import type { DeletionAuditEntry } from "../audit/audit-log";
import {
  createPaseoGateway,
  type GatewayClientConfig,
  type GatewayDaemonClient,
  type PaseoAgentRecord,
  type PaseoGateway,
} from "./gateway";

const SAFE_ID = "4f3c1a2e-9b7d-4c1e-8f00-123456789abc";
const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function agentSnapshot(id: string, overrides: Record<string, unknown> = {}): PaseoAgent {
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
    ...overrides,
  } as unknown as PaseoAgent;
}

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

interface HostState {
  agents: Array<{ agent: PaseoAgent; project: { projectId: string } | null }>;
  activeWorkspaces: Array<{ id: string; projectId: string | null; background: boolean }>;
  archivedWorkspaces: Array<{ workspaceId: string; projectId: string | null; name: string }>;
}

/**
 * Faithful host-side compat API double: the transform is applied BEFORE
 * delivery, exactly like workspaceProjectlessForClient(message, supports).
 */
function makeCompatApi(state: HostState, optedIn: boolean) {
  const handlers: { update: ((message: unknown) => void) | null } = { update: null };
  const visibleAgents = () =>
    optedIn ? state.agents : state.agents.filter((entry) => entry.project !== null);
  const subscription = {
    subscriptionId: "sub-pl",
    subscribe: vi.fn((observer: { update: (m: unknown) => void; snapshot: (s: unknown) => void }) => {
      handlers.update = observer.update;
      return () => {};
    }),
    release: vi.fn(async () => {}),
  };
  const list = vi.fn(async (options?: { subscribe?: object; page?: { cursor?: string } }) => {
    const base = {
      requestId: "req-pl",
      subscriptionId: null,
      entries: visibleAgents().map((entry) => ({ agent: entry.agent, project: entry.project })),
      pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    };
    if (options?.subscribe) return { ...base, subscription, subscriptionId: "sub-pl" };
    return base;
  });
  const workspacesList = vi.fn(async () => ({
    requestId: "req-ws-pl",
    subscriptionId: null,
    entries: optedIn
      ? state.activeWorkspaces
      : state.activeWorkspaces.filter((workspace) => workspace.projectId !== null),
    pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
  }));
  const ref = vi.fn((agentId: string) => {
    const reload = vi.fn(async () => {
      throw new Error("reload() must never be called by a read-only refresh");
    });
    const refresh = vi.fn(async () => {
      const entry = state.agents.find((candidate) => candidate.agent.id === agentId);
      if (!entry) return null;
      // Faithful 0.23.1 `handleFetchAgent` exact-id gate: a projectless record
      // is reported as `{agent:null}` (SDK `fetchAgent` maps that to `null`)
      // to any client lacking `projectless_workspaces`.
      if (entry.project === null && !optedIn) return null;
      return { agent: entry.agent, project: entry.project };
    });
    return { refresh, reload };
  });
  const api = {
    agents: { list, ref },
    workspaces: { list: workspacesList },
    observeEvents: vi.fn(() => ({ release: vi.fn(async () => {}), subscribe: vi.fn() })),
    dispose: vi.fn(async () => {}),
  };
  const pushAgentUpdate = (entry: { agent: PaseoAgent; project: { projectId: string } | null }) => {
    const message =
      !optedIn && entry.project === null
        ? { type: "agent_update", payload: { kind: "remove", agentId: entry.agent.id } }
        : { type: "agent_update", payload: { kind: "upsert", agent: entry.agent, project: entry.project } };
    handlers.update?.(message);
  };
  return { api, subscription, pushAgentUpdate, list, ref, workspacesList };
}

function makeFakeDaemon(state: HostState) {
  const client = {
    isConnected: false,
    optedIn: false,
    connect: vi.fn(async () => {
      client.isConnected = true;
    }),
    close: vi.fn(async () => {
      client.isConnected = false;
    }),
    deleteAgent: vi.fn(async (_agentId: string) => {}),
    // R237 R2 F01: exact read-only `fetch_workspace_request` (getWorkspace).
    // Active background/projectless workspaces are returned by exact id for
    // the opted-in managed connection; archived/missing return null.
    fetchWorkspace: vi.fn(async (workspaceId: string) => {
      const active = state.activeWorkspaces.find((workspace) => workspace.id === workspaceId);
      if (!active) return null;
      return {
        id: active.id,
        projectId: active.projectId,
        background: active.background,
        archivedAt: null,
        name: active.id,
      };
    }),
    // Host compat: workspace.archive.list.response filters projectId === null
    // for a non-opted-in client.
    listArchivedWorkspaces: vi.fn(async (options: { workspaceId?: string }) => {
      const rows = client.optedIn
        ? state.archivedWorkspaces
        : state.archivedWorkspaces.filter((workspace) => workspace.projectId !== null);
      const hit = options.workspaceId
        ? rows.filter((workspace) => workspace.workspaceId === options.workspaceId)
        : rows;
      return { workspaces: hit, hasMore: false };
    }),
    subscribe: vi.fn((_handler: (event: unknown) => void) => () => {}),
  };
  return client;
}

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-gateway-projectless-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function makeProjectlessGateway(state: HostState) {
  const daemon = makeFakeDaemon(state);
  let capturedConfig: GatewayClientConfig | null = null;
  const compat = makeCompatApi(state, true); // rebuilt per client below
  let currentCompat = compat;
  const gateway = createPaseoGateway({
    paseoHome: home,
    createDaemonClient: (_address, config) => {
      capturedConfig = config;
      daemon.optedIn = Boolean(
        (config.capabilities as Record<string, unknown> | undefined)?.projectless_workspaces,
      );
      currentCompat = makeCompatApi(state, daemon.optedIn);
      return daemon as unknown as GatewayDaemonClient;
    },
    createApi: () => currentCompat.api as unknown as PaseoApi,
  });
  return { gateway, daemon, getCompat: () => currentCompat, getConfig: () => capturedConfig };
}

describe("G1-05: managed connection opt-in and consistent local reads", () => {
  test("the managed lean connection advertises projectless_workspaces", async () => {
    const state: HostState = { agents: [], activeWorkspaces: [], archivedWorkspaces: [] };
    const { gateway, getConfig } = makeProjectlessGateway(state);
    await gateway.deleteAgent(SAFE_ID);
    expect(getConfig()?.capabilities).toMatchObject({ projectless_workspaces: true });
    await gateway.dispose();
  });

  test("listLocalAgents reads the FULL list through the opted-in managed connection (projectless included)", async () => {
    const state: HostState = {
      agents: [
        { agent: agentSnapshot("a-project"), project: { projectId: "proj-1" } },
        { agent: agentSnapshot("a-projectless", { workspaceId: "ws-pl" }), project: null },
      ],
      activeWorkspaces: [],
      archivedWorkspaces: [],
    };
    const { gateway, daemon, getCompat } = makeProjectlessGateway(state);
    // The context API must NOT be used for the integrity-critical local list.
    const contextPaseo = {
      agents: {
        list: vi.fn(async () => {
          throw new Error("context.paseo must not carry the local full list");
        }),
      },
    } as unknown as PaseoApi;

    const records = await gateway.listLocalAgents();

    expect(records.map((r) => r.id)).toEqual(["a-project", "a-projectless"]);
    expect(records[1]!.workspaceId).toBe("ws-pl");
    expect(getCompat().list).toHaveBeenCalled();
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    void contextPaseo;
    await gateway.dispose();
  });

  test("listLocalAgents fails closed after dispose", async () => {
    const state: HostState = { agents: [], activeWorkspaces: [], archivedWorkspaces: [] };
    const { gateway } = makeProjectlessGateway(state);
    await gateway.dispose();
    await expect(gateway.listLocalAgents()).rejects.toThrow(/disposed/);
  });

  test("observation on the opted-in connection receives projectless upserts intact", async () => {
    const state: HostState = {
      agents: [{ agent: agentSnapshot("a-project"), project: { projectId: "proj-1" } }],
      activeWorkspaces: [],
      archivedWorkspaces: [],
    };
    const { gateway, getCompat } = makeProjectlessGateway(state);
    const callbacks = {
      onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
      onUpdate: vi.fn((_record: PaseoAgentRecord) => {}),
      onDeleted: vi.fn((_agentId: string) => {}),
    };
    const stop = gateway.startObservation(callbacks);
    await flush();
    expect(callbacks.onSnapshot).toHaveBeenCalledTimes(1);

    const projectless = {
      agent: agentSnapshot("a-projectless", { workspaceId: "ws-pl" }),
      project: null,
    };
    state.agents.push(projectless);
    getCompat().pushAgentUpdate(projectless);

    expect(callbacks.onUpdate).toHaveBeenCalledTimes(1);
    expect(callbacks.onUpdate.mock.calls[0]![0]).toMatchObject({ id: "a-projectless", workspaceId: "ws-pl" });
    expect(callbacks.onDeleted).not.toHaveBeenCalled();
    stop();
    await gateway.dispose();
  });

  test("double fidelity: a NON-opted-in connection receives filtered lists and remove downgrades", async () => {
    // This validates the double against the host compat source itself: the
    // plugin-context connection (archiveWarnings only) never sees projectless.
    const state: HostState = {
      agents: [
        { agent: agentSnapshot("a-project"), project: { projectId: "proj-1" } },
        { agent: agentSnapshot("a-projectless", { workspaceId: "ws-pl" }), project: null },
      ],
      activeWorkspaces: [
        { id: "ws-project", projectId: "proj-1", background: false },
        { id: "ws-pl", projectId: null, background: false },
      ],
      archivedWorkspaces: [],
    };
    const legacy = makeCompatApi(state, false);
    const listed = await legacy.api.agents.list({});
    expect(listed.entries.map((entry: { agent: PaseoAgent }) => entry.agent.id)).toEqual(["a-project"]);
    const workspaces = await legacy.api.workspaces.list();
    expect(workspaces.entries.map((workspace: { id: string }) => workspace.id)).toEqual(["ws-project"]);

    const updates: unknown[] = [];
    legacy.subscription.subscribe({
      update: (message) => updates.push(message),
      snapshot: () => {},
    });
    legacy.pushAgentUpdate({
      agent: agentSnapshot("a-projectless", { workspaceId: "ws-pl" }),
      project: null,
    });
    expect(updates).toEqual([
      { type: "agent_update", payload: { kind: "remove", agentId: "a-projectless" } },
    ]);
  });

  test("resolveWorkspaceStatuses classifies projectless workspaces through the opted-in connection", async () => {
    const state: HostState = {
      agents: [],
      activeWorkspaces: [
        { id: "ws-pl-active", projectId: null, background: false },
        { id: "ws-project", projectId: "proj-1", background: false },
      ],
      archivedWorkspaces: [{ workspaceId: "ws-pl-archived", projectId: null, name: "ws-pl-archived" }],
    };
    const { gateway } = makeProjectlessGateway(state);
    const contextPaseo = {} as PaseoApi;

    const resolution = await gateway.resolveWorkspaceStatuses(contextPaseo, [
      "ws-pl-active",
      "ws-pl-archived",
      "ws-project",
    ]);

    expect(resolution.statuses.get("ws-pl-active")).toBe("active");
    expect(resolution.statuses.get("ws-pl-archived")).toBe("archived");
    expect(resolution.statuses.get("ws-project")).toBe("active");
    expect(resolution.warnings).toEqual([]);
    await gateway.dispose();
  });

  test("R237: a non-opted-in server.paseo exact-id refresh faithfully returns null for a projectless archived record", async () => {
    const projectless = agentSnapshot("a-projectless", {
      workspaceId: "ws-pl",
      archivedAt: "2026-12-01T00:00:00.000Z",
    });
    const state: HostState = {
      agents: [
        { agent: projectless, project: null },
        { agent: agentSnapshot("a-project"), project: { projectId: "proj-1" } },
      ],
      activeWorkspaces: [],
      archivedWorkspaces: [],
    };
    const legacy = makeCompatApi(state, false);

    // The real host filters exact-id fetch for non-opted-in clients, so a
    // refresh through server.paseo/context.paseo cannot see the projectless
    // archived target (SDK fetchAgent maps `{agent:null}` to null).
    expect(await legacy.api.agents.ref("a-projectless").refresh()).toBeNull();
    // A regular project-scoped record is still visible through the same API.
    const regular = await legacy.api.agents.ref("a-project").refresh();
    expect(regular?.agent.id).toBe("a-project");
  });

  test("R237: refreshLocalAgent reads the archived projectless record through the opted-in managed connection", async () => {
    const projectless = agentSnapshot("a-projectless", {
      workspaceId: "ws-pl",
      archivedAt: "2026-12-01T00:00:00.000Z",
      status: "closed",
    });
    const state: HostState = {
      agents: [{ agent: projectless, project: null }],
      activeWorkspaces: [],
      archivedWorkspaces: [],
    };
    const { gateway, getCompat } = makeProjectlessGateway(state);

    const refreshed = await gateway.refreshLocalAgent("a-projectless");

    expect(refreshed).toMatchObject({
      id: "a-projectless",
      workspaceId: "ws-pl",
      archivedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(getCompat().ref).toHaveBeenCalledWith("a-projectless");
    // Same world/model the blind service API cannot see remains null there.
    expect(await makeCompatApi(state, false).api.agents.ref("a-projectless").refresh()).toBeNull();
    await gateway.dispose();
  });
});

/**
 * Integration: the two read routes model the REAL per-connection host compat —
 * the plugin-context route (listAgents) never sees projectless entries, the
 * opted-in managed route (listLocalAgents) sees everything. Before the fix the
 * cleanup/repair read the blind route and delete a shared native session; after
 * the fix the projectless sharer protects it (and archived projectless sessions
 * become observable and cleanable).
 */
function makeAsymmetricGateway(fullRecords: PaseoAgentRecord[]) {
  const isProjectless = (r: PaseoAgentRecord) => r.workspaceId === "ws-pl";
  const contextList = vi.fn(async () => fullRecords.filter((r) => !isProjectless(r)));
  const leanList = vi.fn(async () => [...fullRecords]);
  // Faithful non-opted-in service API: exact-id refresh returns {agent:null}
  // for projectless records. After R237 the guard never calls this blind path
  // (it consumes gateway.refreshLocalAgent instead).
  const contextRef = vi.fn((agentId: string) => {
    const found = fullRecords.find((r) => r.id === agentId) ?? null;
    return {
      refresh: vi.fn(async () => {
        if (!found) return null;
        if (isProjectless(found)) return { agent: null, project: null };
        return { agent: found, project: { projectId: "proj-1" } };
      }),
      reload: vi.fn(async () => {
        throw new Error("reload() must never be called by a read-only refresh");
      }),
    };
  });
  const refreshLocalAgent = vi.fn(async (agentId: string) =>
    fullRecords.find((r) => r.id === agentId) ?? null,
  );
  const gateway = {
    listAgents: contextList,
    listLocalAgents: leanList,
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] as string[] })),
    refreshLocalAgent,
    deleteAgent: vi.fn(async () => {}),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  const paseo = { agents: { ref: contextRef } } as unknown as PaseoApi;
  return { gateway, paseo, contextList, leanList, contextRef, refreshLocalAgent };
}

describe("G1-05: projectless sessions under the three-layer protection and cleanup", () => {
  test("cleanup refuses an archived target shared by a PROJECTLESS active session (provider_shared)", async () => {
    const target = record("archived-target", {
      archivedAt: "2026-12-01T00:00:00.000Z",
      persistence: { provider: "antigravity", sessionId: "shared-native" },
    });
    const projectlessSharer = record("pl-sharer", {
      workspaceId: "ws-pl",
      persistence: { provider: "antigravity", sessionId: "shared-native" },
    });
    const { gateway, paseo, contextRef, refreshLocalAgent } = makeAsymmetricGateway([target, projectlessSharer]);
    const purge = vi.fn(async () => ({}));
    const adapter: EngineAdapter = {
      id: "antigravity",
      matches: (provider) => provider === "antigravity",
      hardDelete: true,
      inspect: async () => ({ verdict: "present", residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }] }),
      purge,
    };
    const engine = createSessionEngine({
      ledger: { load: async () => {}, committed: () => ({ version: 2, nextGeneration: 1, records: [] }) } as never,
      paseo,
      gateway,
      getAdapter: () => adapter,
    });
    const outcome = await cleanupArchivedSessions(["archived-target"], {
      gateway,
      engine,
    });

    expect(outcome.results[0]).toMatchObject({ status: "provider_shared", agentId: "archived-target" });
    expect(outcome.results[0]!.receipt).toMatchObject({ status: "skipped", reason: "provider_shared", providerDeleted: false, paseoDeleted: false });
    expect(purge).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    // R237: the guard refreshed through the opted-in gateway read face, not
    // the blind service-context API that would drop a projectless target.
    expect(refreshLocalAgent).toHaveBeenCalledWith("archived-target");
    expect(contextRef).not.toHaveBeenCalled();
  });

  test("an archived PROJECTLESS session is observable and cleanable", async () => {
    const projectlessArchived = record("pl-archived", {
      workspaceId: "ws-pl",
      archivedAt: "2026-12-01T00:00:00.000Z",
    });
    const { gateway, paseo, contextRef, refreshLocalAgent } = makeAsymmetricGateway([projectlessArchived]);

    const listed = await listArchivedSessions(paseo, gateway);
    expect(listed.map((item) => item.agentId)).toEqual(["pl-archived"]);

    let purged = false;
    const purge = vi.fn(async () => {
      purged = true;
      return {};
    });
    const adapter: EngineAdapter = {
      id: "antigravity",
      matches: (provider) => provider === "antigravity",
      hardDelete: true,
      inspect: async () =>
        purged
          ? { verdict: "clean" as const }
          : { verdict: "present" as const, residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }] },
      purge,
    };
    const engine = createSessionEngine({
      ledger: { load: async () => {}, committed: () => ({ version: 2, nextGeneration: 1, records: [] }) } as never,
      paseo,
      gateway,
      getAdapter: () => adapter,
    });
    const outcome = await cleanupArchivedSessions(["pl-archived"], { gateway, engine });
    expect(outcome.results[0]).toMatchObject({ status: "deleted", agentId: "pl-archived" });
    expect(outcome.results[0]!.receipt).toMatchObject({ status: "deleted", providerDeleted: true, paseoDeleted: true });
    expect(purge).toHaveBeenCalledTimes(1);
    expect(gateway.deleteAgent).toHaveBeenCalledWith("pl-archived");
    expect(refreshLocalAgent).toHaveBeenCalledWith("pl-archived");
    expect(contextRef).not.toHaveBeenCalled();
  });

  test("repair withholds a residual shared by a PROJECTLESS active agent (layer 2, queue intact)", async () => {
    const projectlessSharer = record("pl-sharer", {
      workspaceId: "ws-pl",
      persistence: { provider: "antigravity", sessionId: "shared-native" },
    });
    const { gateway, paseo } = makeAsymmetricGateway([projectlessSharer]);
    const dir = await mkdtemp(path.join(tmpdir(), "asc232-projectless-"));
    const ledger = createResidualLedger({ filePath: path.join(dir, "residual-ledger.v2.json"), logger: { warn: () => {} } });
    await ledger.load();
    const created = await ledger.transact({
      type: "enqueue",
      item: {
        agentId: "gone-agent",
        provider: "antigravity",
        nativeSessionId: "shared-native",
        cwd: "C:\\project",
        detectedAt: "2026-12-01T00:00:00.000Z",
        lastError: null,
      },
    });
    const ref = { recordId: created.recordId!, generation: created.generation! };
    const cleanupResidual = vi.fn(async () => ({
      targetId: "gone-agent",
      ref,
      status: "deleted" as const,
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      error: null,
    }));
    const appendAudit = vi.fn(async (_entry: DeletionAuditEntry) => {});
    try {
      // A dry-run preview of the audit (same layer-2 snapshot) must withhold it.
      const auditOnly = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: true },
        {
          paseo,
          gateway,
          ledger,
          engine: { cleanupResidual, cleanupEphemeral: vi.fn() } as never,
          adapters: [],
          appendAudit,
          collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
        },
      );
      expect(auditOnly.results).toEqual([]);
      expect(auditOnly.residualGenerations).toBeUndefined();
      const report = await runConsistencyRepair(
        {
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          confirmTargetIds: ["gone-agent"],
          confirmResidualRefs: [ref],
        },
        {
          paseo,
          gateway,
          ledger,
          engine: { cleanupResidual, cleanupEphemeral: vi.fn() } as never,
          adapters: [],
          appendAudit,
          collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
        },
      );
      // The opted-in snapshot sees the projectless sharer, so layer 2 withholds
      // the residual before it ever reaches the engine; the ledger stays intact.
      // R86 suggestion-1: the withheld confirmed target is reported explicitly
      // as an audited skipped row, never silently dropped.
      expect(report.results).toHaveLength(1);
      expect(report.results[0]).toMatchObject({
        category: "uncleanedNativeResiduals",
        targetId: "gone-agent",
        status: "skipped",
        ref,
        state: "pending",
        reason: "provider_shared",
      });
      expect(cleanupResidual).not.toHaveBeenCalled();
      expect(appendAudit).toHaveBeenCalledWith(expect.objectContaining({
        category: "uncleanedNativeResiduals",
        targetId: "gone-agent",
        provider: "antigravity",
        nativeSessionId: "shared-native",
        status: "skipped",
        recordId: ref.recordId,
        generation: ref.generation,
        verdict: "skipped",
      }));
      expect(ledger.committed().records).toMatchObject([{ recordId: ref.recordId, state: "pending" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repair refuses an ephemeral hard delete shared by a PROJECTLESS active agent (layer 3)", async () => {
    const projectlessSharer = record("pl-sharer", {
      provider: "dsh",
      workspaceId: "ws-pl",
      persistence: { provider: "dsh", sessionId: "header-shell" },
    });
    const { gateway, paseo } = makeAsymmetricGateway([projectlessSharer]);
    const executor: EphemeralExecutor = {
      inspect: async () => ({ verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<slug>/<id>" }] }),
      purge: vi.fn(async () => ({})),
    };
    const executionAdapter: EngineAdapter = {
      id: "dsh",
      matches: (provider) => provider === "dsh",
      hardDelete: true,
      inspect: async () => ({ verdict: "clean" }),
      purge: async () => ({}),
    };
    const scanAdapter = {
      id: "dsh",
      capabilities: { hardDelete: true, detectEphemeral: true },
      scanEphemeralOrphans: async () => ({
        items: [
          { provider: "dsh", nativeSessionId: "header-shell", reason: "header_only_session", detail: null },
        ],
        warnings: [],
      }),
    };
    const appendAudit = vi.fn(async (_entry: DeletionAuditEntry) => {});
    const dir = await mkdtemp(path.join(tmpdir(), "asc232-projectless-eph-"));
    const ledger = createResidualLedger({ filePath: path.join(dir, "residual-ledger.v2.json"), logger: { warn: () => {} } });
    await ledger.load();
    try {
      const engine = createSessionEngine({
        ledger,
        gateway,
        getAdapter: () => executionAdapter,
        ephemeral: executor,
        persistentAudit: false,
      });
      const report = await runConsistencyRepair(
        { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: ["header-shell"] },
        {
          paseo,
          gateway,
          ledger,
          engine,
          adapters: [scanAdapter as never],
          appendAudit,
          collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
        },
      );

      expect(report.results[0]).toMatchObject({
        targetId: "header-shell",
        status: "skipped",
        receipt: { status: "skipped", reason: "provider_shared", providerDeleted: false, nativeClean: false },
      });
      expect(report.results[0]!.error).toContain("shared");
      expect(executor.purge).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
