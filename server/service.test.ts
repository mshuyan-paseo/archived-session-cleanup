import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "./cleanup";
import type { AdapterDependencies } from "./adapters/types";
import {
  createPaseoGateway,
  type GatewayDaemonClient,
  type PaseoAgentRecord,
  type PaseoGateway,
} from "./paseo/gateway";
import {
  cleanupArchivedSessions,
  listArchivedSessions,
  unarchiveArchivedSessions,
  type UnarchiveAuditRecord,
} from "./service";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "./state/pending-native-cleanup-store";
import { createSessionObserver } from "./state/session-observer";

// Task K: the default provider-delete path must forward the launch resolver to
// the registry facade. The mock only affects the DEFAULT path; every other
// test injects its own deleteProviderSession and never touches the facade.
vi.mock("./provider-delete", () => ({
  deleteProviderSession: vi.fn(async () => "deleted"),
}));
import { deleteProviderSession as facadeMock } from "./provider-delete";

/** Task G module 5: services run exclusively on the gateway + official API. */

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "C:\\project",
    workspaceId: "workspace-1",
    title: `Title ${id}`,
    archivedAt: "2026-11-06T00:00:00.000Z",
    persistence: { provider: "codex", sessionId: `thread-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "closed",
    ...overrides,
  };
}

let records: PaseoAgentRecord[];
let order: string[];
let gateway: PaseoGateway;
let paseo: PaseoApi;
let deleteProviderSession: Mock<
  (record: ArchivedAgentRecord) => Promise<"deleted" | "missing" | "unsupported">
>;

beforeEach(() => {
  records = [record("agent-1")];
  order = [];
  deleteProviderSession = vi.fn(async (_record: ArchivedAgentRecord) => {
    order.push("provider-delete");
    return "deleted" as const;
  });
  gateway = {
    listAgents: vi.fn(async () => records),
    reloadAgent: vi.fn(async (_paseo: PaseoApi, agentId: string) => {
      order.push(`reload:${agentId}`);
      const current = records.find((candidate) => candidate.id === agentId);
      if (!current) return null;
      const refreshed = { ...current, archivedAt: null };
      records = records.map((candidate) => (candidate.id === agentId ? refreshed : candidate));
      return refreshed;
    }),
    deleteAgent: vi.fn(async (agentId: string) => {
      order.push(`paseo-delete:${agentId}`);
      records = records.filter((candidate) => candidate.id !== agentId);
    }),
    restoreWorkspace: vi.fn(async (workspaceId: string) => {
      order.push(`restore:${workspaceId}`);
    }),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  paseo = {} as PaseoApi;
});

describe("listArchivedSessions", () => {
  test("lists only archived sessions, newest first, through the gateway", async () => {
    records = [
      record("old", { archivedAt: "2026-11-01T00:00:00.000Z" }),
      record("active", { archivedAt: null }),
      record("new", { archivedAt: "2026-11-05T00:00:00.000Z" }),
    ];
    const items = await listArchivedSessions(paseo, gateway);
    expect(gateway.listAgents).toHaveBeenCalledWith(paseo);
    expect(items).toEqual([
      {
        agentId: "new",
        provider: "codex",
        title: "Title new",
        cwd: "C:\\project",
        archivedAt: "2026-11-05T00:00:00.000Z",
      },
      {
        agentId: "old",
        provider: "codex",
        title: "Title old",
        cwd: "C:\\project",
        archivedAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });
});

describe("cleanupArchivedSessions", () => {
  test("deletes provider first, suppresses the echo, then gateway.deleteAgent (no polling)", async () => {
    const suppressAgentDeletion = vi.fn((id: string) => order.push(`suppress:${id}`));
    const { results, truncated, remainingIds } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      suppressAgentDeletion,
    });

    // A2-4.2: a batch completed within budget reports the full outcome shape.
    expect(truncated).toBe(false);
    expect(remainingIds).toEqual([]);
    expect(results).toEqual([
      {
        agentId: "agent-1",
        status: "deleted",
        providerDeleted: true,
        paseoDeleted: true,
        error: null,
        provider: "codex",
        nativeSessionId: "thread-agent-1",
      },
    ]);
    expect(order).toEqual(["provider-delete", "suppress:agent-1", "paseo-delete:agent-1"]);
    expect(gateway.deleteAgent).toHaveBeenCalledTimes(1);
    expect(gateway.deleteAgent).toHaveBeenCalledWith("agent-1");
  });

  test("the default provider-delete path forwards the launch resolver (task K)", async () => {
    const launchResolver = { resolve: vi.fn() };
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      launchResolver,
    });
    expect(results[0]!.status).toBe("deleted");
    const facade = facadeMock as unknown as Mock;
    expect(facade).toHaveBeenCalledTimes(1);
    expect(facade.mock.calls[0]![0]).toMatchObject({ id: "agent-1" });
    expect(facade.mock.calls[0]![1]).toMatchObject({ launchResolver });
  });

  test("results carry pre-extracted provider/native ids even after the record is gone", async () => {
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(records).toEqual([]); // record really deleted
    expect(results[0]).toMatchObject({ provider: "codex", nativeSessionId: "thread-agent-1" });
  });

  test("missing sessions report not_found with null audit fields", async () => {
    const { results } = await cleanupArchivedSessions(["ghost"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(results).toEqual([
      {
        agentId: "ghost",
        status: "not_found",
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
        provider: null,
        nativeSessionId: null,
      },
    ]);
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
  });

  test("active sessions are refused but still carry their identity for the audit", async () => {
    records = [record("agent-1", { archivedAt: null })];
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(results[0]).toMatchObject({
      status: "not_archived",
      provider: "codex",
      nativeSessionId: "thread-agent-1",
    });
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
  });

  test("provider failure keeps the Paseo record and never suppresses", async () => {
    deleteProviderSession.mockRejectedValue(new Error("provider failed"));
    const suppressAgentDeletion = vi.fn();
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      suppressAgentDeletion,
    });
    expect(results[0]).toMatchObject({ status: "provider_failed", error: "provider failed" });
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    expect(suppressAgentDeletion).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
  });

  test("shared native sessions are refused across provider aliases", async () => {
    records = [
      record("archived-ag", { provider: "antigravity", persistence: { provider: "antigravity", sessionId: "shared" } }),
      record("live-forms", {
        provider: "antigravity-forms",
        archivedAt: null,
        persistence: { provider: "antigravity-forms", sessionId: "shared" },
      }),
    ];
    const { results } = await cleanupArchivedSessions(["archived-ag"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("provider_shared");
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
  });

  test("gateway.deleteAgent failure reports paseo_failed after provider deletion", async () => {
    (gateway.deleteAgent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon denied"));
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(results[0]).toMatchObject({
      status: "paseo_failed",
      providerDeleted: true,
      error: "daemon denied",
    });
  });
});

describe("unarchiveArchivedSessions", () => {
  test("restores the workspace before reloading and verifying the snapshot", async () => {
    const results = await unarchiveArchivedSessions(["agent-1"], { paseo, gateway });
    expect(results).toEqual([{ agentId: "agent-1", status: "unarchived", error: null }]);
    expect(order).toEqual(["restore:workspace-1", "reload:agent-1"]);
  });

  test("sessions without a workspace skip the restore step", async () => {
    records = [record("agent-1", { workspaceId: null })];
    const results = await unarchiveArchivedSessions(["agent-1"], { paseo, gateway });
    expect(results[0]!.status).toBe("unarchived");
    expect(order).toEqual(["reload:agent-1"]);
    expect(gateway.restoreWorkspace).not.toHaveBeenCalled();
  });

  test("restore failure skips reload and keeps batch items independent", async () => {
    records.push(record("agent-2", { workspaceId: null }));
    (gateway.restoreWorkspace as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Workspace recovery denied"),
    );
    const results = await unarchiveArchivedSessions(["agent-1", "agent-2"], { paseo, gateway });
    expect(results).toEqual([
      { agentId: "agent-1", status: "failed", error: "Workspace recovery denied" },
      { agentId: "agent-2", status: "unarchived", error: null },
    ]);
    expect(order).toEqual(["reload:agent-2"]);
  });

  test("a snapshot still archived after reload is reported as failed", async () => {
    (gateway.reloadAgent as ReturnType<typeof vi.fn>).mockImplementation(async () => record("agent-1"));
    const results = await unarchiveArchivedSessions(["agent-1"], { paseo, gateway });
    expect(results).toEqual([
      { agentId: "agent-1", status: "failed", error: "Paseo returned the session as archived" },
    ]);
  });

  test("a null reload snapshot is reported as failed", async () => {
    (gateway.reloadAgent as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const results = await unarchiveArchivedSessions(["agent-1"], { paseo, gateway });
    expect(results).toEqual([
      { agentId: "agent-1", status: "failed", error: "Paseo returned no snapshot after reload" },
    ]);
  });

  test("missing sessions trigger neither restore nor reload", async () => {
    const results = await unarchiveArchivedSessions(["missing"], { paseo, gateway });
    expect(results).toEqual([{ agentId: "missing", status: "not_found", error: null }]);
    expect(order).toEqual([]);
  });
});

describe("unarchive audit trail (P2-F)", () => {
  test("every outcome is audited with provider/native id/workspace, aligned with cleanup", async () => {
    records = [record("agent-1"), record("agent-2", { workspaceId: null })];
    (gateway.restoreWorkspace as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("restore denied"),
    );
    const audited: UnarchiveAuditRecord[] = [];
    const results = await unarchiveArchivedSessions(["agent-1", "agent-2", "missing"], {
      paseo,
      gateway,
      appendAudit: async (entry) => {
        audited.push(entry);
      },
    });

    expect(results.map((result) => result.status)).toEqual(["failed", "unarchived", "not_found"]);
    expect(audited).toEqual([
      {
        targetId: "agent-1",
        provider: "codex",
        nativeSessionId: "thread-agent-1",
        workspaceId: "workspace-1",
        status: "failed",
        error: "restore denied",
      },
      {
        targetId: "agent-2",
        provider: "codex",
        nativeSessionId: "thread-agent-2",
        workspaceId: null,
        status: "repaired",
        error: null,
      },
      {
        targetId: "missing",
        provider: null,
        nativeSessionId: null,
        workspaceId: null,
        status: "missing",
        error: null,
      },
    ]);
  });

  test("an audit sink failure never breaks the restore batch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const results = await unarchiveArchivedSessions(["agent-1"], {
        paseo,
        gateway,
        appendAudit: async () => {
          throw new Error("disk full");
        },
      });
      expect(results).toEqual([{ agentId: "agent-1", status: "unarchived", error: null }]);
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * Contract regression for the real bug: the daemon's `restoreWorkspace`
 * throws on every unavailable state, including a workspace that is already
 * active. These tests run `unarchiveArchivedSessions` on the REAL
 * `createPaseoGateway` against a stateful fake daemon instead of the
 * always-succeeding mock above.
 */
describe("unarchiveArchivedSessions through the real gateway (recovery contract)", () => {
  const NOT_ARCHIVED_MESSAGE =
    "This workspace is not archived, but it is unavailable from the host.";
  const DIRECTORY_MISSING_MESSAGE = "Workspace directory is missing";
  type WorkspaceState = "archived" | "active" | "directory-missing";

  let home: string;

  /** Stateful daemon mirroring workspace-recovery-service: restore flips the workspace to active. */
  function makeRecoveringDaemon(initial: WorkspaceState) {
    let workspace: WorkspaceState = initial;
    const daemon = {
      isConnected: false,
      connect: vi.fn(async () => {
        daemon.isConnected = true;
      }),
      close: vi.fn(async () => {
        daemon.isConnected = false;
      }),
      deleteAgent: vi.fn(async (_agentId: string) => {}),
      subscribe: vi.fn(() => () => {}),
      inspectWorkspaceRecovery: vi.fn(
        async (workspaceId: string): Promise<Record<string, unknown>> => {
          if (workspace === "archived") {
            return {
              kind: "recoverable",
              workspaceId,
              workspaceName: "Workspace 1",
              action: "unarchive",
              branch: null,
            };
          }
          if (workspace === "active") {
            return {
              kind: "unavailable",
              workspaceId,
              reason: "workspace_not_archived",
              message: NOT_ARCHIVED_MESSAGE,
            };
          }
          return {
            kind: "unavailable",
            workspaceId,
            reason: "workspace_directory_missing",
            message: DIRECTORY_MISSING_MESSAGE,
          };
        },
      ),
      restoreWorkspace: vi.fn(async (_workspaceId: string) => {
        if (workspace !== "archived") throw new Error(NOT_ARCHIVED_MESSAGE);
        workspace = "active";
      }),
    };
    return daemon;
  }

  /** Minimal official API: list returns the current snapshots, ref.reload clears archivedAt. */
  function makePaseo(initial: PaseoAgentRecord[]) {
    let current = initial;
    const reload = vi.fn(async (agentId: string) => {
      const existing = current.find((candidate) => candidate.id === agentId);
      if (!existing) return null;
      const refreshed = { ...existing, archivedAt: null };
      current = current.map((candidate) => (candidate.id === agentId ? refreshed : candidate));
      return { agent: refreshed, project: null };
    });
    const list = vi.fn(async () => ({
      requestId: "req-1",
      subscriptionId: null,
      entries: current.map((agent) => ({ agent, project: null })),
      pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    }));
    const paseo = {
      agents: { list, ref: vi.fn((agentId: string) => ({ reload: () => reload(agentId) })) },
    } as unknown as PaseoApi;
    return { paseo, reload };
  }

  function makeRealGateway(daemon: ReturnType<typeof makeRecoveringDaemon>) {
    return createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => daemon as unknown as GatewayDaemonClient,
    });
  }

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paseo-service-test-"));
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
    await writeFile(path.join(home, "local-credential"), "x".repeat(43), "utf8");
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("an archived session in an already-active workspace skips the restore and still reloads", async () => {
    const daemon = makeRecoveringDaemon("active");
    const { paseo, reload } = makePaseo([record("agent-1")]);
    const gateway = makeRealGateway(daemon);

    const results = await unarchiveArchivedSessions(["agent-1"], { paseo, gateway });

    expect(results).toEqual([{ agentId: "agent-1", status: "unarchived", error: null }]);
    expect(daemon.restoreWorkspace).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith("agent-1");
    await gateway.dispose();
  });

  test("two sessions of one archived workspace both unarchive; the restore runs only once", async () => {
    const daemon = makeRecoveringDaemon("archived");
    const { paseo, reload } = makePaseo([record("agent-1"), record("agent-2")]);
    const gateway = makeRealGateway(daemon);

    const results = await unarchiveArchivedSessions(["agent-1", "agent-2"], { paseo, gateway });

    expect(results).toEqual([
      { agentId: "agent-1", status: "unarchived", error: null },
      { agentId: "agent-2", status: "unarchived", error: null },
    ]);
    expect(daemon.restoreWorkspace).toHaveBeenCalledTimes(1);
    expect(daemon.restoreWorkspace).toHaveBeenCalledWith("workspace-1");
    expect(daemon.inspectWorkspaceRecovery).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(2);
    await gateway.dispose();
  });

  test("a workspace that is really unavailable fails with the daemon message and skips the reload", async () => {
    const daemon = makeRecoveringDaemon("directory-missing");
    const { paseo, reload } = makePaseo([record("agent-1")]);
    const gateway = makeRealGateway(daemon);

    const results = await unarchiveArchivedSessions(["agent-1"], { paseo, gateway });

    expect(results).toEqual([{ agentId: "agent-1", status: "failed", error: DIRECTORY_MISSING_MESSAGE }]);
    expect(daemon.restoreWorkspace).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    await gateway.dispose();
  });
});

describe("suppression rollback on failed delete", () => {
  test("gateway.deleteAgent failure rolls back the suppression marker", async () => {
    (gateway.deleteAgent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon denied"));
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      suppressAgentDeletion: (id) => order.push(`suppress:${id}`),
      unsuppressAgentDeletion: (id) => order.push(`unsuppress:${id}`),
    });
    expect(results[0]).toMatchObject({ status: "paseo_failed", error: "daemon denied" });
    expect(order).toEqual(["provider-delete", "suppress:agent-1", "unsuppress:agent-1"]);
  });

  test("a successful delete never rolls back the suppression", async () => {
    const unsuppressAgentDeletion = vi.fn();
    await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      suppressAgentDeletion: () => {},
      unsuppressAgentDeletion,
    });
    expect(unsuppressAgentDeletion).not.toHaveBeenCalled();
  });

  test("after a failed delete, a genuine external deletion still enqueues (real observer)", async () => {
    const items = new Map<string, PendingNativeCleanupItem>();
    const pendingStore: PendingNativeCleanupStore = {
      filePath: "synthetic-queue.json",
      load: vi.fn(async () => {}),
      list: () => [...items.values()],
      get: (agentId) => items.get(agentId),
      add: vi.fn(async (item: PendingNativeCleanupItem) => {
        items.set(item.agentId, item);
      }),
      remove: vi.fn(async (agentId: string) => items.delete(agentId)),
      setError: vi.fn(async () => {}),
    };
    const observer = createSessionObserver({ pendingStore });
    observer.applySnapshot([record("agent-1")]);
    (gateway.deleteAgent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon denied"));

    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      suppressAgentDeletion: (id) => observer.suppressAgentDeletion(id),
      unsuppressAgentDeletion: (id) => observer.unsuppressAgentDeletion(id),
    });
    expect(results[0]!.status).toBe("paseo_failed");

    // The record still exists; later the user deletes it externally. The
    // rolled-back marker must not swallow that genuine deletion event.
    await observer.handleDeletion("agent-1");
    expect(items.has("agent-1")).toBe(true);
    expect(items.get("agent-1")).toMatchObject({
      provider: "codex",
      nativeSessionId: "thread-agent-1",
    });
  });
});

describe("per-batch directory index hand-off (P2-3)", () => {
  test("the default provider-delete path shares one directory index across the batch", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    const facade = facadeMock as unknown as Mock;
    facade.mockClear();

    const { results } = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], { paseo, gateway });

    expect(results.map((result) => result.status)).toEqual(["deleted", "deleted", "deleted"]);
    const indexes = facade.mock.calls.map(
      (call) => (call[1] as AdapterDependencies | undefined)?.claudeProjects,
    );
    expect(indexes).toHaveLength(3);
    expect(indexes[0]).toBeDefined();
    // One enumeration shared by every item of the batch, never one per item.
    expect(indexes[1]).toBe(indexes[0]);
    expect(indexes[2]).toBe(indexes[0]);
  });
});

describe("cleanup batch time budget (A2-4.2)", () => {
  /** Deterministic fake clock: each provider delete consumes a fixed step. */
  function fakeClock(stepMs: number) {
    let current = 0;
    return {
      now: () => current,
      advance: () => {
        current += stepMs;
      },
    };
  }

  function deletedResult(agentId: string) {
    return {
      agentId,
      status: "deleted" as const,
      providerDeleted: true,
      paseoDeleted: true,
      error: null,
      provider: "codex",
      nativeSessionId: `thread-${agentId}`,
    };
  }

  test("stops before the next item once the budget is exhausted and reports the remainder", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3"), record("agent-4")];
    const clock = fakeClock(40_000);
    deleteProviderSession.mockImplementation(async () => {
      clock.advance();
      return "deleted" as const;
    });

    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3", "agent-4"], {
      paseo,
      gateway,
      deleteProviderSession,
      budgetMs: 90_000,
      now: clock.now,
    });

    // t=0 start; item1 -> 40k; item2 pre-check 40k<90k -> 80k;
    // item3 pre-check 80k<90k -> 120k; item4 pre-check 120k>=90k -> stop.
    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["agent-4"]);
    expect(outcome.results).toEqual([
      deletedResult("agent-1"),
      deletedResult("agent-2"),
      deletedResult("agent-3"),
    ]);
    expect(deleteProviderSession).toHaveBeenCalledTimes(3);
    expect(gateway.deleteAgent).toHaveBeenCalledTimes(3);
  });

  test("the default budget is 90s when budgetMs is not injected", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3"), record("agent-4")];
    const clock = fakeClock(40_000);
    deleteProviderSession.mockImplementation(async () => {
      clock.advance();
      return "deleted" as const;
    });

    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3", "agent-4"], {
      paseo,
      gateway,
      deleteProviderSession,
      now: clock.now,
    });

    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["agent-4"]);
    expect(outcome.results).toHaveLength(3);
  });

  test("the first item is always attempted even with a zero budget", async () => {
    records = [record("agent-1"), record("agent-2")];
    const clock = fakeClock(10);
    deleteProviderSession.mockImplementation(async () => {
      clock.advance();
      return "deleted" as const;
    });

    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2"], {
      paseo,
      gateway,
      deleteProviderSession,
      budgetMs: 0,
      now: clock.now,
    });

    expect(outcome.results).toEqual([deletedResult("agent-1")]);
    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["agent-2"]);
  });

  test("a batch finishing within budget reports truncated=false and no remainder", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    const clock = fakeClock(10_000);
    deleteProviderSession.mockImplementation(async () => {
      clock.advance();
      return "deleted" as const;
    });

    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], {
      paseo,
      gateway,
      deleteProviderSession,
      budgetMs: 90_000,
      now: clock.now,
    });

    expect(outcome.truncated).toBe(false);
    expect(outcome.remainingIds).toEqual([]);
    expect(outcome.results).toEqual([
      deletedResult("agent-1"),
      deletedResult("agent-2"),
      deletedResult("agent-3"),
    ]);
  });

  test("cheap not_found items still consume the budget check before the next item", async () => {
    records = [record("agent-2")];
    const clock = fakeClock(0);
    let calls = 0;
    const now = () => {
      // The snapshot read and each processed item advance time deterministically.
      calls += 1;
      return calls * 50_000;
    };

    const outcome = await cleanupArchivedSessions(["ghost-1", "agent-2", "ghost-3"], {
      paseo,
      gateway,
      deleteProviderSession,
      budgetMs: 90_000,
      now,
    });

    // now() call 1 (startedAt) = 50k; item ghost-1 -> not_found;
    // pre-check item2: now()=100k, 100k-50k=50k < 90k -> processed;
    // pre-check ghost-3: now()=150k, 150k-50k=100k >= 90k -> truncated.
    expect(outcome.results.map((result) => result.status)).toEqual(["not_found", "deleted"]);
    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["ghost-3"]);
  });
});

describe("DSH_HOME env hand-off (F2 / G2-C)", () => {
  test("the default provider-delete path forwards an injected env", async () => {
    const env = { DSH_HOME: path.join(tmpdir(), "paseo-service-custom-dsh") };
    const { results } = await cleanupArchivedSessions(["agent-1"], { paseo, gateway, env });
    expect(results[0]!.status).toBe("deleted");
    const facade = facadeMock as unknown as Mock;
    expect(facade.mock.calls.at(-1)![1]).toMatchObject({ env });
  });

  test("the default provider-delete path falls back to process.env", async () => {
    const { results } = await cleanupArchivedSessions(["agent-1"], { paseo, gateway });
    expect(results[0]!.status).toBe("deleted");
    const facade = facadeMock as unknown as Mock;
    expect((facade.mock.calls.at(-1)![1] as AdapterDependencies).env).toBe(process.env);
  });
});