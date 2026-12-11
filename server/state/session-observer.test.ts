import { describe, expect, test, vi } from "vitest";

import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";

import type { PaseoAgentRecord } from "../paseo/gateway";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "./pending-native-cleanup-store";
import { createSessionObserver } from "./session-observer";

/** Task G module 3: pure in-memory observation with bounded residual enqueue. */

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "dsh", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    ...overrides,
  };
}

function makeStoreStub() {
  const items = new Map<string, PendingNativeCleanupItem>();
  const store: PendingNativeCleanupStore = {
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
  return { store, items };
}

function hookAgent(id: string, overrides: Partial<PluginHookAgent> = {}): PluginHookAgent {
  return {
    id,
    workspaceId: "ws-1",
    parentAgentId: null,
    provider: "dsh",
    cwd: "C:\\project",
    title: null,
    background: false,
    metadata: {},
    ...overrides,
  };
}

function openRequest(agentId: string, overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    agentId,
    workspaceId: "ws-1",
    provider: "dsh",
    cwd: "C:\\project",
    reason: "resume",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  } as PluginSessionOpenRequest;
}

describe("in-memory index updates", () => {
  test("snapshot and update extract native ids through the registry", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("a1"),
      record("a2", {
        provider: "dsh-managed",
        persistence: {
          provider: "dsh-managed",
          sessionId: "paseo-side",
          nativeHandle: 'plugin:{"version":1,"data":{"sessionId":"wrapped-id"}}',
        },
      }),
    ]);
    expect(observer.get("a1")).toMatchObject({ agentId: "a1", nativeSessionId: "native-a1" });
    expect(observer.get("a2")).toMatchObject({ nativeSessionId: "wrapped-id" });

    observer.applyUpdate(record("a1", { archivedAt: "2026-11-01T00:00:00.000Z" }));
    expect(observer.get("a1")!.archivedAt).toBe("2026-11-01T00:00:00.000Z");
  });

  test("create/open hooks register agents before subscription events arrive", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.noteCreated(hookAgent("new-agent"));
    expect(observer.get("new-agent")).toMatchObject({
      agentId: "new-agent",
      provider: "dsh",
      nativeSessionId: null,
      archivedAt: null,
    });
    observer.noteOpened(openRequest("new-agent"));
    expect(observer.get("new-agent")).toBeTruthy();
  });

  test("partial hook payloads never erase a known native id or archived state", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applyUpdate(record("a1", { archivedAt: "2026-11-01T00:00:00.000Z" }));
    observer.noteOpened(openRequest("a1"));
    expect(observer.get("a1")).toMatchObject({
      nativeSessionId: "native-a1",
      archivedAt: "2026-11-01T00:00:00.000Z",
    });
    observer.applyUpdate(record("a1", { persistence: null }));
    expect(observer.get("a1")!.nativeSessionId).toBe("native-a1");
  });

  test("IRON RULE: snapshots, updates and hooks perform zero disk I/O", () => {
    const { store } = makeStoreStub();
    // Any mutation attempt fails the test loudly.
    store.add = vi.fn(async () => {
      throw new Error("disk write during observation");
    });
    store.remove = vi.fn(async () => {
      throw new Error("disk write during observation");
    });
    store.setError = vi.fn(async () => {
      throw new Error("disk write during observation");
    });
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("a1"), record("a2")]);
    observer.applyUpdate(record("a3"));
    observer.noteCreated(hookAgent("a4"));
    observer.noteOpened(openRequest("a5"));
    expect(store.add).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.setError).not.toHaveBeenCalled();
    expect(store.load).not.toHaveBeenCalled();
  });
});

describe("deletion handling", () => {
  test("an external deletion enqueues the residual with real metadata", async () => {
    const { store, items } = makeStoreStub();
    const observer = createSessionObserver({
      pendingStore: store,
      now: () => new Date("2026-11-07T00:00:00.000Z"),
    });
    observer.applySnapshot([record("gone")]);
    await observer.handleDeletion("gone");

    expect(observer.get("gone")).toBeUndefined();
    expect(items.get("gone")).toEqual({
      agentId: "gone",
      provider: "dsh",
      nativeSessionId: "native-gone",
      cwd: "C:\\project",
      detectedAt: "2026-11-07T00:00:00.000Z",
      lastError: null,
    });
  });

  test("duplicate deletion events enqueue only once", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("gone")]);
    await observer.handleDeletion("gone");
    await observer.handleDeletion("gone");
    expect(store.add).toHaveBeenCalledTimes(1);
  });

  test("unknown agents and agents without a native id never enqueue", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    await observer.handleDeletion("never-seen");
    observer.applySnapshot([record("no-native", { persistence: null })]);
    await observer.handleDeletion("no-native");
    expect(store.add).not.toHaveBeenCalled();
  });

  test("providers without hardDelete support never enqueue", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({
      pendingStore: store,
      getAdapter: () => null,
    });
    observer.applySnapshot([record("gone", { provider: "unknown-provider" })]);
    await observer.handleDeletion("gone");
    expect(store.add).not.toHaveBeenCalled();
  });

  test("LAYER 1: a native session shared with another live session never enqueues", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("gone", { persistence: { provider: "dsh", sessionId: "shared-native" } }),
      record("sharer", { persistence: { provider: "dsh", sessionId: "shared-native" } }),
    ]);
    await observer.handleDeletion("gone");
    expect(store.add).not.toHaveBeenCalled();
    expect(observer.get("sharer")).toBeTruthy();
  });

  test("LAYER 1: provider aliases (dsh/dsh-managed) share one namespace", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("gone", { persistence: { provider: "dsh", sessionId: "shared-native" } }),
      record("sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: "shared-native" },
      }),
    ]);
    await observer.handleDeletion("gone");
    expect(store.add).not.toHaveBeenCalled();
  });

  test("different provider families with the same raw id are NOT shared", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("gone", { persistence: { provider: "dsh", sessionId: "same-id" } }),
      record("other-family", {
        provider: "codex",
        persistence: { provider: "codex", sessionId: "same-id" },
      }),
    ]);
    await observer.handleDeletion("gone");
    expect(store.add).toHaveBeenCalledTimes(1);
  });

  test("suppression consumes the plugin's own deletion echo without enqueue", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("own-cleanup")]);
    observer.suppressAgentDeletion("own-cleanup");
    await observer.handleDeletion("own-cleanup");
    expect(store.add).not.toHaveBeenCalled();
    expect(observer.get("own-cleanup")).toBeUndefined();

    // A later unrelated deletion of the same id (no suppression left) behaves
    // normally: the index no longer knows it, so nothing is enqueued.
    await observer.handleDeletion("own-cleanup");
    expect(store.add).not.toHaveBeenCalled();
  });

  test("suppression only protects the registered id", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("a"), record("b")]);
    observer.suppressAgentDeletion("a");
    await observer.handleDeletion("b");
    expect(store.add).toHaveBeenCalledTimes(1);
    expect((store.add as ReturnType<typeof vi.fn>).mock.calls[0]![0].agentId).toBe("b");
  });
});

describe("resurrection dequeue", () => {
  test("a queued agent reappearing in a snapshot is removed from the queue", async () => {
    const { store, items } = makeStoreStub();
    items.set("revived", {
      agentId: "revived",
      provider: "dsh",
      nativeSessionId: "native-revived",
      cwd: "C:\\project",
      detectedAt: "2026-11-06T00:00:00.000Z",
      lastError: null,
    });
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("revived")]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.remove).toHaveBeenCalledWith("revived");
    expect(items.has("revived")).toBe(false);
  });

  test("a queued agent reappearing via update or open hook is dequeued too", async () => {
    const { store, items } = makeStoreStub();
    items.set("revived", {
      agentId: "revived",
      provider: "dsh",
      nativeSessionId: "native-revived",
      cwd: "C:\\project",
      detectedAt: "2026-11-06T00:00:00.000Z",
      lastError: null,
    });
    const observer = createSessionObserver({ pendingStore: store });
    observer.applyUpdate(record("revived"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(items.has("revived")).toBe(false);

    items.set("revived", {
      agentId: "revived",
      provider: "dsh",
      nativeSessionId: "native-revived",
      cwd: "C:\\project",
      detectedAt: "2026-11-06T00:00:00.000Z",
      lastError: null,
    });
    observer.noteOpened(openRequest("revived"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(items.has("revived")).toBe(false);
  });

  test("agents NOT in the queue never trigger a dequeue write", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("a1")]);
    observer.applyUpdate(record("a2"));
    observer.noteCreated(hookAgent("a3"));
    expect(store.remove).not.toHaveBeenCalled();
  });
});

describe("snapshot pruning (memory only, P2)", () => {
  test("a reconnect snapshot removes stale entries from the index", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("a1"), record("a2")]);
    observer.applySnapshot([record("a2")]);
    expect(observer.get("a1")).toBeUndefined();
    expect(observer.entries().map((entry) => entry.agentId)).toEqual(["a2"]);
  });

  test("pruning NEVER writes the pending queue or treats absence as deletion", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("gone"), record("stay")]);
    observer.applySnapshot([record("stay")]);
    expect(store.add).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.setError).not.toHaveBeenCalled();
  });

  test("a pruned zombie no longer false-positives the layer-1 sharing check", async () => {
    const { store, items } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    // Both sessions share one native id; "ghost" disappears externally while
    // the plugin was disconnected (no deletion event ever arrives).
    observer.applySnapshot([
      record("ghost", { persistence: { provider: "dsh", sessionId: "shared-native" } }),
      record("live", { persistence: { provider: "dsh", sessionId: "shared-native" } }),
    ]);
    observer.applySnapshot([
      record("live", { persistence: { provider: "dsh", sessionId: "shared-native" } }),
    ]);
    // The genuine external deletion of "live" must now enqueue: the zombie
    // sharer is gone from the index.
    await observer.handleDeletion("live");
    expect(items.has("live")).toBe(true);
  });

  test("an empty snapshot clears the whole index without any queue write", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("a1"), record("a2")]);
    observer.applySnapshot([]);
    expect(observer.entries()).toEqual([]);
    expect(store.add).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });
});

describe("suppression rollback", () => {
  test("unsuppressAgentDeletion lets a later genuine external deletion enqueue", async () => {
    const { store, items } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("agent-1")]);
    observer.suppressAgentDeletion("agent-1");
    // The plugin's own deleteAgent FAILED; the service rolls the marker back.
    observer.unsuppressAgentDeletion("agent-1");
    await observer.handleDeletion("agent-1");
    expect(items.has("agent-1")).toBe(true);
  });

  test("unsuppress of an unknown id is a harmless no-op", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.unsuppressAgentDeletion("never-registered");
    observer.applySnapshot([record("a1")]);
    await observer.handleDeletion("a1");
    expect(store.add).toHaveBeenCalledTimes(1);
  });
});

describe("startup reconciliation (reconcileResurrected)", () => {
  test("dequeues a session observed BEFORE the queue load finished", async () => {
    // Simulate the startup race: the queue's in-memory map is empty until
    // load() completes, so the snapshot's resurrection check sees nothing.
    const items = new Map<string, PendingNativeCleanupItem>();
    items.set("revived", {
      agentId: "revived",
      provider: "dsh",
      nativeSessionId: "native-revived",
      cwd: "C:\\project",
      detectedAt: "2026-11-06T00:00:00.000Z",
      lastError: null,
    });
    let loaded = false;
    const store: PendingNativeCleanupStore = {
      filePath: "synthetic-queue.json",
      load: vi.fn(async () => {
        loaded = true;
      }),
      list: () => (loaded ? [...items.values()] : []),
      get: (agentId) => (loaded ? items.get(agentId) : undefined),
      add: vi.fn(async (item: PendingNativeCleanupItem) => {
        items.set(item.agentId, item);
      }),
      remove: vi.fn(async (agentId: string) => items.delete(agentId)),
      setError: vi.fn(async () => {}),
    };
    const observer = createSessionObserver({ pendingStore: store });
    // Snapshot arrives first: get() still reports nothing, no dequeue yet.
    observer.applySnapshot([record("revived"), record("other")]);
    expect(store.remove).not.toHaveBeenCalled();
    // Then the queue load finishes and the startup reconciliation runs.
    await store.load();
    await observer.reconcileResurrected();
    expect(store.remove).toHaveBeenCalledWith("revived");
    expect(items.has("revived")).toBe(false);
    expect(items.has("other")).toBe(false);
  });

  test("zero disk I/O when nothing indexed is queued", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([record("a1"), record("a2")]);
    await observer.reconcileResurrected();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.add).not.toHaveBeenCalled();
  });
});

describe("archive transition dispatch (task K)", () => {
  const ARCHIVED_AT = "2026-12-09T10:59:57.000Z";

  test("an indexed unarchived agent becoming archived fires onArchived once", () => {
    const { store } = makeStoreStub();
    const onArchived = vi.fn();
    const observer = createSessionObserver({ pendingStore: store, onArchived });
    observer.applySnapshot([record("parent")]);
    expect(onArchived).not.toHaveBeenCalled();
    observer.applyUpdate(record("parent", { archivedAt: ARCHIVED_AT }));
    expect(onArchived).toHaveBeenCalledTimes(1);
    expect(onArchived).toHaveBeenCalledWith("parent");
    // A repeated archived update is not a new transition.
    observer.applyUpdate(record("parent", { archivedAt: ARCHIVED_AT }));
    expect(onArchived).toHaveBeenCalledTimes(1);
  });

  test("a reconnect snapshot showing the archive transition also fires", () => {
    const { store } = makeStoreStub();
    const onArchived = vi.fn();
    const observer = createSessionObserver({ pendingStore: store, onArchived });
    observer.applyUpdate(record("parent"));
    observer.applySnapshot([record("parent", { archivedAt: ARCHIVED_AT })]);
    expect(onArchived).toHaveBeenCalledWith("parent");
  });

  test("initial snapshots never fire (no prior state to transition from)", () => {
    const { store } = makeStoreStub();
    const onArchived = vi.fn();
    const observer = createSessionObserver({ pendingStore: store, onArchived });
    observer.applySnapshot([record("already-archived", { archivedAt: ARCHIVED_AT })]);
    expect(onArchived).not.toHaveBeenCalled();
  });

  test("unarchive transitions and hook registrations never fire", () => {
    const { store } = makeStoreStub();
    const onArchived = vi.fn();
    const observer = createSessionObserver({ pendingStore: store, onArchived });
    observer.applyUpdate(record("parent", { archivedAt: ARCHIVED_AT }));
    observer.applyUpdate(record("parent")); // unarchive: not an archive event
    observer.noteCreated(hookAgent("fresh"));
    observer.noteOpened(openRequest("fresh"));
    expect(onArchived).not.toHaveBeenCalled();
  });

  test("the dispatch stays memory-only: no queue writes are triggered", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store, onArchived: () => {} });
    observer.applySnapshot([record("parent")]);
    observer.applyUpdate(record("parent", { archivedAt: ARCHIVED_AT }));
    expect(store.add).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.setError).not.toHaveBeenCalled();
  });
});

describe("LAYER 1 cross-form session- sharing protection (F2 / G2-B)", () => {
  const uuid = "11111111-2222-3333-4444-555555555555";

  test("a bare-uuid deletion is not enqueued while a session- prefixed live holder exists", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("gone", { persistence: { provider: "dsh", sessionId: uuid } }),
      record("sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: `session-${uuid}` },
      }),
    ]);
    await observer.handleDeletion("gone");
    expect(store.add).not.toHaveBeenCalled();
  });

  test("a session- prefixed deletion is not enqueued while a bare-uuid live holder exists", async () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("gone", { persistence: { provider: "dsh", sessionId: `session-${uuid}` } }),
      record("sharer", { persistence: { provider: "dsh", sessionId: uuid } }),
    ]);
    await observer.handleDeletion("gone");
    expect(store.add).not.toHaveBeenCalled();
  });

  test("a different session across spellings still enqueues", async () => {
    const { store, items } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    const other = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    observer.applySnapshot([
      record("gone", { persistence: { provider: "dsh", sessionId: uuid } }),
      record("other", { persistence: { provider: "dsh", sessionId: `session-${other}` } }),
    ]);
    await observer.handleDeletion("gone");
    expect(items.has("gone")).toBe(true);
  });

  test("isNativeSessionShared normalizes both spellings symmetrically", () => {
    const { store } = makeStoreStub();
    const observer = createSessionObserver({ pendingStore: store });
    observer.applySnapshot([
      record("holder", { persistence: { provider: "dsh", sessionId: `session-${uuid}` } }),
    ]);
    expect(observer.isNativeSessionShared("dsh", uuid, "gone")).toBe(true);
    expect(observer.isNativeSessionShared("dsh", `session-${uuid}`, "gone")).toBe(true);
    expect(observer.isNativeSessionShared("dsh", uuid, "holder")).toBe(false);
  });
});