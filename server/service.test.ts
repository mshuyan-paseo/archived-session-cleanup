import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "./cleanup";
import type { AdapterDependencies } from "./adapters/types";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";
import {
  cleanupArchivedSessions,
  CLEANUP_CONCURRENCY,
  DEFAULT_CLEANUP_BUDGET_MS,
  listArchivedSessions,
} from "./service";
import { antigravityAdapter } from "./adapters/antigravity";
import type { LiveListGuard } from "./live-list";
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

// The vi.mock factory replaces the registry facade at runtime; cast once so the
// batch-path tests can assert on its mock calls with full typing.
const facade = facadeMock as unknown as Mock;

/** Task G module 5: services run exclusively on the gateway + official API. */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  // G1-05: both read routes share ONE list mock (routing proven at gateway level).
  const list = vi.fn(async () => records);
  gateway = {
    listAgents: list,
    listLocalAgents: list,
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
    // G1-05: the archived list rides the opted-in managed connection.
    expect(gateway.listLocalAgents).toHaveBeenCalledTimes(1);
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

  test("the default budget is 20s when budgetMs is not injected (host hard-caps RPC at 30s)", async () => {
    // Fix-ASC-Timeout: Paseo 0.21.5 plugins/runtime.js REQUEST_TIMEOUT_MS =
    // 30_000; the former 90s default always outlived the host cap. 20s leaves
    // a 10s margin. With a 10s step: item1 -> 10k; item2 pre-check 10k < 20k
    // -> 20k; item3 pre-check 20k >= 20k -> stop.
    records = [record("agent-1"), record("agent-2"), record("agent-3"), record("agent-4")];
    const clock = fakeClock(10_000);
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
    expect(outcome.remainingIds).toEqual(["agent-3", "agent-4"]);
    expect(outcome.results).toHaveLength(2);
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

  test("DEFAULT_CLEANUP_BUDGET_MS is exported as 20_000", () => {
    expect(DEFAULT_CLEANUP_BUDGET_MS).toBe(20_000);
  });

  test("the opening list read counts against the budget (entry clock)", async () => {
    // Fix-ASC-Timeout: startedAt moved to the function entry. A 21s opening
    // list read exhausts the 20s budget; the first item is still attempted
    // (never starved), the second stops. The former start-after-list clock
    // would have processed both items.
    records = [record("agent-1"), record("agent-2")];
    const clock = fakeClock(10_000);
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock.advance();
      clock.advance();
      clock.advance(); // 30k total opening cost > 20s budget
      return records;
    });
    deleteProviderSession.mockImplementation(async () => {
      clock.advance();
      return "deleted" as const;
    });

    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2"], {
      paseo,
      gateway,
      deleteProviderSession,
      now: clock.now,
    });

    expect(outcome.results).toEqual([deletedResult("agent-1")]);
    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["agent-2"]);
  });
});

describe("Fix-ASC-Timeout: cooperative cancellation, per-item audit and progress", () => {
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

  test("an aborted signal stops before the next item and keeps the partial results", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    const controller = new AbortController();
    deleteProviderSession.mockImplementation(async () => {
      controller.abort();
      return "deleted" as const;
    });
    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], {
      paseo,
      gateway,
      deleteProviderSession,
      signal: controller.signal,
    });
    expect(outcome.results).toEqual([deletedResult("agent-1")]);
    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["agent-2", "agent-3"]);
    expect(deleteProviderSession).toHaveBeenCalledTimes(1);
  });

  test("a signal aborted before the run processes nothing", async () => {
    records = [record("agent-1")];
    const controller = new AbortController();
    controller.abort();
    const outcome = await cleanupArchivedSessions(["agent-1"], {
      paseo,
      gateway,
      deleteProviderSession,
      signal: controller.signal,
    });
    expect(outcome.results).toEqual([]);
    expect(outcome.remainingIds).toEqual(["agent-1"]);
    expect(deleteProviderSession).not.toHaveBeenCalled();
  });

  test("onResult fires the moment EACH item settles (including instant not_found)", async () => {
    records = [record("agent-1"), record("agent-2")];
    const seen: string[] = [];
    const gate = deferred<void>();
    let calls = 0;
    deleteProviderSession.mockImplementation(async () => {
      calls += 1;
      if (calls === 2) await gate.promise;
      return "deleted" as const;
    });
    const running = cleanupArchivedSessions(["ghost", "agent-1", "agent-2"], {
      paseo,
      gateway,
      deleteProviderSession,
      onResult: (result) => {
        seen.push(result.agentId);
      },
    });
    // Wait until the first two items settled while the third is in flight.
    const deadline = Date.now() + 2000;
    while (seen.length < 2) {
      if (Date.now() > deadline) throw new Error("first two results never settled");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(seen).toEqual(["ghost", "agent-1"]);
    gate.resolve();
    const outcome = await running;
    expect(seen).toEqual(["ghost", "agent-1", "agent-2"]);
    expect(outcome.results.map((result) => result.status)).toEqual([
      "not_found",
      "deleted",
      "deleted",
    ]);
  });

  test("onProgress reports total/processed and succeeded/skipped/failed counters", async () => {
    records = [record("agent-1")];
    const updates: Array<Record<string, unknown>> = [];
    const outcome = await cleanupArchivedSessions(["agent-1", "ghost"], {
      paseo,
      gateway,
      deleteProviderSession,
      onProgress: (update) => updates.push({ ...update }),
    });
    expect(outcome.truncated).toBe(false);
    expect(updates[0]).toMatchObject({ phase: "scanning" });
    expect(updates.find((update) => update.phase === "running")).toMatchObject({
      total: 2,
      processed: 0,
    });
    expect(updates.some((update) => update.processed === 1 && update.succeeded === 1)).toBe(true);
    expect(updates.some((update) => update.processed === 2 && update.skipped === 1)).toBe(true);
    expect(updates.at(-1)).toMatchObject({ phase: "finalizing" });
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
    const list = vi.fn(async () => {
      listCalls += 1;
      // The FIRST read is the batch-head snapshot; every later read is the
      // per-item pre-delete live re-check.
      if (listCalls === 1) return records;
      if (options.listThrows) throw new Error("list rpc down");
      return options.liveRecords ?? records;
    });
    const liveGateway = {
      listAgents: list,
      listLocalAgents: list,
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

/**
 * Fix-ASC-Speedup §5: provider-aware cleanup scheduler — Antigravity batched
 * CLI (+ per-item fallback), bounded-concurrency file-based deletes with strict
 * input-order results, batch-level DSH/Claude index hand-off, and the
 * observation-gated shared live-list reader. Every CL-F1 refresh / sharing
 * guard and the synchronous budget/cancellation contract stay intact.
 */
describe("Fix-ASC-Speedup §5: cleanup scheduler", () => {
  const UUIDS = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444",
    "55555555-5555-4555-8555-555555555555",
    "66666666-6666-4666-8666-666666666666",
  ];

  function agRecord(id: string, uuid: string, overrides: Partial<PaseoAgentRecord> = {}) {
    return record(id, {
      provider: "antigravity",
      persistence: { provider: "antigravity", sessionId: uuid },
      ...overrides,
    });
  }
  function fileRecord(id: string, provider: string, uuid: string) {
    return record(id, { provider, persistence: { provider, sessionId: uuid } });
  }
  function liveGateway(refreshed?: PaseoAgentRecord | null) {
    const list = vi.fn(async () => records);
    return {
      listAgents: list,
      listLocalAgents: list,
      refreshAgent: vi.fn(async () => (refreshed === undefined ? records[0] ?? null : refreshed)),
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
  }
  const refPaseo = { agents: { ref: vi.fn(() => ({ reload: vi.fn() })) } } as unknown as PaseoApi;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("Antigravity 多条已归档清理仅调用 1 次批量 CLI，results 严格按输入顺序", async () => {
    records = [agRecord("ag-0", UUIDS[0]!), agRecord("ag-1", UUIDS[1]!), agRecord("ag-2", UUIDS[2]!)];
    const ids = ["ag-0", "ag-1", "ag-2"];
    facade.mockClear();
    const batch = vi
      .spyOn(antigravityAdapter, "deleteNativeBatch")
      .mockResolvedValue(new Map(UUIDS.slice(0, 3).map((uuid) => [uuid, "deleted" as const])));
    // No injected deleteProviderSession: the real batch CLI path is active.
    const outcome = await cleanupArchivedSessions(ids, { paseo, gateway });
    expect(batch).toHaveBeenCalledTimes(1);
    // <=25 targets travel in ONE batch call.
    expect(batch.mock.calls[0]![0]).toHaveLength(3);
    expect(gateway.deleteAgent).toHaveBeenCalledTimes(3);
    // No per-item fallback was needed.
    expect(facade).not.toHaveBeenCalled();
    expect(outcome.truncated).toBe(false);
    expect(outcome.results.map((result) => result.agentId)).toEqual(ids);
    expect(outcome.results.every((result) => result.status === "deleted")).toBe(true);
  });

  test("Antigravity 批量未 settle 的目标自动回退逐条 deleteNative", async () => {
    records = [agRecord("ag-0", UUIDS[0]!), agRecord("ag-1", UUIDS[1]!), agRecord("ag-2", UUIDS[2]!)];
    const ids = ["ag-0", "ag-1", "ag-2"];
    facade.mockClear();
    // Batch confirms only the first; the other two are omitted -> caller fallback.
    vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockResolvedValue(
      new Map([[UUIDS[0]!, "deleted" as const]]),
    );
    const outcome = await cleanupArchivedSessions(ids, { paseo, gateway });
    expect(facade).toHaveBeenCalledTimes(2);
    expect(facade.mock.calls.map(([record]) => record.id)).toEqual(["ag-1", "ag-2"]);
    expect(gateway.deleteAgent).toHaveBeenCalledTimes(3);
    expect(outcome.results.map((result) => result.agentId)).toEqual(ids);
    expect(outcome.results.every((result) => result.status === "deleted")).toBe(true);
  });

  test("Antigravity 批量 CLI 抛错时整批回退逐条", async () => {
    records = [agRecord("ag-0", UUIDS[0]!), agRecord("ag-1", UUIDS[1]!)];
    facade.mockClear();
    vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockRejectedValue(new Error("batch boom"));
    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], { paseo, gateway });
    expect(facade).toHaveBeenCalledTimes(2);
    expect(outcome.results.every((result) => result.status === "deleted")).toBe(true);
  });

  test("Antigravity 逐条 ref.refresh() 解归档拒绝仍生效，且不进入批量 CLI", async () => {
    records = [agRecord("ag-0", UUIDS[0]!)];
    const gw = liveGateway(agRecord("ag-0", UUIDS[0]!, { archivedAt: null }));
    const batch = vi.spyOn(antigravityAdapter, "deleteNativeBatch");
    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo: refPaseo,
      gateway: gw,
    });
    expect(outcome.results[0]!.status).toBe("not_archived");
    expect(batch).not.toHaveBeenCalled();
    expect(gw.deleteAgent).not.toHaveBeenCalled();
    expect(gw.refreshAgent).toHaveBeenCalledTimes(1);
  });

  test("Antigravity 共享会话保护仍生效，共享目标不进入批量 CLI", async () => {
    records = [
      agRecord("ag-0", UUIDS[0]!),
      agRecord("ag-live", UUIDS[0]!, { archivedAt: null }),
    ];
    const gw = liveGateway(agRecord("ag-0", UUIDS[0]!));
    const batch = vi.spyOn(antigravityAdapter, "deleteNativeBatch");
    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo: refPaseo,
      gateway: gw,
    });
    expect(outcome.results[0]!.status).toBe("provider_shared");
    expect(batch).not.toHaveBeenCalled();
    expect(gw.deleteAgent).not.toHaveBeenCalled();
  });

  test("Fix-ASC-Polish §1: 注入 deleteProviderSession 时 Antigravity 绝不走批量 CLI", async () => {
    records = [agRecord("ag-0", UUIDS[0]!), agRecord("ag-1", UUIDS[1]!)];
    const batch = vi.spyOn(antigravityAdapter, "deleteNativeBatch");
    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    // The injected facade wins: no batch CLI, per-item safe path for both.
    expect(batch).not.toHaveBeenCalled();
    expect(deleteProviderSession).toHaveBeenCalledTimes(2);
    expect(outcome.results.map((result) => result.agentId)).toEqual(["ag-0", "ag-1"]);
    expect(outcome.results.every((result) => result.status === "deleted")).toBe(true);
  });

  test("Fix-ASC-Polish §1: 批量阶段取消时未执行 agCandidates 不丢 remainingIds", async () => {
    records = [agRecord("ag-0", UUIDS[0]!), agRecord("ag-1", UUIDS[1]!), agRecord("ag-2", UUIDS[2]!)];
    const controller = new AbortController();
    vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockImplementation(async () => {
      controller.abort();
      return new Map([[UUIDS[0]!, "deleted" as const]]);
    });
    const outcome = await cleanupArchivedSessions(["ag-0", "ag-1", "ag-2"], {
      paseo,
      gateway,
      signal: controller.signal,
    });
    // G1-ASC-01: abort landed during deleteNativeBatch, after ag-0 was already
    // physically deleted; ag-0 MUST finish Paseo deletion and settle, while the
    // unsettled ag-1 / ag-2 stay in remainingIds (input order) without starting
    // new fallback deletes.
    expect(outcome.truncated).toBe(true);
    expect(outcome.results.map((r) => r.agentId)).toEqual(["ag-0"]);
    expect(outcome.results[0]).toMatchObject({ status: "deleted", providerDeleted: true, paseoDeleted: true });
    expect(gateway.deleteAgent).toHaveBeenCalledWith("ag-0");
    expect(gateway.deleteAgent).not.toHaveBeenCalledWith("ag-1");
    expect(gateway.deleteAgent).not.toHaveBeenCalledWith("ag-2");
    expect(outcome.remainingIds).toEqual(["ag-1", "ag-2"]);
  });

  test("Fix-ASC-Polish §1: 同步预算截断批量切片时未执行 agCandidates 不丢 remainingIds", async () => {
    const many = Array.from({ length: 30 }, (_, index) => {
      const uuid = `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`;
      return agRecord(`ag-${index}`, uuid);
    });
    records = many;
    const ids = many.map((record) => record.id);
    let clock = 0;
    // The batch CLI call itself consumes the budget synchronously, so the
    // second slice's gate sees an exhausted budget (first slice never starved).
    vi.spyOn(antigravityAdapter, "deleteNativeBatch").mockImplementation(async (targets) => {
      clock += 30;
      return new Map(targets.map((target) => [target.nativeSessionId!, "deleted" as const]));
    });
    const outcome = await cleanupArchivedSessions(ids, {
      paseo,
      gateway,
      budgetMs: 25,
      now: () => clock,
    });
    // First slice (25) is never starved; the second slice (5) is over budget and
    // skipped — its ids stay in remainingIds, results keep input order.
    expect(outcome.truncated).toBe(true);
    expect(outcome.results.map((result) => result.agentId)).toEqual(ids.slice(0, 25));
    expect(outcome.remainingIds).toEqual(ids.slice(25));
  });

  test("ASC-Z2-02 (218-A): cancellation landing during the batch-phase recheck await starts ZERO deleteNativeBatch calls", async () => {
    records = [agRecord("ag-0", UUIDS[0]!)];
    const controller = new AbortController();
    let listCalls = 0;
    // Await #1 = initial snapshot, #2 = dispatch-phase per-item recheck, #3 = batch-phase
    // pre-delete recheck. Abort while #3 is still awaiting (worst-case timing).
    const list = vi.fn(async () => {
      listCalls += 1;
      if (listCalls === 3) controller.abort();
      return records;
    });
    const gw = {
      listAgents: list,
      listLocalAgents: list,
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
    const batch = vi
      .spyOn(antigravityAdapter, "deleteNativeBatch")
      .mockResolvedValue(new Map([[UUIDS[0]!, "deleted" as const]]));
    const outcome = await cleanupArchivedSessions(["ag-0"], {
      paseo: {} as PaseoApi,
      gateway: gw,
      signal: controller.signal,
    });
    expect(listCalls).toBe(3);
    expect(controller.signal.aborted).toBe(true);
    expect(batch).not.toHaveBeenCalled();
    expect(gw.deleteAgent).not.toHaveBeenCalled();
    expect(outcome.truncated).toBe(true);
    expect(outcome.results).toEqual([]);
    expect(outcome.remainingIds).toEqual(["ag-0"]);
  });

  test("DSH 文件型清理以 CLEANUP_CONCURRENCY=4 有界并发且 results 严格按输入顺序", async () => {
    records = UUIDS.map((uuid, index) => fileRecord(`dsh-${index}`, "dsh", uuid));
    const ids = records.map((record) => record.id);
    let activeCount = 0;
    let peak = 0;
    deleteProviderSession.mockImplementation(async () => {
      activeCount += 1;
      peak = Math.max(peak, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 25));
      activeCount -= 1;
      return "deleted" as const;
    });
    const outcome = await cleanupArchivedSessions(ids, { paseo, gateway, deleteProviderSession });
    expect(peak).toBe(CLEANUP_CONCURRENCY);
    expect(outcome.results.map((result) => result.agentId)).toEqual(ids);
    expect(outcome.results.every((result) => result.status === "deleted")).toBe(true);
  });

  test("Claude 文件型清理有界并发且 results 严格按输入顺序", async () => {
    records = UUIDS.slice(0, 5).map((uuid, index) => fileRecord(`cl-${index}`, "claude", uuid));
    const ids = records.map((record) => record.id);
    let activeCount = 0;
    let peak = 0;
    deleteProviderSession.mockImplementation(async () => {
      activeCount += 1;
      peak = Math.max(peak, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 25));
      activeCount -= 1;
      return "deleted" as const;
    });
    const outcome = await cleanupArchivedSessions(ids, { paseo, gateway, deleteProviderSession });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(CLEANUP_CONCURRENCY);
    expect(outcome.results.map((result) => result.agentId)).toEqual(ids);
  });

  test("外部 CLI（codex）保持单路串行，绝不并发", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    let activeCount = 0;
    let peak = 0;
    deleteProviderSession.mockImplementation(async () => {
      activeCount += 1;
      peak = Math.max(peak, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeCount -= 1;
      return "deleted" as const;
    });
    await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(peak).toBe(1);
  });

  test("注入的 dshSessions 索引被原样传入 facade（批级复用）", async () => {
    records = [fileRecord("dsh-0", "dsh", UUIDS[0]!), fileRecord("dsh-1", "dsh", UUIDS[1]!)];
    const injected = {
      listSlugs: vi.fn(async () => []),
      listSessionEntries: vi.fn(async () => []),
      listProjcache: vi.fn(async () => []),
    };
    const facade = facadeMock as unknown as Mock;
    facade.mockClear();
    await cleanupArchivedSessions(["dsh-0", "dsh-1"], { paseo, gateway, dshSessions: injected });
    expect(facade).toHaveBeenCalledTimes(2);
    for (const call of facade.mock.calls) {
      expect((call[1] as AdapterDependencies).dshSessions).toBe(injected);
    }
  });

  test("未注入时每批仅构建一次 dshSessions 与 claudeProjects 索引并共享", async () => {
    records = [fileRecord("dsh-0", "dsh", UUIDS[0]!), fileRecord("dsh-1", "dsh", UUIDS[1]!), fileRecord("dsh-2", "dsh", UUIDS[2]!)];
    const facade = facadeMock as unknown as Mock;
    facade.mockClear();
    await cleanupArchivedSessions(["dsh-0", "dsh-1", "dsh-2"], { paseo, gateway });
    const dshIndexes = facade.mock.calls.map((call) => (call[1] as AdapterDependencies).dshSessions);
    const claudeIndexes = facade.mock.calls.map((call) => (call[1] as AdapterDependencies).claudeProjects);
    expect(dshIndexes[0]).toBeDefined();
    expect(dshIndexes[1]).toBe(dshIndexes[0]);
    expect(dshIndexes[2]).toBe(dshIndexes[0]);
    expect(claudeIndexes[1]).toBe(claudeIndexes[0]);
    expect(claudeIndexes[2]).toBe(claudeIndexes[0]);
  });

  test("liveListGuard 健康且无变动时，共享校验把 N 次全量拉取折叠为 1 次", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3"), record("agent-4")];
    let listCalls = 0;
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      listCalls += 1;
      return records;
    });
    const guard: LiveListGuard = { getMutationSeq: () => 0, isHealthy: () => true, maxAgeMs: 2000 };
    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3", "agent-4"], {
      paseo,
      gateway,
      deleteProviderSession,
      liveListGuard: guard,
    });
    // 1 batch-head direct fetch + exactly 1 shared reader fetch; the other 3
    // per-item sharing checks reuse the cache (healthy, seq unchanged, <2s).
    expect(listCalls).toBe(2);
    expect(outcome.results.map((result) => result.agentId)).toEqual([
      "agent-1",
      "agent-2",
      "agent-3",
      "agent-4",
    ]);
  });

  test("liveListGuard 观测不健康时每项重新实拉（fail-closed 不复用）", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    let listCalls = 0;
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      listCalls += 1;
      return records;
    });
    const guard: LiveListGuard = { getMutationSeq: () => 0, isHealthy: () => false };
    await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], {
      paseo,
      gateway,
      deleteProviderSession,
      liveListGuard: guard,
    });
    // batch-head + one real fetch per item (no reuse while unhealthy).
    expect(listCalls).toBe(4);
  });

  test("liveListGuard 序列号递增（新建/打开/更新）必触发重拉", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    let listCalls = 0;
    let seq = 0;
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      listCalls += 1;
      return records;
    });
    deleteProviderSession.mockImplementation(async () => {
      seq += 1; // a sharing-relevant mutation lands after each delete
      return "deleted" as const;
    });
    const guard: LiveListGuard = { getMutationSeq: () => seq, isHealthy: () => true };
    await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], {
      paseo,
      gateway,
      deleteProviderSession,
      liveListGuard: guard,
    });
    // Every mutation invalidates the cache: batch-head + 3 real reader fetches.
    expect(listCalls).toBe(4);
  });

  test("无 liveListGuard 时每次共享校验都实拉（向后兼容）", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3")];
    let listCalls = 0;
    (gateway.listAgents as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      listCalls += 1;
      return records;
    });
    await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3"], {
      paseo,
      gateway,
      deleteProviderSession,
    });
    expect(listCalls).toBe(4);
  });

  test("同步预算截断仍按输入顺序返回 remainingIds（串行外部 CLI 确定性）", async () => {
    records = [record("agent-1"), record("agent-2"), record("agent-3"), record("agent-4")];
    const clock = { current: 0 };
    deleteProviderSession.mockImplementation(async () => {
      clock.current += 10_000;
      return "deleted" as const;
    });
    const outcome = await cleanupArchivedSessions(["agent-1", "agent-2", "agent-3", "agent-4"], {
      paseo,
      gateway,
      deleteProviderSession,
      budgetMs: 25_000,
      now: () => clock.current,
    });
    // item1 -> 10k; item2 pre 10k<25k -> 20k; item3 pre 20k<25k -> 30k;
    // item4 pre 30k>=25k -> stop. remainingIds keep input order.
    expect(outcome.truncated).toBe(true);
    expect(outcome.remainingIds).toEqual(["agent-4"]);
    expect(outcome.results.map((result) => result.agentId)).toEqual(["agent-1", "agent-2", "agent-3"]);
  });

  // ---- Dispatch 51-A G1-07: concurrent / batch deletes re-verify immediately before deleting ----

  test("G1-07: a concurrent dsh delete refuses when the target is unarchived between dispatch and delete", async () => {
    records = [fileRecord("agent-1", "dsh", UUIDS[0]!)];
    let refreshCalls = 0;
    const list = vi.fn(async () => records);
    const gw = {
      listAgents: list,
      listLocalAgents: list,
      refreshAgent: vi.fn(async () => {
        refreshCalls += 1;
        // Main-loop recheck (call 1) sees archived; the spawn-task recheck (call 2) sees unarchived.
        return refreshCalls >= 2 ? { ...records[0]!, archivedAt: null } : records[0]!;
      }),
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
    const outcome = await cleanupArchivedSessions(["agent-1"], {
      paseo: refPaseo,
      gateway: gw,
      deleteProviderSession,
    });
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(gw.deleteAgent).not.toHaveBeenCalled();
    expect(outcome.results[0]!.status).toBe("not_archived");
  });

  test("G1-07: a concurrent dsh delete refuses when a live sharer appears between dispatch and delete", async () => {
    records = [fileRecord("agent-1", "dsh", UUIDS[0]!)];
    let listCalls = 0;
    const list = vi.fn(async () => {
      listCalls += 1;
      // batch-head=call1, main-loop recheck=call2 (no sharer); the spawn-task recheck=call3 sees
      // a new live record sharing the native session.
      if (listCalls >= 3) {
        return [...records, record("sharer", { provider: "dsh", persistence: { provider: "dsh", sessionId: UUIDS[0]! }, archivedAt: null })];
      }
      return records;
    });
    const gw = {
      listAgents: list,
      listLocalAgents: list,
      refreshAgent: vi.fn(async () => records[0]!),
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
    const outcome = await cleanupArchivedSessions(["agent-1"], {
      paseo: refPaseo,
      gateway: gw,
      deleteProviderSession,
    });
    expect(deleteProviderSession).not.toHaveBeenCalled();
    expect(outcome.results[0]!.status).toBe("provider_shared");
  });

  test("G1-07: an Antigravity batch slice re-verifies candidates before the CLI call (unarchived candidate excluded)", async () => {
    records = [agRecord("ag-0", UUIDS[0]!)];
    let refreshCalls = 0;
    const list = vi.fn(async () => records);
    const gw = {
      listAgents: list,
      listLocalAgents: list,
      refreshAgent: vi.fn(async () => {
        refreshCalls += 1;
        return refreshCalls >= 2 ? { ...records[0]!, archivedAt: null } : records[0]!;
      }),
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
    const batch = vi
      .spyOn(antigravityAdapter, "deleteNativeBatch")
      .mockResolvedValue(new Map([[UUIDS[0]!, "deleted" as const]]));
    const outcome = await cleanupArchivedSessions(["ag-0"], { paseo: refPaseo, gateway: gw });
    expect(batch).not.toHaveBeenCalled();
    expect(gw.deleteAgent).not.toHaveBeenCalled();
    expect(outcome.results[0]!.status).toBe("not_archived");
  });

  test("G1-ASC-02: concurrent dsh cleanup refuses target when sharer lands during in-flight full list", async () => {
    records = [fileRecord("dsh-1", "dsh", UUIDS[0]!), fileRecord("dsh-2", "dsh", UUIDS[1]!)];
    let seq = 1;
    const guard = { getMutationSeq: () => seq, isHealthy: () => true };
    const refreshesById = new Map<string, number>();
    let listCalls = 0;
    const list = vi.fn(async () => {
      listCalls += 1;
      // Call 1: batch-head snapshot; Call 2: dsh-1 dispatch recheck (populates seq=1 cache).
      if (listCalls === 3) {
        // Task 1 (dsh-1 spawn recheck, seq=2) stays in flight long enough for
        // Task 2 (dsh-2 spawn recheck, seq=3) to enter reader.read() concurrently.
        const staleSnapshot = records.filter((r) => r.id !== "live-sharer");
        await new Promise((resolve) => setTimeout(resolve, 25));
        return staleSnapshot;
      }
      return [...records];
    });
    const gw = {
      listAgents: list,
      listLocalAgents: list,
      refreshAgent: vi.fn(async (_paseo: unknown, id: string) => {
        const count = (refreshesById.get(id) ?? 0) + 1;
        refreshesById.set(id, count);
        if (id === "dsh-1" && count === 2) {
          // Task 1 spawn recheck: force a fresh fetch (call 3, seq=2) that stalls.
          seq = 2;
        }
        if (id === "dsh-2" && count === 2) {
          // Wait until Task 1's seq=2 fetch is confirmed in flight.
          for (let i = 0; i < 40 && listCalls < 3; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
          // A live sharer claims dsh-2's native session while call 3 is in flight.
          records.push(record("live-sharer", {
            provider: "dsh",
            persistence: { provider: "dsh", sessionId: UUIDS[1]! },
            archivedAt: null,
          }));
          seq = 3;
        }
        return records.find((r) => r.id === id) ?? null;
      }),
      deleteAgent: vi.fn(async (agentId: string) => {
        records = records.filter((candidate) => candidate.id !== agentId);
      }),
      startObservation: vi.fn(() => () => {}),
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoGateway;
    const del = vi.fn(async () => "deleted" as const);
    const outcome = await cleanupArchivedSessions(["dsh-1", "dsh-2"], {
      paseo: refPaseo,
      gateway: gw,
      liveListGuard: guard,
      deleteProviderSession: del,
    });
    expect(list).toHaveBeenCalledTimes(4);
    const byId = new Map(outcome.results.map((result) => [result.agentId, result]));
    expect(byId.get("dsh-2")?.status).toBe("provider_shared");
    expect(del).not.toHaveBeenCalledWith(expect.objectContaining({ id: "dsh-2" }));
  });
});
