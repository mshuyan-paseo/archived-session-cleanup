import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { createPaseoGateway, type GatewayClientConfig, type GatewayDaemonClient } from "./gateway";

/**
 * ASC-02 (dispatch 207-D): observation shutdown must own its SDK lifecycle.
 *
 * These tests drive the REAL `@getpaseo/client` 0.23.0 `createPaseoApi` over a
 * fake daemon client whose agent/event observation handles have delayed or
 * rejecting `release()` implementations. They reproduce the reporter-class
 * stop race: the old gateway handed `abort.signal` to the SDK and aborted it
 * before closing, so the SDK's own abort listener called bare `console.error`
 * with an AggregateError while `dispose()` closed the transport before the
 * release settled.
 */

const SECRET_DETAIL =
  "release failed for alice@example.com Bearer SUPERSECRETTOKEN123 C:\\Users\\private-user\\paseo\\owner.sock";

const flush = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

interface ReleasePlan {
  /** Delay before the release settles. */
  delayMs: number;
  /** Optional deterministic hold awaited after the delay, before settlement. */
  hold?: Promise<void>;
  /** When set, the release rejects with this error after the delay. */
  error?: Error;
}

interface FakeSdkDaemon {
  daemon: Record<string, unknown>;
  events: string[];
  releaseCalls: () => number;
  releaseSettled: () => number;
  closeSawReleased: () => number;
  closeCalls: () => number;
}

function makeSdkDaemon(agentsPlan: ReleasePlan, eventsPlan: ReleasePlan): FakeSdkDaemon {
  const events: string[] = [];
  let releaseCalls = 0;
  let releaseSettled = 0;
  let closeSawReleased = -1;
  let closeCalls = 0;

  const makeRelease = (label: string, plan: ReleasePlan, onClosed: () => void) =>
    vi.fn(async () => {
      releaseCalls += 1;
      events.push(`${label}:release-start`);
      try {
        await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
        if (plan.hold) await plan.hold;
        releaseSettled += 1;
        events.push(`${label}:release-settled`);
        if (plan.error) throw plan.error;
      } finally {
        // 0.23.0 OwnedSubscription.closed never rejects; it settles after the
        // teardown attempt, even when release() rejected.
        onClosed();
      }
    });

  const closedSignal = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  };
  const agentsClosed = closedSignal();
  const agentsHandle = {
    subscriptionId: "sub-agents",
    ready: Promise.resolve({
      requestId: "req-1",
      subscriptionId: "sub-agents",
      entries: [],
      pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    }),
    subscribe: vi.fn(() => () => {}),
    closed: agentsClosed.promise,
    release: makeRelease("agents", agentsPlan, agentsClosed.resolve),
  };
  const eventsClosed = closedSignal();
  const eventsHandle = {
    subscribe: vi.fn(() => () => {}),
    closed: eventsClosed.promise,
    release: makeRelease("events", eventsPlan, eventsClosed.resolve),
  };

  const daemon: Record<string, unknown> = {
    isConnected: false,
    connect: vi.fn(async () => {
      daemon.isConnected = true;
      events.push("connect");
    }),
    close: vi.fn(async () => {
      closeCalls += 1;
      closeSawReleased = releaseSettled;
      events.push("close");
      daemon.isConnected = false;
    }),
    subscribe: vi.fn(() => () => {}),
    deleteAgent: vi.fn(async (_agentId: string) => {}),
    observeAgents: vi.fn(() => agentsHandle),
    observeEvents: vi.fn(() => eventsHandle),
    getLastServerInfoMessage: vi.fn(() => null),
  };

  return {
    daemon,
    events,
    releaseCalls: () => releaseCalls,
    releaseSettled: () => releaseSettled,
    closeSawReleased: () => closeSawReleased,
    closeCalls: () => closeCalls,
  };
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-gateway-lifecycle-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const callbacks = () => ({
  onSnapshot: vi.fn(),
  onUpdate: vi.fn(),
  onDeleted: vi.fn(),
  onError: vi.fn(),
});

describe("ASC-02: observation shutdown owns SDK disposal (release -> close)", () => {
  test("stop() and dispose() are awaitable and wait for delayed handle.release settlement before closing", async () => {
    let openReleaseGate!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      openReleaseGate = resolve;
    });
    const fixture = makeSdkDaemon({ delayMs: 0, hold: releaseGate }, { delayMs: 0, hold: releaseGate });
    const clientConfigs: GatewayClientConfig[] = [];
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: (_address, config) => {
        clientConfigs.push(config);
        return fixture.daemon as unknown as GatewayDaemonClient;
      },
      logger: { warn: () => {}, info: () => {} },
    });
    const stop = gateway.startObservation(callbacks());
    await flush();
    expect(fixture.releaseCalls()).toBe(0);
    // The managed client is constructed with the shared sanitized SDK logger.
    expect(clientConfigs[0]?.logger).toBeDefined();
    expect(typeof clientConfigs[0]?.logger?.error).toBe("function");

    let stopSettled = false;
    const stopPromise = Promise.resolve(stop()).then(() => {
      stopSettled = true;
    });
    let disposeSettled = false;
    const disposePromise = gateway.dispose().then(() => {
      disposeSettled = true;
    });

    // While release is still in flight neither stop nor dispose may settle,
    // and the transport must NOT be closed yet.
    await flush();
    expect(stopSettled).toBe(false);
    expect(disposeSettled).toBe(false);
    expect(fixture.closeCalls()).toBe(0);
    expect(fixture.releaseCalls()).toBeGreaterThan(0);

    openReleaseGate();
    await Promise.all([stopPromise, disposePromise]);
    expect(stopSettled).toBe(true);
    expect(disposeSettled).toBe(true);
    expect(fixture.releaseSettled()).toBe(fixture.releaseCalls());
    expect(fixture.closeCalls()).toBe(1);
    // close() observed every handle release already settled.
    expect(fixture.closeSawReleased()).toBe(fixture.releaseCalls());
    const closeIndex = fixture.events.indexOf("close");
    expect(closeIndex).toBeGreaterThan(-1);
    for (const label of ["agents", "events"]) {
      const settledIndex = fixture.events.lastIndexOf(`${label}:release-settled`);
      expect(settledIndex).toBeGreaterThan(-1);
      expect(settledIndex).toBeLessThan(closeIndex);
    }
  });

  test("a rejecting handle.release is swallowed as one sanitized warning: no bare console.error/AggregateError, close still after settlement", async () => {
    const fixture = makeSdkDaemon(
      { delayMs: 20, error: new Error(`agents ${SECRET_DETAIL}`) },
      { delayMs: 20, error: new Error(`events ${SECRET_DETAIL}`) },
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings: string[] = [];
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => fixture.daemon as unknown as GatewayDaemonClient,
      logger: {
        warn: (...args: unknown[]) => {
          warnings.push(args.map((arg) => String(arg)).join(" "));
        },
        info: () => {},
      },
    });
    gateway.startObservation(callbacks());
    await flush();

    await gateway.dispose();
    // Give any stray deferred SDK rejection a chance to surface in old code.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flush();
    // Wait until every release attempt has settled for a fair red/green comparison.
    const deadline = Date.now() + 1_500;
    while (fixture.releaseSettled() < fixture.releaseCalls() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(consoleError).not.toHaveBeenCalled();
    expect(fixture.releaseSettled()).toBe(fixture.releaseCalls());
    expect(fixture.releaseCalls()).toBeGreaterThanOrEqual(2);
    expect(fixture.closeCalls()).toBe(1);
    expect(fixture.closeSawReleased()).toBe(fixture.releaseCalls());

    // At most one redacted, length-capped single-line warning from the gateway.
    expect(warnings.length).toBe(1);
    expect(typeof warnings[0]).toBe("string");
    expect(warnings[0]).toMatch(/observation API cleanup failed/i);
    expect(warnings[0]).not.toContain("\n");
    expect(warnings[0]).not.toContain("alice@example.com");
    expect(warnings[0]).not.toContain("SUPERSECRETTOKEN123");
    expect(warnings[0]).not.toContain("private-user");
    expect(warnings[0]).not.toContain("AggregateError");
    expect(warnings[0]!.length).toBeLessThanOrEqual(500);
  });

  test("the managed connection injects the shared sanitized SDK logger and resets it when a healthy connect is established", async () => {
    const fixture = makeSdkDaemon({ delayMs: 0 }, { delayMs: 0 });
    let firstError = true;
    const debug = vi.fn();
    const log = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const agentId = "4f3c1a2e-9b7d-4c1e-8f00-123456789abc";
    // Fail the first connect, then succeed: reset() must fire on the healthy connect.
    (fixture.daemon.connect as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async () => {
        firstError = false;
        throw new Error("daemon offline");
      })
      .mockImplementation(async () => {
        fixture.daemon.isConnected = true;
      });
    const clientConfigs: GatewayClientConfig[] = [];
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: (_address, config) => {
        clientConfigs.push(config);
        return fixture.daemon as unknown as GatewayDaemonClient;
      },
      logger: { warn: () => {}, info: () => {} },
    });
    expect(firstError).toBe(true);

    await expect(gateway.deleteAgent(agentId)).rejects.toThrow("daemon offline");
    expect(clientConfigs.length).toBe(1);
    const sdkLogger = clientConfigs[0]?.logger;
    expect(sdkLogger).toBeDefined();
    // Structural drop-in for @getpaseo/client's Logger plus the shared reset/stats hooks.
    for (const method of ["debug", "info", "warn", "error", "reset", "stats"] as const) {
      expect(typeof sdkLogger?.[method]).toBe("function");
    }
    const resetSpy = vi.spyOn(sdkLogger!, "reset");
    const capturedLines: string[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      capturedLines.push(args.map((arg) => String(arg)).join(" "));
    });
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      capturedLines.push(args.map((arg) => String(arg)).join(" "));
    });
    // The SDK's own logger object is the sanitized funnel: secrets/emails/paths never leak.
    sdkLogger!.error(
      {
        err: new Error(`dial failed alice@example.com Bearer SUPERSECRETTOKEN123 at C:\\Users\\private-user\\secret`),
        authorization: "Bearer SUPERSECRETTOKEN123",
      },
      "Paseo connection diagnostic",
    );
    expect(capturedLines.length).toBe(1);
    expect(capturedLines[0]).toContain("[sdk:error]");
    expect(capturedLines[0]).not.toContain("alice@example.com");
    expect(capturedLines[0]).not.toContain("SUPERSECRETTOKEN123");
    expect(capturedLines[0]).not.toContain("private-user");
    expect(capturedLines[0]).not.toContain("\n");
    expect(log.error).not.toHaveBeenCalled();

    // Healthy connect after the failure: reset clears the throttle table so the
    // next failure logs as a first occurrence again.
    await gateway.deleteAgent(agentId);
    expect(resetSpy).toHaveBeenCalled();
    await gateway.dispose();
    expect(consoleError).toHaveBeenCalledTimes(1); // only our deliberate diagnostic above
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  test("a directly rejecting API dispose is reduced to one redacted warning before close (secrets never logged)", async () => {
    const fixture = makeSdkDaemon({ delayMs: 0 }, { delayMs: 0 });
    const warnings: string[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let settledAt = 0;
    let closeSeenReleased = false;
    const subscription = { release: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const api = {
      agents: {
        list: vi.fn(async () => ({
          requestId: "req-1",
          subscriptionId: "sub-1",
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription,
        })),
      },
      observeEvents: vi.fn(() => ({ release: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) })),
      dispose: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        settledAt = Date.now();
        throw new Error(`observation release failed for ${SECRET_DETAIL}`);
      }),
    };
    (fixture.daemon.close as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      closeSeenReleased = settledAt > 0;
      fixture.daemon.isConnected = false;
    });
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => fixture.daemon as unknown as GatewayDaemonClient,
      createApi: () => api as unknown as PaseoApi,
      logger: {
        warn: (...args: unknown[]) => warnings.push(args.map((arg) => String(arg)).join(" ")),
        info: () => {},
      },
    });
    gateway.startObservation(callbacks());
    await flush();
    await gateway.dispose();

    expect(consoleError).not.toHaveBeenCalled();
    expect(settledAt).toBeGreaterThan(0);
    expect(closeSeenReleased).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("observation API cleanup failed");
    expect(warnings[0]).toContain("<EMAIL>");
    expect(warnings[0]).not.toContain("alice@example.com");
    expect(warnings[0]).not.toContain("SUPERSECRETTOKEN123");
    expect(warnings[0]).not.toContain("private-user");
    expect(warnings[0]).not.toContain("\n");
    expect(warnings[0]!.length).toBeLessThanOrEqual(500);
  });

  test("a wedged observation dispose is bounded by the shutdown timeout, then close proceeds", async () => {
    const fixture = makeSdkDaemon({ delayMs: 0 }, { delayMs: 0 });
    const warnings: string[] = [];
    const api = {
      agents: {
        list: vi.fn(async () => ({
          requestId: "req-1",
          subscriptionId: "sub-1",
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: { release: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) },
        })),
      },
      observeEvents: vi.fn(() => ({ release: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) })),
      dispose: vi.fn(() => new Promise<void>(() => {})),
    };
    const gateway = createPaseoGateway({
      paseoHome: home,
      createDaemonClient: () => fixture.daemon as unknown as GatewayDaemonClient,
      createApi: () => api as unknown as PaseoApi,
      logger: {
        warn: (...args: unknown[]) => warnings.push(args.map((arg) => String(arg)).join(" ")),
        info: () => {},
      },
      observationShutdownTimeoutMs: 30,
    });
    gateway.startObservation(callbacks());
    await flush();
    const startedAt = Date.now();
    await gateway.dispose();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(20);
    expect(elapsed).toBeLessThan(2_000);
    expect(fixture.closeCalls()).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("timed out after 30ms");
    expect(warnings[0]).not.toContain("\n");
  });
});
