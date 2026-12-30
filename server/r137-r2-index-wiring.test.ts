/**
 * R137 r2 / R137-4 + R137-5 + R137-3 server wiring (red-first):
 * These tests execute the REAL `index.server.ts` contribute() composition
 * root, with only the Paseo gateway network boundary and the convergence
 * timer helper replaced by controllable doubles.
 *
 *  - R137-4 (mutation M2b): a seeded durable interrupted intent must reach
 *    OperationManager through the real startup recovery IIFE and appear on
 *    op.status as a read-only reconciled interrupted snapshot.
 *  - R137-5 (mutation M3c): settling a real op must call the production
 *    onOperationSettled trigger (one extra convergence notification on top of
 *    the cleanup service's onBatchSettled hook, which only cleanup calls).
 *  - R137-3 server half: a recovery that lands AFTER a client subscribed must
 *    be pushed through the recovery subscription; unsubscribe must detach.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";
import { defaultArchivedCleanupIntentPath } from "../server/cleanup/archived-intent";
import type { PaseoAgentRecord } from "../server/paseo/gateway";

const hoisted = vi.hoisted(() => ({
  gateway: null as null | Record<string, unknown>,
  convergence: null as null | {
    notifyObservation: ReturnType<typeof vi.fn>;
    notifyBatchSettled: ReturnType<typeof vi.fn>;
    flushNow: ReturnType<typeof vi.fn>;
    whenIdle: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("../server/paseo/gateway", () => ({
  createPaseoGateway: () => hoisted.gateway,
}));

vi.mock("../server/state/revocation-convergence", () => ({
  RESURRECTION_CONVERGENCE_INTERVAL_MS: 15_000,
  createResurrectionConvergence: () => {
    hoisted.convergence = {
      notifyObservation: vi.fn(),
      notifyBatchSettled: vi.fn(),
      flushNow: vi.fn(async () => {}),
      whenIdle: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    };
    return hoisted.convergence;
  },
}));

type Handler = (input: unknown, context: unknown) => unknown;
const originalPaseoHome = process.env.PASEO_HOME;
let tempHome: string | null = null;
let cleanupContribution: (() => Promise<void>) | null = null;

interface FakeGateway {
  listLocalAgents: ReturnType<typeof vi.fn>;
  startObservation: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  deleteAgent: ReturnType<typeof vi.fn>;
  refreshLocalAgent: ReturnType<typeof vi.fn>;
  resolveWorkspaceStatuses: ReturnType<typeof vi.fn>;
}

function makeGateway(listImpl: () => Promise<PaseoAgentRecord[]>): FakeGateway {
  return {
    listLocalAgents: vi.fn(() => listImpl()),
    startObservation: vi.fn(() => () => {}),
    dispose: vi.fn(async () => {}),
    deleteAgent: vi.fn(async () => {}),
    refreshLocalAgent: vi.fn(async () => null),
    resolveWorkspaceStatuses: vi.fn(async () => ({ statuses: new Map(), warnings: [] })),
  };
}

function archivedRecord(id: string, provider = "dsh"): PaseoAgentRecord {
  return {
    id,
    provider,
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider, sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

async function seedIntent(operationId: string, agentId = "archived-a1"): Promise<string> {
  const home = tempHome!;
  const intentPath = defaultArchivedCleanupIntentPath(home);
  await mkdir(path.dirname(intentPath), { recursive: true });
  const t = "2026-12-27T10:00:00.000Z";
  const doc = {
    version: 1,
    operationId,
    state: "purging",
    startedAt: t,
    updatedAt: t,
    finishedAt: null,
    total: 1,
    progress: { processed: 0, succeeded: 0, skipped: 0, failed: 0 },
    targets: [
      {
        agentId,
        provider: "unknown-r137-provider",
        nativeSessionId: `native-${agentId}`,
        state: "purging",
        outcome: null,
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        error: null,
        updatedAt: t,
      },
    ],
  };
  await writeFile(intentPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return intentPath;
}

async function mountContribution(gateway: FakeGateway) {
  hoisted.gateway = gateway as unknown as Record<string, unknown>;
  hoisted.convergence = null;
  const handlers = new Map<string, Handler>();
  const server = {
    handle: vi.fn((contract: { name: string }, handler: Handler) => {
      handlers.set(contract.name, handler);
    }),
    addHook: vi.fn((_name: string, _handler: unknown) => () => {}),
    // R223: contribute() requires the long-lived 0.23.0 server.paseo service
    // API at the composition root; this wiring test never calls it.
    paseo: {} as PaseoApi,
  };
  const mod = await import("../index.server");
  const cleanup = mod.default(server as never);
  cleanupContribution = cleanup as () => Promise<void>;
  return { handlers, cleanup: cleanup as () => Promise<void>, server };
}

async function callStatus(handlers: Map<string, Handler>, operationId?: string) {
  const handler = handlers.get("archived-cleanup.op.status");
  if (!handler) throw new Error("op.status not registered");
  const out = (await handler(operationId ? { operationId } : {}, { paseo: {} })) as {
    operation: null | { status?: string; [key: string]: unknown };
  };
  return out.operation;
}

async function waitForStatus(
  handlers: Map<string, Handler>,
  predicate: (operation: null | { status?: string; [key: string]: unknown }) => boolean,
  attempts = 400,
) {
  for (let i = 0; i < attempts; i += 1) {
    const op = await callStatus(handlers);
    if (predicate(op)) return op!;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("operation status condition not reached");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  tempHome = await mkdtemp(path.join(os.tmpdir(), "asc-r137-r2-index-"));
  process.env.PASEO_HOME = tempHome;
});

afterEach(async () => {
  if (cleanupContribution) {
    try {
      await cleanupContribution();
    } catch {
      // best-effort cleanup of plugin timers/hooks
    }
    cleanupContribution = null;
  }
  if (tempHome) {
    await rm(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    tempHome = null;
  }
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  hoisted.gateway = null;
  hoisted.convergence = null;
  vi.restoreAllMocks();
});

describe("R137 r2 / R137-4 real index.server.ts startup recovery IIFE", () => {
  it("contribute() loads a seeded purging intent, reconciles read-only and exposes status:'interrupted' via op.status (mutation M2b killer)", async () => {
    const intentPath = await seedIntent("op-r2-startup-recovered", "archived-a1");
    const rawBefore = await readFile(intentPath, "utf8");
    const gateway = makeGateway(async () => [archivedRecord("archived-a1", "unknown-r137-provider")]);
    const { handlers } = await mountContribution(gateway);

    const op = await waitForStatus(handlers, (candidate) => candidate?.status === "interrupted");
    expect(op.id).toBe("op-r2-startup-recovered");
    expect(op.kind).toBe("cleanup");
    expect(op.archivedCleanupRecovery).toMatchObject({
      operationId: "op-r2-startup-recovered",
      state: "purging",
      interrupted: true,
      knownProgress: { processed: 0, total: 1, succeeded: 0, skipped: 0, failed: 0 },
    });
    const recovery = op.archivedCleanupRecovery as {
      targets: Array<{ agentId: string; assessment: string; paseoRecordPresent: boolean | null }>;
    };
    expect(recovery.targets[0]).toMatchObject({
      agentId: "archived-a1",
      paseoRecordPresent: true,
      // Unknown provider cannot be inspected read-only; honest unknown, never partial deletion.
      assessment: "unknown",
    });
    // Read-only proof: only listLocalAgents was used; no delete/refresh, intent bytes untouched.
    expect(gateway.listLocalAgents).toHaveBeenCalled();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
    expect(gateway.refreshLocalAgent).not.toHaveBeenCalled();
    expect(await readFile(intentPath, "utf8")).toBe(rawBefore);
    // R137-7: an accepted recovery (report returned true) logs restoration.
    const acceptedLogs = vi
      .mocked(console.warn)
      .mock.calls.map((call) => call.map(String).join(" "))
      .join("\n");
    expect(acceptedLogs).toContain("startup recovery restored an interrupted archived cleanup intent");
  });

  it("does not create a recovered snapshot when no interrupted intent exists", async () => {
    const gateway = makeGateway(async () => []);
    const { handlers } = await mountContribution(gateway);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await callStatus(handlers)).toBeNull();
    expect(gateway.deleteAgent).not.toHaveBeenCalled();
  });
});

describe("R137 r2 / R137-3 real index.server.ts recovery subscription", () => {
  it("pushes recovery_available when reconciliation lands late, pushes current state on later subscribe, and unsubscribe detaches", async () => {
    await seedIntent("op-r2-late-recovered", "archived-a1");
    const listGate = deferred<PaseoAgentRecord[]>();
    const gateway = makeGateway(() => listGate.promise);
    const { handlers } = await mountContribution(gateway);
    // Startup reconciliation is now awaiting the live Paseo list.
    for (let i = 0; i < 200 && gateway.listLocalAgents.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(gateway.listLocalAgents).toHaveBeenCalledTimes(1);

    const subscriptionHandler = handlers.get("archived-cleanup.op.recovery");
    expect(typeof subscriptionHandler).toBe("function");
    if (!subscriptionHandler) return;
    const firstController = new AbortController();
    const firstPush = vi.fn(async (_event: unknown) => {});
    const returned = await subscriptionHandler({}, {
      paseo: {},
      push: firstPush,
      signal: firstController.signal,
    });
    expect(typeof returned).toBe("function");
    const detachFirst = returned as () => void;
    expect(firstPush).not.toHaveBeenCalled();

    // Recovery lands only now: the already-subscribed client must be notified.
    listGate.resolve([archivedRecord("archived-a1", "unknown-r137-provider")]);
    for (let i = 0; i < 400 && firstPush.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(firstPush).toHaveBeenCalledTimes(1);
    expect(firstPush.mock.calls[0]?.[0]).toEqual({
      type: "recovery_available",
      operationId: "op-r2-late-recovered",
    });
    await waitForStatus(handlers, (candidate) => candidate?.status === "interrupted");

    // Unsubscribe: the handler cleanup detaches from the manager.
    firstController.abort();
    await detachFirst();

    // A new subscriber after recovery landed receives the current state immediately (controlled refresh seed).
    const secondPush = vi.fn(async (_event: unknown) => {});
    const secondController = new AbortController();
    const secondReturned = await subscriptionHandler({}, {
      paseo: {},
      push: secondPush,
      signal: secondController.signal,
    });
    for (let i = 0; i < 100 && secondPush.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(secondPush).toHaveBeenCalledTimes(1);
    expect(secondPush.mock.calls[0]?.[0]).toEqual({
      type: "recovery_available",
      operationId: "op-r2-late-recovered",
    });
    expect(typeof secondReturned).toBe("function");
    if (typeof secondReturned === "function") await (secondReturned as () => void)();
    secondController.abort();
  });
});

describe("R137 r2 / R137-5 real index.server.ts onOperationSettled production wiring", () => {
  it("settling a real background operation triggers the production convergence hook in addition to the cleanup batch hook (mutation M3c killer)", async () => {
    const gateway = makeGateway(async () => []);
    const { handlers } = await mountContribution(gateway);
    const convergence = hoisted.convergence!;
    expect(convergence).not.toBeNull();
    convergence.notifyBatchSettled.mockClear();
    convergence.notifyObservation.mockClear();

    const startHandler = handlers.get("archived-cleanup.op.start");
    expect(typeof startHandler).toBe("function");
    if (!startHandler) return;
    const started = (await startHandler(
      { kind: "cleanup", agentIds: ["not-present-a1"] },
      { paseo: {} },
    )) as { operation: { id: string; status: string } };
    expect(started.operation.status).toBe("running");

    const done = await waitForStatus(handlers, (candidate) =>
      candidate?.id === started.operation.id && candidate.status === "completed",
    );
    expect(done.cleanupResults).toEqual([
      expect.objectContaining({ agentId: "not-present-a1", status: "not_found" }),
    ]);
    // One call comes from CleanupSessionsDependencies.onBatchSettled, the
    // second ONLY from OperationManager's terminal onOperationSettled hook.
    // Removing the production onOperationSettled trigger (M3c) yields 1 here.
    expect(convergence.notifyBatchSettled).toHaveBeenCalledTimes(2);
  });
});

describe("R137 r3 / R137-7 index.server.ts consumes reportRecoveredArchivedCleanup() boolean", () => {
  it("a late startup recovery rejected after a real operation was accepted logs skipped/ignored, never 'restored', and keeps the real terminal snapshot", async () => {
    const rejectedOperationId = "op-r3-late-rejected-by-new-op";
    await seedIntent(rejectedOperationId, "archived-a1");
    const startupListGate = deferred<PaseoAgentRecord[]>();
    let listCalls = 0;
    const gateway = makeGateway(() => {
      listCalls += 1;
      // First call = startup recovery reconciliation (held open). Later calls
      // belong to the real new cleanup and see an empty live list.
      return listCalls === 1 ? startupListGate.promise : Promise.resolve([]);
    });
    const { handlers } = await mountContribution(gateway);
    for (let i = 0; i < 200 && gateway.listLocalAgents.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(gateway.listLocalAgents).toHaveBeenCalledTimes(1);
    vi.mocked(console.warn).mockClear();

    // A REAL operation is admitted and reaches its terminal snapshot BEFORE
    // the delayed startup reconciliation report arrives.
    const startHandler = handlers.get("archived-cleanup.op.start");
    expect(typeof startHandler).toBe("function");
    if (!startHandler) return;
    const started = (await startHandler(
      { kind: "cleanup", agentIds: ["late-missing-target"] },
      { paseo: {} },
    )) as { operation: { id: string; status: string } };
    expect(started.operation.status).toBe("running");
    const realDone = await waitForStatus(
      handlers,
      (candidate) => candidate?.id === started.operation.id && candidate.status === "completed",
    );
    expect(realDone.cleanupResults).toEqual([
      expect.objectContaining({ agentId: "late-missing-target", status: "not_found" }),
    ]);
    expect(realDone.cleanupSummary).toMatchObject({ submitted: 1, processed: 1, skipped: 1 });

    // Startup reconciliation now finishes; OperationManager rejects the report
    // (returns false) because a real operation was already accepted.
    startupListGate.resolve([archivedRecord("archived-a1", "unknown-r137-provider")]);
    let logs = "";
    for (let i = 0; i < 400; i += 1) {
      logs = vi
        .mocked(console.warn)
        .mock.calls.map((call) => call.map(String).join(" "))
        .join("\n");
      if (logs.includes("skipped late interrupted archived cleanup intent") || logs.includes("startup recovery restored")) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(logs).toContain("startup recovery skipped late interrupted archived cleanup intent");
    expect(logs).not.toContain("startup recovery restored an interrupted archived cleanup intent");
    // The newer real terminal snapshot survived intact; old recovery id is not surfaced.
    const after = await callStatus(handlers);
    expect(after).toMatchObject({ id: started.operation.id, status: "completed" });
    expect(after?.archivedCleanupRecovery).toBeUndefined();
    expect(await callStatus(handlers, rejectedOperationId)).toBeNull();
  });
});
