import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "./cleanup";
import type { AdapterDependencies } from "./adapters/types";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import { cleanupArchivedSessions, listArchivedSessions } from "./service";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "./state/pending-native-cleanup-store";
import { createSessionObserver } from "./state/session-observer";

// Task K: the default provider-delete path must forward the launch resolver to
// the registry. The partial mock only replaces `deleteProviderSession`; every
// other test injects its own and `extractNativeSessionId` stays real.
vi.mock("./adapters/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./adapters/registry")>()),
  deleteProviderSession: vi.fn(async () => "deleted"),
}));
import { deleteProviderSession as facadeMock } from "./adapters/registry";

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
    waitingOn: null,
    backgroundWork: null,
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
    deleteAgent: vi.fn(async (agentId: string) => {
      order.push(`paseo-delete:${agentId}`);
      records = records.filter((candidate) => candidate.id !== agentId);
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
        provider: "antigravity",
        archivedAt: null,
        persistence: { provider: "antigravity", sessionId: "shared" },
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

/**
 * CL-F1: every irreversible delete is preceded by a per-item READ-ONLY live
 * re-check — `gateway.refreshAgent` (public ref.refresh(), never reload())
 * plus a real-time full-list re-read for the shared protection. A mid-batch
 * unarchive, a vanished record, a new sharer or any re-check failure fails
 * closed and keeps both the native data and the Paseo record.
 */
describe("CL-F1: per-item pre-delete live re-check", () => {
  function liveHarness(options: {
    refreshed?: PaseoAgentRecord | null;
    refreshThrows?: boolean;
    liveRecords?: PaseoAgentRecord[];
    listThrows?: boolean;
    withRef?: boolean;
  } = {}) {
    const reload = vi.fn(async () => {
      throw new Error("reload() must never be called by the cleanup re-check");
    });
    const refreshAgent = vi.fn(async (_paseo: PaseoApi, _agentId: string) => {
      if (options.refreshThrows) throw new Error("refresh rpc down");
      return options.refreshed === undefined ? record("agent-1") : options.refreshed;
    });
    let listCalls = 0;
    const liveGateway = {
      listAgents: vi.fn(async () => {
        listCalls += 1;
        // The FIRST read is the batch-head snapshot; every later read is the
        // per-item pre-delete live re-check.
        if (listCalls === 1) return records;
        if (options.listThrows) throw new Error("list rpc down");
        return options.liveRecords ?? records;
      }),
      refreshAgent,
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
    const livePaseo = (
      options.withRef === false
        ? {}
        : { agents: { ref: vi.fn(() => ({ reload })) } }
    ) as unknown as PaseoApi;
    return { liveGateway, livePaseo, refreshAgent, reload };
  }

  test("a confirmed-archived target with no live sharer deletes; refresh is read-only (no reload)", async () => {
    const h = liveHarness();
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("deleted");
    expect(h.refreshAgent).toHaveBeenCalledTimes(1);
    expect(h.refreshAgent).toHaveBeenCalledWith(h.livePaseo, "agent-1");
    expect(h.reload).not.toHaveBeenCalled();
    expect(deleteProviderSession).toHaveBeenCalledTimes(1);
  });

  test("the delete uses the FRESHEST live copy of the record", async () => {
    const fresh = record("agent-1", {
      persistence: { provider: "codex", sessionId: "thread-updated" },
    });
    const h = liveHarness({ refreshed: fresh, liveRecords: [fresh] });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("deleted");
    expect(deleteProviderSession.mock.calls[0]![0].persistence?.sessionId).toBe("thread-updated");
    expect(results[0]!.nativeSessionId).toBe("thread-updated");
  });

  test("a mid-batch unarchive seen by refresh refuses the delete (not_archived)", async () => {
    const h = liveHarness({ refreshed: record("agent-1", { archivedAt: null }) });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]).toMatchObject({
      status: "not_archived",
      provider: "codex",
      nativeSessionId: "thread-agent-1",
    });
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(h.liveGateway.deleteAgent).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
  });

  test("a refresh failure fails closed and keeps the record", async () => {
    const h = liveHarness({ refreshThrows: true });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]).toMatchObject({
      status: "provider_failed",
      error: expect.stringContaining("fail-closed"),
    });
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(h.liveGateway.deleteAgent).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
  });

  test("a vanished record (null refresh) reports not_found without deleting", async () => {
    const h = liveHarness({ refreshed: null });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("not_found");
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(h.liveGateway.deleteAgent).not.toHaveBeenCalled();
  });

  test("a sharer appearing in the live list mid-batch refuses the delete (provider_shared)", async () => {
    const h = liveHarness({
      liveRecords: [
        record("agent-1"),
        record("late-sharer", {
          archivedAt: null,
          persistence: { provider: "codex", sessionId: "thread-agent-1" },
        }),
      ],
    });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("provider_shared");
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(h.liveGateway.deleteAgent).not.toHaveBeenCalled();
  });

  test("a live-list failure fails closed and keeps the record", async () => {
    const h = liveHarness({ listThrows: true });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]).toMatchObject({
      status: "provider_failed",
      error: expect.stringContaining("fail-closed"),
    });
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(h.liveGateway.deleteAgent).not.toHaveBeenCalled();
  });

  test("the live list overrides a stale refresh: unarchived in the full list refuses the delete", async () => {
    const h = liveHarness({ liveRecords: [record("agent-1", { archivedAt: null })] });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("not_archived");
    expect(deleteProviderSession).not.toHaveBeenCalled();
  });

  test("legacy fixtures without agents.ref skip only the refresh; the live-list re-check still applies", async () => {
    const h = liveHarness({
      withRef: false,
      liveRecords: [record("agent-1", { archivedAt: null })],
    });
    const { results } = await cleanupArchivedSessions(["agent-1"], {
      paseo: h.livePaseo,
      gateway: h.liveGateway,
      deleteProviderSession,
    });
    expect(results[0]!.status).toBe("not_archived");
    expect(h.refreshAgent).not.toHaveBeenCalled();
    expect(deleteProviderSession).not.toHaveBeenCalled();
  });
});
