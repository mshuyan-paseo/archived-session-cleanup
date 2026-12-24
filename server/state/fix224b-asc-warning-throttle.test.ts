/**
 * Dispatch 224-B / ASC-03: resurrection dequeue persistence failures are warned per
 * (session, generation): the first failure immediately, then at most one heartbeat per
 * 60 seconds carrying the suppressed count; success or a newer generation resets.
 * The throttle key table is bounded.
 */
import { describe, expect, test, vi } from "vitest";

import type { PaseoAgentRecord } from "../paseo/gateway";
import type {
  PendingNativeCleanupItem,
  PendingNativeCleanupStore,
} from "./pending-native-cleanup-store";
import { createSessionObserver } from "./session-observer";
import { createGenerationWarningThrottle } from "./warning-throttle";

const BASE = Date.parse("2026-12-24T00:00:00.000Z");

function record(id: string): PaseoAgentRecord {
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
    waitingOn: null,
    backgroundWork: null,
  };
}

function item(agentId: string, nativeSessionId = `native-${agentId}`, detectedAt = "2026-12-24T00:00:00.000Z"): PendingNativeCleanupItem {
  return {
    agentId,
    provider: "dsh",
    nativeSessionId,
    cwd: "C:\\project",
    detectedAt,
    lastError: null,
  };
}

function makeStoreStub() {
  const items = new Map<string, PendingNativeCleanupItem>();
  const store: PendingNativeCleanupStore = {
    filePath: "synthetic-queue.json",
    load: vi.fn(async () => {}),
    list: () => [...items.values()],
    get: (agentId) => items.get(agentId),
    add: vi.fn(async (entry: PendingNativeCleanupItem) => {
      items.set(entry.agentId, entry);
    }),
    remove: vi.fn(async (agentId: string) => items.delete(agentId)),
    setError: vi.fn(async () => {}),
  };
  return { store, items };
}

function textOf(call: unknown[]): string {
  return call.map((arg) => String(arg)).join(" ");
}

describe("ASC-03 224-B: resurrection dequeue warning throttle", () => {
  test("intervalMs: 0 never suppresses a repeated failure, even within the same millisecond", () => {
    const throttle = createGenerationWarningThrottle({ intervalMs: 0 });
    const expected = item("zero-window");
    expect(throttle.record("zero-window", expected, 1_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 1 });
    expect(throttle.record("zero-window", expected, 1_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 2 });
    expect(throttle.record("zero-window", expected, 1_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 3 });
    // A later millisecond also emits immediately for the zero-width window.
    expect(throttle.record("zero-window", expected, 1_001)).toEqual({ emit: true, suppressedSinceLast: 0, total: 4 });
  });

  test("persistent persistence failure warns immediately, then at most once per 60s with the suppressed count", async () => {
    let clock = BASE;
    const { store, items } = makeStoreStub();
    items.set("revived", item("revived"));
    store.remove = vi.fn(async () => {
      throw new Error("EACCES: persistence blocked");
    });
    const warn = vi.fn();
    const observer = createSessionObserver({
      pendingStore: store,
      logger: { warn },
      now: () => new Date(clock),
    });
    for (const offset of [0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 120_000]) {
      clock = BASE + offset;
      observer.applyUpdate(record("revived"));
      await observer.flushResurrectionDequeues();
    }
    expect(store.remove).toHaveBeenCalledTimes(9);
    expect(items.has("revived")).toBe(true);
    expect(warn).toHaveBeenCalledTimes(3);
    const first = textOf(warn.mock.calls[0]!);
    expect(first).toContain("resurrection dequeue failed");
    expect(first).toContain("EACCES");
    expect(first).not.toContain("throttled");
    const second = textOf(warn.mock.calls[1]!);
    expect(second).toContain("resurrection dequeue failed");
    expect(second).toContain("[throttled: 5 suppressed, total 7]");
    const third = textOf(warn.mock.calls[2]!);
    expect(third).toContain("[throttled: 1 suppressed, total 9]");
  });

  test("success resets the streak so a later failure warns immediately again", async () => {
    let clock = BASE;
    const { store, items } = makeStoreStub();
    items.set("revived", item("revived"));
    let mode: "fail" | "ok" = "fail";
    store.remove = vi.fn(async (agentId: string) => {
      if (mode === "fail") throw new Error("EACCES: persistence blocked");
      return items.delete(agentId);
    });
    const warn = vi.fn();
    const observer = createSessionObserver({
      pendingStore: store,
      logger: { warn },
      now: () => new Date(clock),
    });
    clock = BASE;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(warn).toHaveBeenCalledTimes(1);
    // Still failing within the window: suppressed.
    clock = BASE + 1_000;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(warn).toHaveBeenCalledTimes(1);
    // Persistence recovers: the dequeue succeeds and resets the state for this generation.
    mode = "ok";
    clock = BASE + 2_000;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(items.has("revived")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    // Same session fails again well inside the original 60s window: immediate first warning.
    items.set("revived", item("revived"));
    mode = "fail";
    clock = BASE + 3_000;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(textOf(warn.mock.calls[1]!)).not.toContain("throttled");
  });

  test("a newer generation of the same session warns immediately instead of inheriting the old throttle", async () => {
    let clock = BASE;
    const { store, items } = makeStoreStub();
    items.set("revived", item("revived", "native-gen-1", "2026-12-24T00:00:01.000Z"));
    store.remove = vi.fn(async () => {
      throw new Error("EACCES: persistence blocked");
    });
    const warn = vi.fn();
    const observer = createSessionObserver({
      pendingStore: store,
      logger: { warn },
      now: () => new Date(clock),
    });
    clock = BASE;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(warn).toHaveBeenCalledTimes(1);
    // Same generation within window: suppressed.
    clock = BASE + 1_000;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(warn).toHaveBeenCalledTimes(1);
    // A newer queued generation arrives for the same session: first warning for it is immediate.
    items.set("revived", item("revived", "native-gen-2", "2026-12-24T00:00:02.000Z"));
    clock = BASE + 2_000;
    observer.applyUpdate(record("revived"));
    await observer.flushResurrectionDequeues();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(textOf(warn.mock.calls[1]!)).not.toContain("throttled");
  });

  test("the throttle key table is bounded: the oldest session is evicted while recent sessions stay throttled", async () => {
    let clock = BASE;
    const { store, items } = makeStoreStub();
    const count = 70;
    for (let index = 0; index < count; index += 1) items.set(`agent-${index}`, item(`agent-${index}`));
    store.remove = vi.fn(async () => {
      throw new Error("EACCES: persistence blocked");
    });
    const warn = vi.fn();
    const observer = createSessionObserver({
      pendingStore: store,
      logger: { warn },
      now: () => new Date(clock),
    });
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (let index = 0; index < count; index += 1) {
      observer.applyUpdate(record(`agent-${index}`));
      await settle();
    }
    expect(warn).toHaveBeenCalledTimes(count);
    clock = BASE + 1_000;
    // The oldest key was evicted from the bounded LRU, so it logs as a fresh first failure.
    observer.applyUpdate(record("agent-0"));
    await settle();
    expect(warn).toHaveBeenCalledTimes(count + 1);
    // The most recent key is still tracked and stays suppressed inside the window.
    observer.applyUpdate(record(`agent-${count - 1}`));
    await settle();
    expect(warn).toHaveBeenCalledTimes(count + 1);
  });
});
