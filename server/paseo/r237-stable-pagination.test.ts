/**
 * R237 D-B2 (red-first adversarial regression):
 * real Paseo 0.23.1 `AgentDirectory` keyset-paginates `fetch_agents_request`.
 * With no explicit `sort` it uses `updated_at DESC, id ASC`; `updated_at`
 * moves whenever an agent is active, so a page-2 sharer that updates after
 * page 1 was read (or a newly created sharer) jumps ahead of the cursor and is
 * silently dropped by the remaining-page seek. The cleanup guard then builds
 * `allRecords` without that live sharer and authorizes an irreversible native
 * purge while observation events have not arrived yet.
 *
 * Fix under test: every full-agent enumeration pins the immutable
 * `created_at ASC, id ASC` order, and any incomplete pagination (missing
 * cursor, repeated cursor, page cap, transport failure) fails closed instead
 * of being treated as a complete list.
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

interface SortSpec {
  key: string;
  direction: "asc" | "desc";
}

interface WorldAgent {
  agent: PaseoAgent;
  project: { projectId: string } | null;
  createdAtMs: number;
  updatedAtMs: number;
  lastActivityAtMs?: number;
}

const VALID_SORT_KEYS = new Set(["status_priority", "created_at", "updated_at", "title", "archived_at"]);
const HOST_DEFAULT_SORT: SortSpec[] = [{ key: "updated_at", direction: "desc" }];
const CREATED_AT_ASC: SortSpec[] = [{ key: "created_at", direction: "asc" }];
const BASE_CREATED = Date.parse("2026-12-01T00:00:00.000Z");
const BASE_UPDATED = Date.parse("2026-12-01T12:00:00.000Z");
const TARGET_ID = "archived-target";
const PAGE2_SHARER_ID = "page2-sharer";
const TOTAL_INITIAL = 205;

const iso = (ms: number) => new Date(ms).toISOString();
const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function buildAgent(
  id: string,
  options: {
    createdAtMs: number;
    updatedAtMs: number;
    archivedAt?: string | null;
    workspaceId?: string;
    sessionId?: string;
    status?: string;
  },
): PaseoAgent {
  return {
    id,
    provider: "antigravity",
    cwd: "C:\\project",
    workspaceId: options.workspaceId ?? "ws-project",
    title: `Title ${id}`,
    archivedAt: options.archivedAt ?? null,
    persistence: { provider: "antigravity", sessionId: options.sessionId ?? `native-${id}` },
    runtimeInfo: null,
    labels: {},
    background: false,
    status: options.status ?? "idle",
    createdAt: iso(options.createdAtMs),
    updatedAt: iso(options.updatedAtMs),
    ...(options.status ? { lastActivityAt: iso(options.updatedAtMs) } : {}),
  } as unknown as PaseoAgent;
}

function worldEntry(
  id: string,
  options: {
    createdAtMs: number;
    updatedAtMs: number;
    archivedAt?: string | null;
    workspaceId?: string;
    projectId?: string | null;
    sessionId?: string;
    status?: string;
  },
): WorldAgent {
  const projectId = options.projectId === undefined ? "proj-1" : options.projectId;
  return {
    agent: buildAgent(id, options),
    project: projectId === null ? null : { projectId },
    createdAtMs: options.createdAtMs,
    updatedAtMs: options.updatedAtMs,
    lastActivityAtMs: options.status ? options.updatedAtMs : undefined,
  };
}

/**
 * Mirror of the 0.23.1 host `AgentDirectory` ordering:
 *  - default sort `updated_at DESC`;
 *  - explicit `created_at ASC`;
 *  - unique tie-breaker `id ASC` (UTF-8 binary; ids here are ASCII);
 *  - cursor carries the last row's sort values + id, seek is strict `>`.
 */
function sortValue(entry: WorldAgent, key: string): number {
  switch (key) {
    case "created_at":
      return entry.createdAtMs;
    case "updated_at":
      return Math.max(entry.updatedAtMs, entry.lastActivityAtMs ?? Number.NEGATIVE_INFINITY);
    case "archived_at":
      return entry.agent.archivedAt ? Date.parse(entry.agent.archivedAt) : 0;
    case "status_priority":
    case "title":
      return 0;
    default:
      throw new Error(`Invalid fetch_agents sort key: ${key}`);
  }
}

function normalizeSort(sort: readonly SortSpec[] | undefined): SortSpec[] {
  if (!sort || sort.length === 0) return HOST_DEFAULT_SORT.map((spec) => ({ ...spec }));
  const deduped: SortSpec[] = [];
  const seen = new Set<string>();
  for (const entry of sort) {
    if (!entry || typeof entry.key !== "string" || !VALID_SORT_KEYS.has(entry.key)) {
      throw new Error("Invalid fetch_agents sort key");
    }
    if (entry.direction !== "asc" && entry.direction !== "desc") {
      throw new Error("Invalid fetch_agents sort direction");
    }
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    deduped.push({ key: entry.key, direction: entry.direction });
  }
  return deduped.length > 0 ? deduped : HOST_DEFAULT_SORT.map((spec) => ({ ...spec }));
}

function compareTuple(
  leftId: string,
  leftValue: (key: string) => number,
  rightId: string,
  rightValue: (key: string) => number,
  specs: readonly SortSpec[],
): number {
  for (const spec of specs) {
    const left = leftValue(spec.key);
    const right = rightValue(spec.key);
    if (left !== right) {
      const ascending = left < right ? -1 : 1;
      return spec.direction === "asc" ? ascending : -ascending;
    }
  }
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

function compareEntries(left: WorldAgent, right: WorldAgent, specs: readonly SortSpec[]): number {
  return compareTuple(
    left.agent.id,
    (key) => sortValue(left, key),
    right.agent.id,
    (key) => sortValue(right, key),
    specs,
  );
}

function encodeCursor(entry: WorldAgent, specs: readonly SortSpec[]): string {
  const values: Record<string, number> = {};
  for (const spec of specs) values[spec.key] = sortValue(entry, spec.key);
  return Buffer.from(
    JSON.stringify({
      kind: "r237-directory-cursor",
      sort: specs.map((spec) => [spec.key, spec.direction]),
      values,
      id: entry.agent.id,
    }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(token: string, specs: readonly SortSpec[]): { id: string; values: Record<string, number> } {
  let parsed: {
    kind?: string;
    sort?: unknown;
    values?: Record<string, number>;
    id?: string;
  };
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid fetch_agents cursor");
  }
  const expectedSort = JSON.stringify(specs.map((spec) => [spec.key, spec.direction]));
  if (
    parsed.kind !== "r237-directory-cursor" ||
    JSON.stringify(parsed.sort) !== expectedSort ||
    typeof parsed.id !== "string" ||
    typeof parsed.values !== "object" ||
    parsed.values === null
  ) {
    throw new Error("Invalid fetch_agents cursor");
  }
  return { id: parsed.id, values: parsed.values };
}

interface ListOptions {
  filter?: Record<string, unknown>;
  sort?: SortSpec[];
  page?: { limit?: number; cursor?: string };
}

function seedWorld(withPage2Sharer: boolean): Map<string, WorldAgent> {
  const world = new Map<string, WorldAgent>();
  for (let index = 0; index < TOTAL_INITIAL; index += 1) {
    const isTarget = index === 40;
    const isSharer = withPage2Sharer && index === 203;
    const id = isTarget ? TARGET_ID : isSharer ? PAGE2_SHARER_ID : `agent-${String(index).padStart(3, "0")}`;
    const sharedNative = isTarget || isSharer;
    world.set(
      id,
      worldEntry(id, {
        createdAtMs: BASE_CREATED + index * 1_000,
        updatedAtMs: BASE_UPDATED - index * 1_000,
        archivedAt: isTarget ? "2026-12-02T00:00:00.000Z" : null,
        workspaceId: "ws-project",
        projectId: "proj-1",
        sessionId: sharedNative ? "shared-native" : `native-${id}`,
        status: isTarget ? "closed" : isSharer ? "running" : "idle",
      }),
    );
  }
  return world;
}

function makeKeysetDirectory(
  world: Map<string, WorldAgent>,
  hooks: { afterPageReturned?: (callNumber: number, options: ListOptions | undefined) => void } = {},
) {
  let listCalls = 0;
  const reload = vi.fn(async () => {
    throw new Error("reload() must never be called by a read-only refresh");
  });
  const refresh = vi.fn(async (agentId: string) => {
    const entry = world.get(agentId);
    if (!entry) return null;
    return { agent: entry.agent, project: entry.project };
  });
  const ref = vi.fn((agentId: string) => ({
    refresh: vi.fn(async () => refresh(agentId)),
    reload,
  }));
  const list = vi.fn(async (options?: ListOptions) => {
    const specs = normalizeSort(options?.sort);
    const limit = options?.page?.limit ?? 200;
    let candidates = [...world.values()];
    if (options?.filter?.includeArchived !== true) {
      candidates = candidates.filter((entry) => entry.agent.archivedAt === null);
    }
    if (options?.page?.cursor) {
      const cursor = decodeCursor(options.page.cursor, specs);
      candidates = candidates.filter(
        (entry) =>
          compareTuple(
            entry.agent.id,
            (key) => sortValue(entry, key),
            cursor.id,
            (key) => cursor.values[key] ?? Number.NaN,
            specs,
          ) > 0,
      );
    }
    candidates.sort((left, right) => compareEntries(left, right, specs));
    const page = candidates.slice(0, limit);
    const hasMore = candidates.length > limit;
    const last = page.at(-1);
    const nextCursor = hasMore && last ? encodeCursor(last, specs) : null;
    listCalls += 1;
    const response = {
      requestId: `req-${listCalls}`,
      subscriptionId: null,
      entries: page.map((entry) => ({ agent: entry.agent, project: entry.project })),
      pageInfo: {
        prevCursor: options?.page?.cursor ?? null,
        hasMore,
        nextCursor,
      },
    };
    hooks.afterPageReturned?.(listCalls, options);
    return response;
  });
  return { list, ref, refresh, reload };
}

function makeFakeDaemon() {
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

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-r237-pagination-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function makeServicePaseo(world: Map<string, WorldAgent>) {
  const reload = vi.fn(async () => {
    throw new Error("reload() must never be called");
  });
  const ref = vi.fn((agentId: string) => ({
    refresh: vi.fn(async () => {
      const entry = world.get(agentId);
      if (!entry) return null;
      // Non-opted-in client: projectless records are filtered. The D-B2 world
      // is entirely non-projectless so this legacy path can still refresh the
      // target and isolate the pagination race.
      if (entry.project === null) return null;
      return { agent: entry.agent, project: entry.project };
    }),
    reload,
  }));
  return { api: { agents: { ref } } as unknown as PaseoApi, ref, reload };
}

async function runCleanupWithManagedApi(
  world: Map<string, WorldAgent>,
  list: ReturnType<typeof vi.fn>,
  ref: ReturnType<typeof vi.fn>,
) {
  const managedApi = {
    agents: { list, ref },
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
  } as unknown as PaseoApi;
  const daemon = makeFakeDaemon();
  let capturedConfig: GatewayClientConfig | null = null;
  const gateway = createPaseoGateway({
    paseoHome: home,
    createDaemonClient: (_address, config) => {
      capturedConfig = config;
      return daemon as unknown as GatewayDaemonClient;
    },
    createApi: () => managedApi,
  });
  const service = makeServicePaseo(world);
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
  const engine = createSessionEngine({
    ledger: { load: async () => {}, committed: () => ({ version: 2, nextGeneration: 1, records: [] }) } as never,
    paseo: service.api,
    gateway,
    getAdapter: () => adapter,
  });
  const outcome = await cleanupArchivedSessions([TARGET_ID], { gateway, engine });
  await gateway.dispose();
  return { outcome, daemon, service, purge, managedApi, getConfig: () => capturedConfig };
}

function makeGatewayWithManagedList(listImpl: (options?: ListOptions) => Promise<unknown>) {
  const daemon = makeFakeDaemon();
  const list = vi.fn(listImpl);
  const api = {
    agents: { list },
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoApi;
  const gateway = createPaseoGateway({
    paseoHome: home,
    createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    createApi: () => api,
  });
  return { gateway, daemon, api, list };
}

function singlePage(
  agents: PaseoAgent[],
  pageInfo: { hasMore: boolean; nextCursor: string | null },
) {
  return {
    requestId: "req-unit",
    subscriptionId: null,
    entries: agents.map((agent) => ({ agent, project: { projectId: "proj-1" } })),
    pageInfo: { prevCursor: null, ...pageInfo },
  };
}

describe("R237 D-B2: immutable created_at ASC full pagination under worst-case timing", () => {
  test("R237 D-B2: a page-2 active sharer updated above the cursor mid-pagination is still captured and blocks the native purge", async () => {
    const world = seedWorld(true);
    const directory = makeKeysetDirectory(world, {
      afterPageReturned: (callNumber, options) => {
        // cleanupArchivedSessions' initial target scan reads 2 pages (calls
        // 1-2); the archived guard's own full-list read starts at call 3.
        if (callNumber !== 3 || options?.page?.cursor) return;
        // Worst-case timing: the guard's page 1 already returned; the active
        // page-2 sharer becomes active and its updated_at moves ahead of the
        // cursor. No observation event has been delivered to the observer yet.
        const sharer = world.get(PAGE2_SHARER_ID)!;
        sharer.updatedAtMs = BASE_UPDATED + 1_000_000;
        sharer.lastActivityAtMs = sharer.updatedAtMs;
        sharer.agent = {
          ...sharer.agent,
          status: "running",
          updatedAt: iso(sharer.updatedAtMs),
          lastActivityAt: iso(sharer.lastActivityAtMs),
        } as unknown as PaseoAgent;
      },
    });
    const { outcome, daemon, service, purge, getConfig } = await runCleanupWithManagedApi(
      world,
      directory.list,
      directory.ref,
    );

    expect(outcome.results[0]).toMatchObject({
      agentId: TARGET_ID,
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
    // Irreversible native purge and Paseo delete never ran.
    expect(purge).not.toHaveBeenCalled();
    expect(daemon.deleteAgent).not.toHaveBeenCalled();
    // Every page of the managed full-list enumeration pinned the immutable order.
    expect(directory.reload).not.toHaveBeenCalled();
    expect(getConfig()?.capabilities).toMatchObject({ projectless_workspaces: true });
    const listCalls = directory.list.mock.calls as unknown as Array<[ListOptions | undefined]>;
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
    for (const [options] of listCalls) {
      expect(options?.sort).toEqual(CREATED_AT_ASC);
    }
    // The stale blind service path was never consulted for the guard refresh.
    expect(service.ref).not.toHaveBeenCalled();
  });

  test("R237 D-B2: a sharer created after page 1 was returned is captured by the remaining pages and blocks the purge", async () => {
    const world = seedWorld(false);
    const directory = makeKeysetDirectory(world, {
      afterPageReturned: (callNumber, options) => {
        // The guard's own full-list read starts at call 3 (see above).
        if (callNumber !== 3 || options?.page?.cursor) return;
        // Worst-case timing: a new active session appears after the guard's
        // page 1 was read; its updated_at is newest and its created_at is after the cursor.
        const createdAtMs = BASE_CREATED + TOTAL_INITIAL * 1_000;
        const updatedAtMs = BASE_UPDATED + 2_000_000;
        world.set(
          "midpage-new-sharer",
          worldEntry("midpage-new-sharer", {
            createdAtMs,
            updatedAtMs,
            workspaceId: "ws-project",
            projectId: "proj-1",
            sessionId: "shared-native",
            status: "running",
          }),
        );
      },
    });
    const { outcome, daemon, service, purge } = await runCleanupWithManagedApi(
      world,
      directory.list,
      directory.ref,
    );

    expect(outcome.results[0]).toMatchObject({
      agentId: TARGET_ID,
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
    expect(purge).not.toHaveBeenCalled();
    expect(daemon.deleteAgent).not.toHaveBeenCalled();
    expect(directory.reload).not.toHaveBeenCalled();
    expect(service.ref).not.toHaveBeenCalled();
    const listCalls = directory.list.mock.calls as unknown as Array<[ListOptions | undefined]>;
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
    for (const [options] of listCalls) {
      expect(options?.sort).toEqual(CREATED_AT_ASC);
    }
  });

  test("R237 D-B2: incomplete pagination (hasMore without nextCursor) fails closed before any irreversible cleanup call", async () => {
    const world = seedWorld(true);
    const target = world.get(TARGET_ID)!;
    const directory = makeKeysetDirectory(world);
    let listCalls = 0;
    // The initial target scan (calls 1-2) is complete; the guard's own
    // full-list read then receives a page claiming more pages without a
    // cursor. That list is provably incomplete and must never be used as
    // `allRecords` for an irreversible purge decision.
    const list = vi.fn(async (options?: ListOptions) => {
      listCalls += 1;
      if (listCalls <= 2) return directory.list(options);
      return singlePage([target.agent], { hasMore: true, nextCursor: null });
    });
    const { outcome, daemon, purge } = await runCleanupWithManagedApi(world, list, directory.ref);

    expect(outcome.results[0]!.status).not.toBe("deleted");
    expect(outcome.results[0]).toMatchObject({
      agentId: TARGET_ID,
      providerDeleted: false,
      paseoDeleted: false,
    });
    expect(outcome.results[0]!.receipt).toMatchObject({
      status: "failed",
      reason: "fail_closed",
      providerDeleted: false,
      paseoDeleted: false,
    });
    expect(purge).not.toHaveBeenCalled();
    expect(daemon.deleteAgent).not.toHaveBeenCalled();
    expect(listCalls).toBe(3);
  });
});

describe("R237 D-B2: pagination integrity guards fail closed on every incomplete shape", () => {
  test("R237 D-B2: listLocalAgents rejects hasMore without nextCursor instead of returning a partial list", async () => {
    const { gateway, list } = makeGatewayWithManagedList(async () =>
      singlePage([buildAgent("a1", { createdAtMs: BASE_CREATED, updatedAtMs: BASE_UPDATED })], {
        hasMore: true,
        nextCursor: null,
      }),
    );
    await expect(gateway.listLocalAgents()).rejects.toThrow(/incomplete|nextCursor/i);
    expect(list).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("R237 D-B2: listLocalAgents detects a repeating multi-cursor cycle via seenCursors", async () => {
    const cursors = ["c1", "c2", "c1"];
    let index = 0;
    const { gateway, list } = makeGatewayWithManagedList(async () => {
      const nextCursor = cursors[Math.min(index, cursors.length - 1)]!;
      index += 1;
      return singlePage([buildAgent("a1", { createdAtMs: BASE_CREATED, updatedAtMs: BASE_UPDATED })], {
        hasMore: true,
        nextCursor,
      });
    });
    await expect(gateway.listLocalAgents()).rejects.toThrow(/stalled|repeated/i);
    expect(list).toHaveBeenCalledTimes(3);
    await gateway.dispose();
  });

  test("R237 D-B2: listLocalAgents rejects when pagination exceeds the MAX_PAGES cap", async () => {
    let counter = 0;
    const { gateway, list } = makeGatewayWithManagedList(async () => {
      counter += 1;
      return singlePage([buildAgent("a1", { createdAtMs: BASE_CREATED, updatedAtMs: BASE_UPDATED })], {
        hasMore: true,
        nextCursor: `c${counter}`,
      });
    });
    await expect(gateway.listLocalAgents()).rejects.toThrow(/exceeded 1000 pages/);
    expect(list).toHaveBeenCalledTimes(1000);
    await gateway.dispose();
  });

  test("R237 D-B2: observation never emits a partial snapshot when hasMore lacks nextCursor; it reports onError instead", async () => {
    const daemon = makeFakeDaemon();
    const subscription = {
      subscriptionId: "sub-r237",
      subscribe: vi.fn(() => () => {}),
      release: vi.fn(async () => {}),
    };
    const eventsSubscription = {
      subscribe: vi.fn(() => () => {}),
      release: vi.fn(async () => {}),
    };
    const list = vi.fn(async (options?: { subscribe?: object }) => ({
      ...singlePage([buildAgent("a1", { createdAtMs: BASE_CREATED, updatedAtMs: BASE_UPDATED })], {
        hasMore: true,
        nextCursor: null,
      }),
      ...(options?.subscribe ? { subscription, subscriptionId: "sub-r237" } : {}),
    }));
    const api = {
      agents: { list },
      observeEvents: vi.fn(() => eventsSubscription),
      dispose: vi.fn(async () => {
        await subscription.release();
        await eventsSubscription.release();
      }),
    } as unknown as PaseoApi;
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => api,
      logger: { warn: () => {}, info: () => {} },
      observationRetry: { baseDelayMs: 30, maxDelayMs: 60 },
    });
    const callbacks = {
      onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    await flush();
    expect(callbacks.onSnapshot).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalled();
    await gateway.dispose();
  });

  test("R237 D-B2: observation never emits a partial snapshot on a stalled repeated cursor; it reports onError instead", async () => {
    const daemon = makeFakeDaemon();
    const subscription = {
      subscriptionId: "sub-r237",
      subscribe: vi.fn(() => () => {}),
      release: vi.fn(async () => {}),
    };
    const eventsSubscription = {
      subscribe: vi.fn(() => () => {}),
      release: vi.fn(async () => {}),
    };
    const stalledPage = () => ({
      ...singlePage([buildAgent("a1", { createdAtMs: BASE_CREATED, updatedAtMs: BASE_UPDATED })], {
        hasMore: true,
        nextCursor: "same-cursor",
      }),
    });
    const list = vi.fn(async (options?: { subscribe?: object }) => ({
      ...stalledPage(),
      ...(options?.subscribe ? { subscription, subscriptionId: "sub-r237" } : {}),
    }));
    const api = {
      agents: { list },
      observeEvents: vi.fn(() => eventsSubscription),
      dispose: vi.fn(async () => {
        await subscription.release();
        await eventsSubscription.release();
      }),
    } as unknown as PaseoApi;
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => api,
      logger: { warn: () => {}, info: () => {} },
      observationRetry: { baseDelayMs: 30, maxDelayMs: 60 },
    });
    const callbacks = {
      onSnapshot: vi.fn((_records: PaseoAgentRecord[]) => {}),
      onUpdate: vi.fn(),
      onDeleted: vi.fn(),
      onError: vi.fn(),
    };
    gateway.startObservation(callbacks);
    await flush();
    expect(callbacks.onSnapshot).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalled();
    await gateway.dispose();
  });
});
