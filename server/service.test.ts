import { beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "./cleanup";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import {
  cleanupArchivedSessions,
  listArchivedSessions,
  unarchiveArchivedSessions,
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
    const results = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      suppressAgentDeletion,
    });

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
    const results = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      launchResolver,
    });
    expect(results[0]!.status).toBe("deleted");
    const facade = facadeMock as unknown as Mock;
    expect(facade).toHaveBeenCalledTimes(1);
    expect(facade.mock.calls[0]![0]).toMatchObject({ id: "agent-1" });
    expect(facade.mock.calls[0]![1]).toEqual({ launchResolver });
  });

  test("results carry pre-extracted provider/native ids even after the record is gone", async () => {
    const results = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(records).toEqual([]); // record really deleted
    expect(results[0]).toMatchObject({ provider: "codex", nativeSessionId: "thread-agent-1" });
  });

  test("missing sessions report not_found with null audit fields", async () => {
    const results = await cleanupArchivedSessions(["ghost"], {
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
    const results = await cleanupArchivedSessions(["agent-1"], {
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
    const results = await cleanupArchivedSessions(["agent-1"], {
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
    const results = await cleanupArchivedSessions(["archived-ag"], {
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
    const results = await cleanupArchivedSessions(["agent-1"], {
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

describe("suppression rollback on failed delete", () => {
  test("gateway.deleteAgent failure rolls back the suppression marker", async () => {
    (gateway.deleteAgent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("daemon denied"));
    const results = await cleanupArchivedSessions(["agent-1"], {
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

    const results = await cleanupArchivedSessions(["agent-1"], {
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