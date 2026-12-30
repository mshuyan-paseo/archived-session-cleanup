/**
 * R237 R2 F01 (red-first regression): real Paseo 0.23.1 `workspaces.list`
 * has NO immutable sort key. `workspace-directory.js:11-16` only accepts
 * `status_priority`, `activity_at`, `name`, `project_id`; the default is
 * `activity_at DESC` and the keyset cursor seeks after the last row's mutable
 * activity value. With 205 active workspaces, activity on a page-2 workspace
 * (`ws-203`) that jumps above the page-1 cursor makes the remaining-page seek
 * drop it. Marking such an active workspace `missing` would offer it for
 * orphan-workspace repair/archival.
 *
 * Final fix under test: keep the batched list scan, but for every requested
 * id it did not return, perform the read-only exact single-workspace lookup
 * (`fetch_workspace_request`, `daemon.fetchWorkspace(id)`) on the SAME
 * opted-in managed connection BEFORE probing archives or declaring `missing`.
 * Exact hit (matching id, non-archived) => active. Exact error / unexpected
 * descriptor => fail-closed `unknown` + sanitized warning. Only a clean `null`
 * exact result may continue to `listArchivedWorkspaces` for archived/missing.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import {
  createPaseoGateway,
  type GatewayClientConfig,
  type GatewayDaemonClient,
} from "./gateway";

interface WorldWorkspace {
  id: string;
  projectId: string | null;
  background: boolean;
  archivedAt: string | null;
  activityMs: number;
}

interface ListOptions {
  includeBackground?: boolean;
  filter?: Record<string, unknown>;
  page?: { limit?: number; cursor?: string };
}

const BASE_ACTIVITY = Date.parse("2026-12-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function activeWorkspace(
  id: string,
  overrides: Partial<WorldWorkspace> = {},
): WorldWorkspace {
  return {
    id,
    projectId: "proj-1",
    background: false,
    archivedAt: null,
    activityMs: BASE_ACTIVITY,
    ...overrides,
  };
}

/**
 * Faithful 0.23.1 workspace-directory keyset pager (no immutable key exists):
 * default `activity_at DESC`, tie-break `id ASC`, strict seek after the last
 * returned row's mutable activity value + id.
 */
function makeManagedApi(
  world: Map<string, WorldWorkspace>,
  hooks: { afterPageReturned?: (callNumber: number) => void } = {},
) {
  let listCalls = 0;
  const list = vi.fn(async (options?: ListOptions) => {
    const limit = options?.page?.limit ?? 200;
    const active = [...world.values()].filter((workspace) => workspace.archivedAt === null);
    const cursorToken = options?.page?.cursor;
    let candidates = active;
    if (cursorToken) {
      const cursor = JSON.parse(Buffer.from(cursorToken, "base64url").toString("utf8")) as {
        activityMs: number;
        id: string;
      };
      candidates = active.filter((workspace) => {
        if (workspace.activityMs !== cursor.activityMs) {
          return workspace.activityMs < cursor.activityMs; // activity_at DESC
        }
        return workspace.id > cursor.id; // id ASC tie-break
      });
    }
    candidates.sort((left, right) => {
      if (left.activityMs !== right.activityMs) return right.activityMs - left.activityMs;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    const page = candidates.slice(0, limit);
    const hasMore = candidates.length > limit;
    const last = page.at(-1);
    const nextCursor =
      hasMore && last
        ? Buffer.from(JSON.stringify({ activityMs: last.activityMs, id: last.id }), "utf8").toString(
            "base64url",
          )
        : null;
    listCalls += 1;
    const response = {
      requestId: `req-ws-${listCalls}`,
      subscriptionId: null,
      entries: page.map((workspace) => ({
        id: workspace.id,
        projectId: workspace.projectId,
        background: workspace.background,
        archivedAt: null,
        activityAt: iso(workspace.activityMs),
        name: workspace.id,
      })),
      pageInfo: { prevCursor: cursorToken ?? null, hasMore, nextCursor },
    };
    hooks.afterPageReturned?.(listCalls);
    return response;
  });
  const api = {
    workspaces: { list },
    dispose: vi.fn(async () => {}),
    agents: { list: vi.fn() },
    observeEvents: vi.fn(),
  };
  return { api: api as unknown as PaseoApi, list };
}

function makeDaemon(
  world: Map<string, WorldWorkspace>,
  options: { fetchWorkspaceImpl?: (workspaceId: string, fallback: () => unknown) => Promise<unknown> } = {},
) {
  const callOrder: string[] = [];
  const exactHostLookup = async (workspaceId: string) => {
    const workspace = world.get(workspaceId);
    // Host `activeWorkspaceRecords`: !archivedAt && (projectId === null || active project).
    // Background and projectless active workspaces are returned by exact id.
    if (!workspace || workspace.archivedAt !== null) return null;
    return {
      id: workspace.id,
      projectId: workspace.projectId,
      background: workspace.background,
      archivedAt: null,
      activityAt: iso(workspace.activityMs),
      name: workspace.id,
    };
  };
  const daemon = {
    isConnected: false,
    callOrder,
    connect: vi.fn(async () => {
      daemon.isConnected = true;
    }),
    close: vi.fn(async () => {
      daemon.isConnected = false;
    }),
    deleteAgent: vi.fn(async (_agentId: string) => {}),
    subscribe: vi.fn((_handler: (event: unknown) => void) => () => {}),
    fetchWorkspace: vi.fn(async (workspaceId: string) => {
      callOrder.push(`exact:${workspaceId}`);
      if (options.fetchWorkspaceImpl) {
        return options.fetchWorkspaceImpl(workspaceId, () => exactHostLookup(workspaceId));
      }
      return exactHostLookup(workspaceId);
    }),
    listArchivedWorkspaces: vi.fn(async (input: { workspaceId?: string; limit?: number; includeBackground?: boolean }) => {
      callOrder.push(`archive:${input.workspaceId ?? "*"}`);
      const workspaceId = input.workspaceId;
      const workspace = workspaceId ? world.get(workspaceId) : undefined;
      if (workspace && workspace.archivedAt !== null) {
        return {
          workspaces: [
            {
              workspaceId: workspace.id,
              projectId: workspace.projectId ?? "proj-1",
              projectName: "Project",
              name: workspace.id,
              branch: null,
              archivedAt: workspace.archivedAt,
              agents: [],
            },
          ],
          hasMore: false,
        };
      }
      return { workspaces: [], hasMore: false };
    }),
  };
  return daemon;
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-r237-r2-ws-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function makeGateway(
  world: Map<string, WorldWorkspace>,
  hooks: { afterPageReturned?: (callNumber: number) => void } = {},
  options: { fetchWorkspaceImpl?: (workspaceId: string, fallback: () => unknown) => Promise<unknown> } = {},
) {
  const managed = makeManagedApi(world, hooks);
  const daemon = makeDaemon(world, options);
  let capturedConfig: GatewayClientConfig | null = null;
  const gateway = createPaseoGateway({
    paseoHome: home,
    createDaemonClient: (_address, config) => {
      capturedConfig = config;
      return daemon as unknown as GatewayDaemonClient;
    },
    createApi: () => managed.api,
  });
  return { gateway, daemon, managed, getConfig: () => capturedConfig };
}

function seed205Workspaces(): Map<string, WorldWorkspace> {
  const world = new Map<string, WorldWorkspace>();
  for (let index = 0; index < 205; index += 1) {
    const id = `ws-${String(index).padStart(3, "0")}`;
    world.set(
      id,
      activeWorkspace(id, {
        activityMs: BASE_ACTIVITY - index * 1_000,
        projectId: "proj-1",
        background: index % 2 === 1,
      }),
    );
  }
  return world;
}

describe("R237 R2 F01: exact fetch_workspace_request recheck for list misses", () => {
  test("R237 R2 F01: with 205 workspaces, a page-2 ws-203 activity jump missed by the mutable activity_at cursor is rechecked as active (never missing)", async () => {
    const world = seed205Workspaces();
    const { gateway, daemon, managed, getConfig } = makeGateway(world, {
      afterPageReturned: (callNumber) => {
        if (callNumber !== 1) return;
        // Worst-case timing: page 1 (ws-000..ws-199) already returned; ws-203
        // on page 2 gains new activity and moves ahead of the cursor. The
        // default activity_at DESC remaining-page seek can no longer see it.
        const target = world.get("ws-203")!;
        target.activityMs = BASE_ACTIVITY + 1_000_000;
      },
    });
    const resolution = await gateway.resolveWorkspaceStatuses({} as PaseoApi, ["ws-203"]);

    expect(resolution.statuses.get("ws-203")).toBe("active");
    expect(resolution.warnings).toEqual([]);
    expect(managed.list).toHaveBeenCalledTimes(2);
    expect(getConfig()?.capabilities).toMatchObject({ projectless_workspaces: true });
    // Exact single-workspace lookup on the same managed connection is the
    // safety net; the active workspace is never offered as missing/archived.
    expect(daemon.fetchWorkspace).toHaveBeenCalledTimes(1);
    expect(daemon.fetchWorkspace).toHaveBeenCalledWith("ws-203");
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    expect(daemon.callOrder).toEqual(["exact:ws-203"]);
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    await gateway.dispose();
  });

  test("R237 R2 F01: exact recheck classifies missed normal, background and projectless active workspaces as active", async () => {
    const world = new Map<string, WorldWorkspace>([
      ["ws-normal", activeWorkspace("ws-normal", { projectId: "proj-1" })],
      ["ws-bg", activeWorkspace("ws-bg", { projectId: "proj-1", background: true })],
      ["ws-projectless", activeWorkspace("ws-projectless", { projectId: null })],
      ["ws-projectless-bg", activeWorkspace("ws-projectless-bg", { projectId: null, background: true })],
    ]);
    // Simulate all four active workspaces being missed by the batched list
    // (e.g. list drift); only the exact lookup can save them from missing.
    const managedList = vi.fn(async () => ({
      requestId: "req-miss",
      subscriptionId: null,
      entries: [],
      pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    }));
    const managedApi = {
      workspaces: { list: managedList },
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoApi;
    const daemon = makeDaemon(world);
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => managedApi,
    });
    const ids = ["ws-normal", "ws-bg", "ws-projectless", "ws-projectless-bg"];

    const resolution = await gateway.resolveWorkspaceStatuses({} as PaseoApi, ids);

    expect([...resolution.statuses.entries()]).toEqual(ids.map((id) => [id, "active"]));
    expect(resolution.warnings).toEqual([]);
    expect(daemon.fetchWorkspace.mock.calls.map((call) => call[0])).toEqual(ids);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("R237 R2 F01: an exact lookup failure is fail-closed unknown with a sanitized warning and never missing or archived", async () => {
    const world = new Map<string, WorldWorkspace>([
      ["ws-active-listed", activeWorkspace("ws-active-listed")],
      ["ws-broken", activeWorkspace("ws-broken")],
      ["ws-ok", activeWorkspace("ws-ok")],
    ]);
    const managedApi = {
      workspaces: {
        list: vi.fn(async () => ({
          requestId: "req",
          subscriptionId: null,
          entries: [{ id: "ws-active-listed", projectId: "proj-1", background: false }],
          pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
        })),
      },
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoApi;
    const daemon = makeDaemon(world, {
      fetchWorkspaceImpl: async (workspaceId, fallback) => {
        if (workspaceId === "ws-broken") {
          throw new Error("exact rpc timeout api_key=EXACT_SECRET_VALUE_123 alice@example.com");
        }
        return fallback();
      },
    });
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => managedApi,
    });

    const resolution = await gateway.resolveWorkspaceStatuses(
      {} as PaseoApi,
      ["ws-active-listed", "ws-broken", "ws-ok"],
    );

    expect(resolution.statuses.get("ws-active-listed")).toBe("active");
    expect(resolution.statuses.get("ws-broken")).toBe("unknown");
    expect(resolution.statuses.get("ws-ok")).toBe("active");
    const joined = resolution.warnings.join("\n");
    expect(joined).toContain("exact workspace query failed for ws-broken");
    expect(joined).toContain("membership unknown");
    expect(joined).not.toContain("EXACT_SECRET_VALUE_123");
    expect(joined).not.toContain("alice@example.com");
    // The broken/confirmed-active exact lookups never fell through to archive/missing.
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    await gateway.dispose();
  });

  test("R237 R2 F01: only a clean exact null continues to the archive probe; archived -> archived, absent -> missing", async () => {
    const world = new Map<string, WorldWorkspace>([
      ["ws-archived", activeWorkspace("ws-archived", { archivedAt: "2026-12-02T00:00:00.000Z" })],
    ]);
    const { gateway, daemon } = makeGateway(world);

    const resolution = await gateway.resolveWorkspaceStatuses({} as PaseoApi, [
      "ws-archived",
      "ws-gone",
    ]);

    expect(resolution.statuses.get("ws-archived")).toBe("archived");
    expect(resolution.statuses.get("ws-gone")).toBe("missing");
    expect(resolution.warnings).toEqual([]);
    expect(daemon.callOrder).toEqual([
      "exact:ws-archived",
      "archive:ws-archived",
      "exact:ws-gone",
      "archive:ws-gone",
    ]);
    expect(daemon.fetchWorkspace).toHaveBeenCalledTimes(2);
    expect(daemon.listArchivedWorkspaces).toHaveBeenCalledTimes(2);
    await gateway.dispose();
  });

  test("R237 R2 F01: an exact descriptor with a mismatched id or an archived marker fails closed unknown without an archive probe", async () => {
    const world = new Map<string, WorldWorkspace>([
      ["ws-requested", activeWorkspace("ws-requested")],
      ["ws-mismatch", activeWorkspace("ws-mismatch")],
      ["ws-archived-descriptor", activeWorkspace("ws-archived-descriptor")],
    ]);
    const managedApi = {
      workspaces: {
        list: vi.fn(async () => ({
          requestId: "req",
          subscriptionId: null,
          entries: [],
          pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
        })),
      },
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoApi;
    const daemon = makeDaemon(world, {
      fetchWorkspaceImpl: async (workspaceId, fallback) => {
        if (workspaceId === "ws-mismatch") {
          return { id: "ws-other", projectId: "proj-1", background: false, archivedAt: null };
        }
        if (workspaceId === "ws-archived-descriptor") {
          return {
            id: "ws-archived-descriptor",
            projectId: "proj-1",
            background: false,
            archivedAt: "2026-12-02T00:00:00.000Z",
          };
        }
        return fallback();
      },
    });
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
      createApi: () => managedApi,
    });

    const resolution = await gateway.resolveWorkspaceStatuses({} as PaseoApi, [
      "ws-requested",
      "ws-mismatch",
      "ws-archived-descriptor",
    ]);

    expect(resolution.statuses.get("ws-requested")).toBe("active");
    expect(resolution.statuses.get("ws-mismatch")).toBe("unknown");
    expect(resolution.statuses.get("ws-archived-descriptor")).toBe("unknown");
    expect(resolution.warnings.some((warning) => warning.includes("ws-mismatch"))).toBe(true);
    expect(resolution.warnings.some((warning) => warning.includes("ws-archived-descriptor"))).toBe(true);
    expect(daemon.listArchivedWorkspaces).not.toHaveBeenCalled();
    await gateway.dispose();
  });
});
