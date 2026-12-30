/**
 * R237 D-B1 / S-B1 (red-first regression):
 * the integrity-critical per-target refresh must ride the SAME opted-in managed
 * connection as `listLocalAgents`. A non-opted-in `server.paseo` /
 * `context.paseo` client has no `projectless_workspaces` capability, so the
 * real Paseo 0.23.1 host exact-id `fetch_agent` path returns `{agent:null}`
 * for a projectless record (`session.js: handleFetchAgent`). Before R237 the
 * live archived guard delegated `refresh()` to that blind API and therefore
 * skipped every archived projectless target as `not_found`.
 *
 * These tests use a faithful capability-aware host double AND the real
 * `createPaseoGateway` / `createSessionEngine` / `cleanupArchivedSessions`
 * production chain.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoAgent, PaseoApi } from "@getpaseo/client";

import { cleanupArchivedSessions } from "../service";
import type { ProviderLifecycleAdapter as EngineAdapter } from "../cleanup/types";
import { createSessionEngine } from "../cleanup/runtime";
import {
  createPaseoGateway,
  type GatewayClientConfig,
  type GatewayDaemonClient,
  type PaseoAgentRecord,
} from "./gateway";

interface HostEntry {
  agent: PaseoAgent;
  project: { projectId: string } | null;
}

function agentSnapshot(id: string, overrides: Record<string, unknown> = {}): PaseoAgent {
  return {
    id,
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: "ws-pl",
    title: `Title ${id}`,
    archivedAt: null,
    persistence: { provider: "antigravity", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: {},
    background: false,
    status: "idle",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as unknown as PaseoAgent;
}

/**
 * Faithful per-connection host double for the 0.23.1 exact-id capability gate:
 * `handleFetchAgent` returns `{agent:null,error:null}` (the SDK maps that to
 * `null`) when the record's workspace has `projectId === null` and the client
 * did not advertise `projectless_workspaces`. Opted-in clients receive the
 * full record. `reload()` is a distinct host RPC that unarchives; it must
 * never be reached by the read-only refresh path.
 */
function faithfulHostApi(entries: HostEntry[], optedIn: boolean) {
  const reload = vi.fn(async () => {
    throw new Error("reload() must never be called by a read-only refresh");
  });
  const refresh = vi.fn(async (agentId: string) => {
    const entry = entries.find((candidate) => candidate.agent.id === agentId);
    if (!entry) return null;
    // Host 0.23.1 `handleFetchAgent` gate (session.js:7461-7466).
    if (entry.project === null && !optedIn) return null;
    return { agent: entry.agent, project: entry.project };
  });
  const ref = vi.fn((agentId: string) => ({
    refresh: vi.fn(async () => refresh(agentId)),
    reload,
  }));
  const list = vi.fn(async () => {
    const visible = optedIn ? entries : entries.filter((entry) => entry.project !== null);
    return {
      requestId: "req-r237",
      subscriptionId: null,
      entries: visible.map((entry) => ({ agent: entry.agent, project: entry.project })),
      pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    };
  });
  const api = {
    agents: { ref, list },
    workspaces: {
      list: vi.fn(async () => ({
        requestId: "req-ws",
        subscriptionId: null,
        entries: [],
        pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
      })),
    },
    observeEvents: vi.fn(() => ({ subscribe: vi.fn(), release: vi.fn(async () => {}) })),
    dispose: vi.fn(async () => {}),
  };
  return { api: api as unknown as PaseoApi, ref, refresh, reload, list };
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-r237-refresh-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function makeGatewayWithManagedApi(managedApi: PaseoApi) {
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
  let capturedConfig: GatewayClientConfig | null = null;
  const gateway = createPaseoGateway({
    paseoHome: home,
    createDaemonClient: (_address, config) => {
      capturedConfig = config;
      return daemon as unknown as GatewayDaemonClient;
    },
    createApi: () => managedApi,
  });
  return { gateway, daemon, getConfig: () => capturedConfig };
}

function makeAdapter() {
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
        : {
            verdict: "present" as const,
            residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }],
          },
    purge,
  };
  return { adapter, purge };
}

async function runCleanup(entries: HostEntry[], agentId: string) {
  const managed = faithfulHostApi(entries, true);
  const service = faithfulHostApi(entries, false);
  const { gateway, daemon, getConfig } = makeGatewayWithManagedApi(managed.api);
  const { adapter, purge } = makeAdapter();
  const engine = createSessionEngine({
    ledger: { load: async () => {}, committed: () => ({ version: 2, nextGeneration: 1, records: [] }) } as never,
    // Production passes the long-lived service API for provider launch/config;
    // after R237 it is never consulted for integrity reads.
    paseo: service.api,
    gateway,
    getAdapter: () => adapter,
  });
  const outcome = await cleanupArchivedSessions([agentId], { gateway, engine });
  await gateway.dispose();
  return { outcome, managed, service, daemon, purge, getConfig };
}

describe("R237 D-B1/S-B1: projectless archive guard refresh rides the opted-in managed read face", () => {
  test("R237 D-B1: an archived projectless session is refreshed through the opted-in managed API and cleaned", async () => {
    const entries: HostEntry[] = [
      {
        agent: agentSnapshot("pl-archived", { archivedAt: "2026-12-01T00:00:00.000Z", status: "closed" }),
        project: null,
      },
    ];
    const { outcome, managed, service, daemon, purge, getConfig } = await runCleanup(entries, "pl-archived");

    expect(outcome.results[0]).toMatchObject({
      agentId: "pl-archived",
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
    });
    expect(outcome.results[0]!.receipt).toMatchObject({
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
    });
    // The guard's per-target refresh used the SAME opted-in managed client as
    // listLocalAgents/delete (capability opt-in verified on the factory config).
    expect(getConfig()?.capabilities).toMatchObject({ projectless_workspaces: true });
    expect(managed.refresh).toHaveBeenCalledWith("pl-archived");
    expect(managed.reload).not.toHaveBeenCalled();
    expect(managed.api.dispose).toHaveBeenCalled();
    // The blind server.paseo exact-id refresh path was never consulted.
    expect(service.refresh).not.toHaveBeenCalled();
    expect(service.ref).not.toHaveBeenCalled();
    expect(purge).toHaveBeenCalledTimes(1);
    expect(daemon.deleteAgent).toHaveBeenCalledWith("pl-archived");
  });

  test("R237 D-B1: an archived projectless target shared by a live projectless session is refused provider_shared", async () => {
    const entries: HostEntry[] = [
      {
        agent: agentSnapshot("pl-archived", {
          archivedAt: "2026-12-01T00:00:00.000Z",
          status: "closed",
          persistence: { provider: "antigravity", sessionId: "shared-native" },
        }),
        project: null,
      },
      {
        agent: agentSnapshot("pl-active-sharer", {
          workspaceId: "ws-pl",
          status: "running",
          persistence: { provider: "antigravity", sessionId: "shared-native" },
        }),
        project: null,
      },
    ];
    const { outcome, managed, service, daemon, purge } = await runCleanup(entries, "pl-archived");

    expect(outcome.results[0]).toMatchObject({
      agentId: "pl-archived",
      status: "provider_shared",
      providerDeleted: false,
      paseoDeleted: false,
    });
    expect(outcome.results[0]!.receipt).toMatchObject({
      status: "skipped",
      reason: "provider_shared",
      providerDeleted: false,
      paseoDeleted: false,
    });
    expect(managed.refresh).toHaveBeenCalledWith("pl-archived");
    expect(managed.reload).not.toHaveBeenCalled();
    expect(service.refresh).not.toHaveBeenCalled();
    expect(service.ref).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(daemon.deleteAgent).not.toHaveBeenCalled();
  });
});

describe("R237 S-B1: refreshLocalAgent owns the single opted-in local refresh face", () => {
  test("R237 S-B1: refreshLocalAgent calls agents.ref(id).refresh() on the opted-in managed API, never reload(), and disposes the scope", async () => {
    const archived = agentSnapshot("a1", { archivedAt: "2026-11-01T00:00:00.000Z", status: "closed" });
    const refresh = vi.fn(async () => ({ agent: archived, project: null }));
    const reload = vi.fn(async () => {
      throw new Error("reload() must never be called");
    });
    const dispose = vi.fn(async () => {});
    const api = {
      agents: { ref: vi.fn(() => ({ refresh, reload })) },
      dispose,
    } as unknown as PaseoApi;
    const { gateway, daemon, getConfig } = makeGatewayWithManagedApi(api);

    const record = await gateway.refreshLocalAgent("a1");

    expect(record).toMatchObject({
      id: "a1",
      archivedAt: "2026-11-01T00:00:00.000Z",
      status: "closed",
    });
    expect(getConfig()?.capabilities).toMatchObject({ projectless_workspaces: true });
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    expect((api.agents.ref as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith("a1");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(record?.archivedAt).toBe("2026-11-01T00:00:00.000Z");
    await gateway.dispose();
  });

  test("R237 S-B1: refreshLocalAgent maps a hidden/missing record to null, propagates failures, and always disposes", async () => {
    const refreshNull = vi.fn(async () => null);
    const disposeNull = vi.fn(async () => {});
    const nullApi = {
      agents: { ref: vi.fn(() => ({ refresh: refreshNull })) },
      dispose: disposeNull,
    } as unknown as PaseoApi;
    const first = makeGatewayWithManagedApi(nullApi);
    expect(await first.gateway.refreshLocalAgent("missing")).toBeNull();
    expect(disposeNull).toHaveBeenCalledTimes(1);
    await first.gateway.dispose();

    const refreshReject = vi.fn(async () => {
      throw new Error("refresh exploded");
    });
    const disposeReject = vi.fn(async () => {});
    const rejectApi = {
      agents: { ref: vi.fn(() => ({ refresh: refreshReject })) },
      dispose: disposeReject,
    } as unknown as PaseoApi;
    const second = makeGatewayWithManagedApi(rejectApi);
    await expect(second.gateway.refreshLocalAgent("a1")).rejects.toThrow("refresh exploded");
    expect(disposeReject).toHaveBeenCalledTimes(1);
    await second.gateway.dispose();
  });

  test("R237 S-B1: refreshLocalAgent refuses an unsafe id before connecting or creating any API scope", async () => {
    const ref = vi.fn();
    const dispose = vi.fn(async () => {});
    const api = { agents: { ref }, dispose } as unknown as PaseoApi;
    const { gateway, daemon } = makeGatewayWithManagedApi(api);

    await expect(gateway.refreshLocalAgent("../evil")).rejects.toThrow(/Refusing unsafe Paseo agent ID/);
    expect(daemon.connect).not.toHaveBeenCalled();
    expect(ref).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    await gateway.dispose();
  });
});

// Compile-time guard: PaseoAgentRecord is the normalized read-face type.
const _typecheck: PaseoAgentRecord | null = null;
void _typecheck;
