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