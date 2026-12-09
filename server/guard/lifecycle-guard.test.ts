import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";
import type { ArchivedAgentRecord } from "../cleanup";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import { createLedgerStore, type LedgerStore } from "../ledger/store";
import type { PaseoWorkspaceRecord } from "../storage";
import {
  correctBackgroundWorkspaceRequest,
  isRunningAgentStatus,
  recordFromHookAgent,
  selectOrphanChildren,
  startLifecycleGuard,
  type GuardServer,
  type LifecycleGuardDependencies,
} from "./lifecycle-guard";

// Real-time based yield: setImmediate rounds alone do not wait for slow fs
// I/O completion on Windows. Date.now/setImmediate are deliberately not faked
// by the timer tests, so this works under both real and fake timers.
const flush = async (ms = 80) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

async function waitForStartup(signal: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (signal()) return;
  throw new Error("guard background startup did not complete");
}

function makeAdapter(
  id: string,
  overrides: Partial<ProviderLifecycleAdapter> = {},
): ProviderLifecycleAdapter {
  return {
    id,
    matches: (provider) => provider === id,
    capabilities: { softArchive: false, hardDelete: true, detectEphemeral: false },
    extractNativeSessionId: (record) => record.persistence?.sessionId ?? null,
    deleteNative: vi.fn(async () => "deleted" as const),
    ...overrides,
  };
}

function diskRecord(id: string, overrides: Partial<ArchivedAgentRecord> = {}): ArchivedAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    archivedAt: null,
    persistence: { provider: "dsh", sessionId: `native-${id}` },
    labels: {},
    ...overrides,
  };
}

function hookAgent(id: string, overrides: Record<string, unknown> = {}) {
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

interface Harness {
  handlers: Map<string, (payload: never, context: { paseo: PaseoApi }) => Promise<unknown>>;
  removers: Map<string, ReturnType<typeof vi.fn>>;
  server: GuardServer;
  archive: Mock<(id: string) => Promise<{ archivedAt: string }>>;
  updateObserver: { current: ((message: unknown) => void) | null };
  api: PaseoApi;
  observationDispose: ReturnType<typeof vi.fn>;
  ledger: LedgerStore;
  home: string;
  records: ArchivedAgentRecord[];
  workspaces: PaseoWorkspaceRecord[];
  restoreWorkspace: ReturnType<typeof vi.fn>;
  adapters: Map<string, ProviderLifecycleAdapter>;
  deps: LifecycleGuardDependencies;
  dispose: () => void;
}

let harness: Harness;
let guardDisposers: Array<() => void> = [];
let dirCleanups: Array<() => Promise<void>> = [];

async function buildHarness(options: {
  records?: ArchivedAgentRecord[];
  workspaces?: PaseoWorkspaceRecord[];
  adapters?: ProviderLifecycleAdapter[];
  deps?: Partial<LifecycleGuardDependencies>;
  fakeTimers?: boolean;
}): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-guard-test-"));
  dirCleanups.push(() => rm(home, { recursive: true, force: true }));
  const records = options.records ?? [];
  const workspaces = options.workspaces ?? [];
  const readAgentRecords = async () => records;
  const readWorkspaceRecords = async () => workspaces;
  const ledger = createLedgerStore({
    filePath: path.join(home, "ledger.json"),
    paseoHome: home,
    readAgentRecords,
    readWorkspaceRecords,
  });
  const handlers = new Map<string, (payload: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
  const removers = new Map<string, ReturnType<typeof vi.fn>>();
  const server: GuardServer = {
    addHook: ((name: string, handler: (payload: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
      handlers.set(name, handler);
      const remover = vi.fn(() => handlers.delete(name));
      removers.set(name, remover);
      return remover;
    }) as GuardServer["addHook"],
  };
  const archive = vi.fn(async (_id: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
  const updateObserver: { current: ((message: unknown) => void) | null } = { current: null };
  const subscription = {
    subscribe: (observer: { update?: (message: unknown) => void }) => {
      updateObserver.current = observer.update ?? null;
      return () => {};
    },
    release: vi.fn(async () => {}),
  };
  const api = {
    hosts: { list: vi.fn(async () => ({ self: { serverId: "local-server", label: "Local" }, hosts: [] })) },
    agents: {
      ref: (id: string) => ({ archive: () => archive(id) }),
      list: vi.fn(async () => ({ entries: [], subscription, subscriptionId: "sub-1", requestId: "r", pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } })),
    },
    observeEvents: vi.fn(() => ({
      subscribe: () => () => {},
      release: vi.fn(async () => {}),
      ready: Promise.resolve({}),
      subscriptionId: "ev-1",
    })),
  } as unknown as PaseoApi;
  const observationDispose = vi.fn(async () => {});
  const adapters = new Map((options.adapters ?? []).map((adapter) => [adapter.id, adapter]));
  const restoreWorkspace = vi.fn(async () => {});
  const warnings: unknown[][] = [];
  const effectiveLedger = options.deps?.ledger ?? ledger;
  const deps: LifecycleGuardDependencies = {
    ledger: effectiveLedger,
    createObservationApi: async () => ({ api, dispose: observationDispose }),
    restoreWorkspace,
    getAdapter: (provider) =>
      adapters.get(provider) ??
      [...adapters.values()].find((adapter) => adapter.matches(provider)) ??
      null,
    readAgentRecords,
    paseoHome: home,
    reconcileIntervalMs: 3_600_000,
    logger: { warn: (...args: unknown[]) => warnings.push(args), error: (...args: unknown[]) => warnings.push(args) },
    ...options.deps,
  };
  const dispose = startLifecycleGuard(server, deps);
  guardDisposers.push(dispose);
  await waitForStartup(() => updateObserver.current !== null || warnings.length > 0);
  if (warnings.length > 0) {
    console.error("GUARD WARNINGS:", JSON.stringify(warnings, null, 1).slice(0, 2000));
  }
  return {
    handlers,
    removers,
    server,
    archive,
    updateObserver,
    api,
    observationDispose,
    ledger: effectiveLedger,
    home,
    records,
    workspaces,
    restoreWorkspace,
    adapters,
    deps,
    dispose,
  };
}

const invoke = (name: string, payload: unknown) =>
  harness.handlers.get(name)!(payload as never, { paseo: harness.api });

beforeEach(() => {
  guardDisposers = [];
  dirCleanups = [];
});

afterEach(async () => {
  for (const dispose of guardDisposers) {
    try {
      dispose();
    } catch {
      // already disposed
    }
  }
  await flush(60);
  for (const cleanup of dirCleanups) {
    await cleanup().catch(() => {});
  }
  vi.useRealTimers();
});

describe("pure guard helpers", () => {
  test("correctBackgroundWorkspaceRequest flips hidden workspaces unless whitelisted", () => {
    const base = { source: { kind: "directory" as const, path: "C:\\x" } };
    expect(correctBackgroundWorkspaceRequest({ ...base, background: true })).toMatchObject({
      background: false,
    });
    expect(
      correctBackgroundWorkspaceRequest({
        ...base,
        background: true,
        metadata: { allowBackgroundWorkspace: true },
      }),
    ).toBeUndefined();
    expect(correctBackgroundWorkspaceRequest({ ...base, background: false })).toBeUndefined();
    expect(correctBackgroundWorkspaceRequest({ ...base })).toBeUndefined();
  });

  test("selectOrphanChildren keeps same-host unarchived children only", () => {
    const entries = [
      { agentId: "parent", parentAgentId: null, parentServerId: null, archivedAt: null, deletedAt: null },
      { agentId: "c-local", parentAgentId: "parent", parentServerId: null, archivedAt: null, deletedAt: null },
      { agentId: "c-same", parentAgentId: "parent", parentServerId: "local-server", archivedAt: null, deletedAt: null },
      { agentId: "c-remote", parentAgentId: "parent", parentServerId: "other-server", archivedAt: null, deletedAt: null },
      { agentId: "c-archived", parentAgentId: "parent", parentServerId: null, archivedAt: "2026-11-07", deletedAt: null },
      { agentId: "c-deleted", parentAgentId: "parent", parentServerId: null, archivedAt: null, deletedAt: "2026-11-07" },
      { agentId: "c-other-parent", parentAgentId: "someone-else", parentServerId: null, archivedAt: null, deletedAt: null },
    ] as never as Parameters<typeof selectOrphanChildren>[0];
    expect(selectOrphanChildren(entries, "parent", "local-server").map((e) => e.agentId)).toEqual([
      "c-local",
      "c-same",
    ]);
    // Unknown local host: only children without a parent server qualify.
    expect(selectOrphanChildren(entries, "parent", null).map((e) => e.agentId)).toEqual(["c-local"]);
  });

  test("recordFromHookAgent carries the hook parentAgentId", () => {
    const record = recordFromHookAgent(hookAgent("a", { parentAgentId: "p" }) as never, null);
    expect(record.parentAgentId).toBe("p");
  });

  test("isRunningAgentStatus detects running and initializing only", () => {
    expect(isRunningAgentStatus("running")).toBe(true);
    expect(isRunningAgentStatus("initializing")).toBe(true);
    expect(isRunningAgentStatus("idle")).toBe(false);
    expect(isRunningAgentStatus("closed")).toBe(false);
    expect(isRunningAgentStatus(null)).toBe(false);
  });
});

describe("lifecycle hooks", () => {
  test("agent.create.after records the new agent in the ledger", async () => {
    harness = await buildHarness({});
    await invoke("agent.create.after", { agent: hookAgent("agent-new") });
    expect(harness.ledger.get("agent-new")).toMatchObject({
      provider: "dsh",
      nativeSyncState: "active",
    });
  });

  test("workspace.create.before corrects background workspaces", async () => {
    harness = await buildHarness({});
    const result = await invoke("workspace.create.before", {
      request: { background: true, source: { kind: "directory", path: "C:\\x" } },
    });
    expect(result).toMatchObject({ background: false });
  });

  test("agent.open.before restores an archived workspace asynchronously with a dedup lock", async () => {
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const restoreWorkspace = vi.fn(() => restoreGate);
    harness = await buildHarness({
      workspaces: [{ workspaceId: "ws-archived", archivedAt: "2026-11-01", background: false, metadata: null }],
      deps: { restoreWorkspace },
    });
    const request = {
      agentId: "agent-1",
      workspaceId: "ws-archived",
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
    };
    // The hook must resolve without awaiting the workspace write.
    await invoke("agent.open.before", { request });
    expect(restoreWorkspace).toHaveBeenCalledTimes(1);
    await invoke("agent.open.before", { request });
    expect(restoreWorkspace).toHaveBeenCalledTimes(1);
    releaseRestore();
    await flush();
    await invoke("agent.open.before", { request });
    expect(restoreWorkspace).toHaveBeenCalledTimes(2);
  });

  test("agent.turn.before also triggers the island restore", async () => {
    harness = await buildHarness({
      workspaces: [{ workspaceId: "ws-1", archivedAt: "2026-11-01", background: false, metadata: null }],
    });
    await invoke("agent.turn.before", { agent: hookAgent("agent-1"), turnId: "t1" });
    expect(harness.restoreWorkspace).toHaveBeenCalledWith("ws-1");
  });

  test("workspace.archive.after fallback-archives unarchived agents of that workspace", async () => {
    harness = await buildHarness({
      records: [
        diskRecord("a-active", { workspaceId: "ws-1" }),
        diskRecord("a-archived", { workspaceId: "ws-1", archivedAt: "2026-11-01" }),
        diskRecord("a-other-ws", { workspaceId: "ws-2" }),
      ],
    });
    await invoke("workspace.archive.after", {
      workspace: { id: "ws-1", archivedAt: "2026-11-07" },
    });
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["a-active"]);
  });

  test("agent.archive.after syncs native soft archive and marks 1A providers", async () => {
    const archiveNative = vi.fn(async (_target: unknown) => {});
    const dsh = makeAdapter("dsh", {
      capabilities: { softArchive: true, hardDelete: true, detectEphemeral: true },
      archiveNative,
    });
    const devin = makeAdapter("devin");
    harness = await buildHarness({
      records: [
        diskRecord("a-dsh", { provider: "dsh" }),
        diskRecord("a-devin", { provider: "devin", persistence: { provider: "devin", sessionId: "slug-1" } }),
      ],
      adapters: [dsh, devin],
    });
    await invoke("agent.archive.after", {
      agent: hookAgent("a-dsh", { provider: "dsh" }),
      archivedAt: "2026-11-07T00:00:00.000Z",
    });
    expect(archiveNative).toHaveBeenCalledTimes(1);
    expect(archiveNative.mock.calls[0]![0]).toMatchObject({ nativeSessionId: "native-a-dsh" });
    expect(harness.ledger.get("a-dsh")).toMatchObject({
      archivedAt: "2026-11-07T00:00:00.000Z",
      nativeSyncState: "soft_archived",
    });
    await invoke("agent.archive.after", {
      agent: hookAgent("a-devin", { provider: "devin" }),
      archivedAt: "2026-11-07T00:00:00.000Z",
    });
    expect(harness.ledger.get("a-devin")?.nativeSyncState).toBe("soft_archived");
  });

  test("agent.archive.after cascades to same-host children without reentrant duplicates", async () => {
    let releaseArchive!: () => void;
    const archiveGate = new Promise<{ archivedAt: string }>((resolve) => {
      releaseArchive = () => resolve({ archivedAt: "2026-11-07" });
    });
    harness = await buildHarness({
      records: [
        diskRecord("parent"),
        diskRecord("child-local", { labels: { "paseo.parent-agent-id": "parent" } }),
        diskRecord("child-remote", {
          labels: { "paseo.parent-agent-id": "parent", "paseo.parent-server-id": "other-server" },
        }),
      ],
    });
    harness.archive.mockImplementation(() => archiveGate);
    const payload = { agent: hookAgent("parent"), archivedAt: "2026-11-07T00:00:00.000Z" };
    const first = invoke("agent.archive.after", payload);
    await flush();
    const second = invoke("agent.archive.after", payload);
    await flush();
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["child-local"]);
    releaseArchive();
    await Promise.all([first, second]);
  });

  test("agent.archive.after never auto-archives running or initializing same-host children", async () => {
    harness = await buildHarness({
      records: [
        diskRecord("parent"),
        diskRecord("child-running", { labels: { "paseo.parent-agent-id": "parent" } }),
        diskRecord("child-init", { labels: { "paseo.parent-agent-id": "parent" } }),
        diskRecord("child-idle", { labels: { "paseo.parent-agent-id": "parent" } }),
      ],
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: {
          id: "child-running",
          provider: "dsh",
          cwd: "C:\\project",
          status: "running",
          workspaceId: "ws-1",
          labels: { "paseo.parent-agent-id": "parent" },
        },
      },
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: {
          id: "child-init",
          provider: "dsh",
          cwd: "C:\\project",
          status: "initializing",
          workspaceId: "ws-1",
          labels: { "paseo.parent-agent-id": "parent" },
        },
      },
    });
    await flush();

    await invoke("agent.archive.after", {
      agent: hookAgent("parent"),
      archivedAt: "2026-11-07T00:00:00.000Z",
    });
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["child-idle"]);
  });

  test("workspace.archive.after skips running agents reported by live ref.get()", async () => {
    const statusById = new Map<string, string>([
      ["a-running", "running"],
      ["a-idle", "idle"],
    ]);
    harness = await buildHarness({
      records: [
        diskRecord("a-running", { workspaceId: "ws-1" }),
        diskRecord("a-idle", { workspaceId: "ws-1" }),
      ],
    });
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          get: async () => ({ id, status: statusById.get(id) ?? "idle" }),
          archive: () => harness.archive(id),
        }),
      },
    };
    await harness.handlers.get("workspace.archive.after")!(
      { workspace: { id: "ws-1", archivedAt: "2026-11-07" } } as never,
      { paseo: fakePaseo as unknown as PaseoApi },
    );
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["a-idle"]);
  });
});

describe("deletion observation and retries", () => {
  test("agent_update remove deletes the native session through the adapter", async () => {
    const dsh = makeAdapter("dsh");
    harness = await buildHarness({ records: [diskRecord("agent-1")], adapters: [dsh] });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    await flush(150);
    expect(dsh.deleteNative).toHaveBeenCalledTimes(1);
    expect(harness.ledger.get("agent-1")).toMatchObject({
      nativeSyncState: "hard_deleted",
      deletedAt: expect.any(String),
    });
  });

  test("shared native sessions are never deleted; unknown agents are ignored", async () => {
    const dsh = makeAdapter("dsh");
    harness = await buildHarness({
      records: [
        diskRecord("agent-1"),
        diskRecord("agent-2", { persistence: { provider: "dsh", sessionId: "native-agent-1" } }),
      ],
      adapters: [dsh],
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "external-vscode-session" },
    });
    await flush(150);
    expect(dsh.deleteNative).not.toHaveBeenCalled();
    expect(harness.ledger.get("agent-1")?.deletedAt).toBeTruthy();
    expect(harness.ledger.get("external-vscode-session")).toBeUndefined();
  });

  test("failed deletions retry with 5s/15s/60s backoff and stop after 3 retries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const deleteNative = vi.fn(async () => {
      throw new Error("process lock held");
    });
    const dsh = makeAdapter("dsh", { deleteNative });
    harness = await buildHarness({
      records: [diskRecord("agent-1")],
      adapters: [dsh],
      fakeTimers: true,
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(harness.ledger.get("agent-1")).toMatchObject({
      nativeSyncState: "pending_retry",
      retryCount: 1,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(4);
    expect(harness.ledger.get("agent-1")).toMatchObject({
      nativeSyncState: "pending_retry",
      retryCount: 3,
      lastError: "process lock held",
    });
    await vi.advanceTimersByTimeAsync(300_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(4);
  });

  test("pending retries survive a restart and resume from the ledger", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const deleteNative = vi.fn(async (_target: unknown) => "deleted" as const);
    const dsh = makeAdapter("dsh", { deleteNative });
    harness = await buildHarness({ adapters: [dsh], fakeTimers: true });
    await harness.ledger.upsertFromRecord(diskRecord("agent-restart"));
    await harness.ledger.patch("agent-restart", {
      deletedAt: "2026-11-07T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "lock",
    });
    harness.dispose();
    await flush();
    // Restart: a fresh guard over the same ledger file recovers the retry.
    const revived = await buildHarness({ adapters: [dsh], fakeTimers: true, deps: { ledger: harness.ledger } });
    harness = revived;
    await vi.advanceTimersByTimeAsync(15_000);
    await flush(150);
    expect(deleteNative).toHaveBeenCalled();
    expect(harness.ledger.get("agent-restart")?.nativeSyncState).toBe("hard_deleted");
  });
});

describe("deletion idempotency and retry exhaustion", () => {
  test("hard_deleted entries ignore repeated agent_deleted signals", async () => {
    const dsh = makeAdapter("dsh");
    harness = await buildHarness({ records: [diskRecord("agent-1")], adapters: [dsh] });
    await harness.ledger.patch("agent-1", {
      deletedAt: "2026-11-07T00:00:00.000Z",
      nativeSyncState: "hard_deleted",
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    await flush(150);
    expect(dsh.deleteNative).not.toHaveBeenCalled();
  });

  test("concurrent deletion signals delete the native session only once", async () => {
    let release!: () => void;
    const gate = new Promise<"deleted">((resolve) => {
      release = () => resolve("deleted");
    });
    const deleteNative = vi.fn((_target: unknown) => gate);
    const dsh = makeAdapter("dsh", { deleteNative });
    harness = await buildHarness({ records: [diskRecord("agent-1")], adapters: [dsh] });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    await flush(80);
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    await flush(80);
    expect(deleteNative).toHaveBeenCalledTimes(1);
    release();
    await flush(150);
    expect(harness.ledger.get("agent-1")?.nativeSyncState).toBe("hard_deleted");
  });

  test("reconcile resumes partial retries with recorded progress and never restarts exhausted ones", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const deleteNative = vi.fn(async (_target: unknown) => {
      throw new Error("locked");
    });
    const dsh = makeAdapter("dsh", { deleteNative });
    harness = await buildHarness({
      adapters: [dsh],
      fakeTimers: true,
      deps: { reconcileIntervalMs: 60_000 },
    });
    // Seed after startup so the startup recovery loop does not schedule it.
    await harness.ledger.upsertFromRecord(diskRecord("agent-x"));
    await harness.ledger.patch("agent-x", {
      deletedAt: "2026-11-07T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "locked",
    });

    await vi.advanceTimersByTimeAsync(60_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(harness.ledger.get("agent-x")?.retryCount).toBe(2);

    await vi.advanceTimersByTimeAsync(15_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(3);
    expect(harness.ledger.get("agent-x")).toMatchObject({
      nativeSyncState: "pending_retry",
      retryCount: 3,
    });

    // Further reconciliation ticks must skip the exhausted entry.
    await vi.advanceTimersByTimeAsync(240_000);
    await flush(120);
    expect(deleteNative).toHaveBeenCalledTimes(3);
  });
});

describe("low-frequency reconciliation", () => {
  test("auto-cleans strictly identified Devin shells by default and respects the switch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const deleteNative = vi.fn(async (_target: unknown) => "deleted" as const);
    const scanEphemeralOrphans = vi.fn(async () => [
      { provider: "devin", nativeSessionId: "title-shell-1", reason: "title_generation_session", detail: null },
    ]);
    const devin = makeAdapter("devin", {
      capabilities: { softArchive: false, hardDelete: true, detectEphemeral: true },
      scanEphemeralOrphans,
      deleteNative,
    });
    harness = await buildHarness({ adapters: [devin], fakeTimers: true, deps: { reconcileIntervalMs: 60_000 } });
    await vi.advanceTimersByTimeAsync(60_000);
    await flush(150);
    expect(scanEphemeralOrphans).toHaveBeenCalled();
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(deleteNative.mock.calls[0]![0]).toMatchObject({ nativeSessionId: "title-shell-1" });
    harness.dispose();
    await flush(50);

    const off = await buildHarness({
      adapters: [devin],
      fakeTimers: true,
      deps: { reconcileIntervalMs: 60_000, autoCleanDevinEphemeral: false },
    });
    harness = off;
    deleteNative.mockClear();
    scanEphemeralOrphans.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    await flush(150);
    expect(scanEphemeralOrphans).not.toHaveBeenCalled();
    expect(deleteNative).not.toHaveBeenCalled();
  });

  test("reconciliation skips native deletion while another live record shares the session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const dsh = makeAdapter("dsh");
    const records = [diskRecord("agent-sharer", { persistence: { provider: "dsh", sessionId: "native-shared" } })];
    harness = await buildHarness({ records, adapters: [dsh], fakeTimers: true, deps: { reconcileIntervalMs: 60_000 } });
    await harness.ledger.upsertFromRecord(diskRecord("agent-vanished", { persistence: { provider: "dsh", sessionId: "native-shared" } }));
    // agent-vanished is absent from disk; agent-sharer still owns the native id.
    await vi.advanceTimersByTimeAsync(60_000);
    await flush(150);
    expect(dsh.deleteNative).not.toHaveBeenCalled();
    expect(harness.ledger.get("agent-vanished")?.deletedAt).toBeTruthy();
  });
});

describe("dispose", () => {
  test("releases hooks, timers and the observation API", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const scanEphemeralOrphans = vi.fn(async () => []);
    const devin = makeAdapter("devin", {
      capabilities: { softArchive: false, hardDelete: true, detectEphemeral: true },
      scanEphemeralOrphans,
    });
    harness = await buildHarness({ adapters: [devin], fakeTimers: true, deps: { reconcileIntervalMs: 60_000 } });
    harness.dispose();
    await flush(50);
    expect(harness.observationDispose).toHaveBeenCalled();
    for (const remover of harness.removers.values()) expect(remover).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    await flush(100);
    expect(scanEphemeralOrphans).not.toHaveBeenCalled();
  });
});