import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import type { PaseoApi } from "@getpaseo/client";
import type { ArchivedAgentRecord } from "../cleanup";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import { createLedgerStore, type LedgerEntry, type LedgerStore } from "../ledger/store";
import type { PaseoWorkspaceRecord } from "../storage";
import { restorePaseoWorkspace } from "../workspace-restore";
import {
  evaluateAutoArchiveSafety,
  isProtectedFromAutoArchiveStatus,
  recordFromHookAgent,
  selectOrphanChildren,
  startLifecycleGuard,
  type GuardServer,
  type LifecycleGuardDependencies,
  type LifecycleGuardHandle,
} from "./lifecycle-guard";

// The guard must never restore workspaces implicitly; spy on the real module.
vi.mock("../workspace-restore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspace-restore")>();
  return { ...actual, restorePaseoWorkspace: vi.fn(async () => {}) };
});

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

function ledgerEntry(overrides: Partial<LedgerEntry> & { agentId: string }): LedgerEntry {
  return {
    provider: "dsh",
    nativeSessionId: null,
    cwd: "C:\\project",
    workspaceId: null,
    parentAgentId: null,
    parentServerId: null,
    archivedAt: null,
    deletedAt: null,
    nativeSyncState: "active",
    retryCount: 0,
    lastError: null,
    updatedAt: "2026-11-07T00:00:00.000Z",
    ...overrides,
  };
}

interface AgentHandleStub {
  refresh?: () => Promise<{ agent: { id: string; status: string } } | null>;
  current?: () => { status: string } | null;
  archive: () => Promise<{ archivedAt: string }>;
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
  liveStatuses: Map<string, string>;
  adapters: Map<string, ProviderLifecycleAdapter>;
  deps: LifecycleGuardDependencies;
  handle: LifecycleGuardHandle;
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
  refFactory?: (id: string, liveStatuses: Map<string, string>) => AgentHandleStub;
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
  const liveStatuses = new Map<string, string>();
  const defaultRefFactory = (id: string): AgentHandleStub => ({
    // Matches the public PaseoAgentHandle.refresh() contract:
    // Promise<PaseoAgentRefetchResult | null> with { agent: { status } }.
    refresh: async () => ({ agent: { id, status: liveStatuses.get(id) ?? "idle" } }),
    current: () => null,
    archive: () => archive(id),
  });
  const refFactory = options.refFactory ?? defaultRefFactory;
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
      ref: (id: string) => refFactory(id, liveStatuses),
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
  const warnings: unknown[][] = [];
  const effectiveLedger = options.deps?.ledger ?? ledger;
  const deps: LifecycleGuardDependencies = {
    ledger: effectiveLedger,
    createObservationApi: async () => ({ api, dispose: observationDispose }),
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
  const handle = startLifecycleGuard(server, deps);
  guardDisposers.push(handle.dispose);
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
    liveStatuses,
    adapters,
    deps,
    handle,
    dispose: handle.dispose,
  };
}

const invoke = (name: string, payload: unknown) =>
  harness.handlers.get(name)!(payload as never, { paseo: harness.api });

function observeStatus(agentId: string, status: string, labels: Record<string, string> = {}) {
  harness.updateObserver.current!({
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: {
        id: agentId,
        provider: "dsh",
        cwd: "C:\\project",
        status,
        workspaceId: "ws-1",
        labels,
      },
    },
  });
}

beforeEach(() => {
  guardDisposers = [];
  dirCleanups = [];
  vi.mocked(restorePaseoWorkspace).mockClear();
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
  test("isProtectedFromAutoArchiveStatus protects everything except idle/closed (M1)", () => {
    expect(isProtectedFromAutoArchiveStatus("idle")).toBe(false);
    expect(isProtectedFromAutoArchiveStatus("closed")).toBe(false);
    expect(isProtectedFromAutoArchiveStatus("running")).toBe(true);
    expect(isProtectedFromAutoArchiveStatus("initializing")).toBe(true);
    expect(isProtectedFromAutoArchiveStatus("error")).toBe(true);
    expect(isProtectedFromAutoArchiveStatus("some-future-status")).toBe(true);
    expect(isProtectedFromAutoArchiveStatus(null)).toBe(true);
    expect(isProtectedFromAutoArchiveStatus(undefined)).toBe(true);
  });

  test("evaluateAutoArchiveSafety allows only confirmed idle/closed targets", () => {
    const base = { agentId: "a", entries: [] as LedgerEntry[], agentStatuses: new Map<string, string>() };
    expect(evaluateAutoArchiveSafety({ ...base, status: "idle" }).safe).toBe(true);
    expect(evaluateAutoArchiveSafety({ ...base, status: "closed" }).safe).toBe(true);
    for (const status of ["running", "initializing", "error", "unknown", null]) {
      const decision = evaluateAutoArchiveSafety({ ...base, status });
      expect(decision.safe).toBe(false);
      expect(decision.reason).toBeTruthy();
    }
  });

  test("evaluateAutoArchiveSafety blocks parents with active descendants recursively", () => {
    const entries = [
      ledgerEntry({ agentId: "parent" }),
      ledgerEntry({ agentId: "child", parentAgentId: "parent" }),
      ledgerEntry({ agentId: "grandchild", parentAgentId: "child" }),
    ];
    const statuses = new Map<string, string>([
      ["child", "idle"],
      ["grandchild", "running"],
    ]);
    const decision = evaluateAutoArchiveSafety({
      agentId: "parent",
      status: "idle",
      entries,
      agentStatuses: statuses,
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("grandchild");

    // error and initializing descendants block too.
    for (const status of ["error", "initializing"]) {
      expect(
        evaluateAutoArchiveSafety({
          agentId: "parent",
          status: "idle",
          entries,
          agentStatuses: new Map([["child", "idle"], ["grandchild", status]]),
        }).safe,
      ).toBe(false);
    }

    // An unverified descendant status is fail-closed as well.
    expect(
      evaluateAutoArchiveSafety({
        agentId: "parent",
        status: "idle",
        entries,
        agentStatuses: new Map([["child", "idle"]]),
      }).safe,
    ).toBe(false);

    // All descendants idle -> safe.
    expect(
      evaluateAutoArchiveSafety({
        agentId: "parent",
        status: "idle",
        entries,
        agentStatuses: new Map([["child", "idle"], ["grandchild", "closed"]]),
      }).safe,
    ).toBe(true);
  });

  test("archived/deleted descendants do not block, cycles terminate", () => {
    const entries = [
      ledgerEntry({ agentId: "parent" }),
      ledgerEntry({ agentId: "child", parentAgentId: "parent", archivedAt: "2026-11-01" }),
      ledgerEntry({ agentId: "gone", parentAgentId: "parent", deletedAt: "2026-11-01" }),
    ];
    const statuses = new Map([["child", "running"], ["gone", "running"]]);
    expect(
      evaluateAutoArchiveSafety({ agentId: "parent", status: "idle", entries, agentStatuses: statuses }).safe,
    ).toBe(true);

    const cyclic = [
      ledgerEntry({ agentId: "a", parentAgentId: "b" }),
      ledgerEntry({ agentId: "b", parentAgentId: "a" }),
    ];
    expect(
      evaluateAutoArchiveSafety({
        agentId: "a",
        status: "idle",
        entries: cyclic,
        agentStatuses: new Map([["a", "idle"], ["b", "idle"]]),
      }).safe,
    ).toBe(true);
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

  test("no workspace.create.before hook is registered (no request rewriting)", async () => {
    harness = await buildHarness({});
    expect(harness.handlers.has("workspace.create.before")).toBe(false);
  });

  test("agent.open.before records the agent but never restores workspaces", async () => {
    harness = await buildHarness({
      workspaces: [{ workspaceId: "ws-archived", archivedAt: "2026-11-01", background: false, metadata: null }],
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
    await invoke("agent.open.before", { request });
    await flush();
    expect(harness.ledger.get("agent-1")).toBeTruthy();
    expect(restorePaseoWorkspace).not.toHaveBeenCalled();
  });

  test("agent.turn.before records running status without restoring workspaces", async () => {
    harness = await buildHarness({
      workspaces: [{ workspaceId: "ws-1", archivedAt: "2026-11-01", background: false, metadata: null }],
    });
    await invoke("agent.turn.before", { agent: hookAgent("agent-1"), turnId: "t1" });
    await flush();
    expect(harness.ledger.get("agent-1")).toBeTruthy();
    expect(restorePaseoWorkspace).not.toHaveBeenCalled();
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

  test("workspace.archive.after skips running/error agents reported by live refresh() (P1/M1)", async () => {
    harness = await buildHarness({
      records: [
        diskRecord("a-running", { workspaceId: "ws-1" }),
        diskRecord("a-error", { workspaceId: "ws-1" }),
        diskRecord("a-init", { workspaceId: "ws-1" }),
        diskRecord("a-idle", { workspaceId: "ws-1" }),
      ],
    });
    harness.liveStatuses.set("a-running", "running");
    harness.liveStatuses.set("a-error", "error");
    harness.liveStatuses.set("a-init", "initializing");
    await invoke("workspace.archive.after", {
      workspace: { id: "ws-1", archivedAt: "2026-11-07" },
    });
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["a-idle"]);
  });

  test("refresh() failure is fail-closed: no archive, warning logged (P1)", async () => {
    harness = await buildHarness({
      records: [diskRecord("a-1", { workspaceId: "ws-1" })],
      refFactory: (id) => ({
        refresh: async () => {
          throw new Error("daemon unreachable");
        },
        archive: () => harness.archive(id),
      }),
    });
    await invoke("workspace.archive.after", {
      workspace: { id: "ws-1", archivedAt: "2026-11-07" },
    });
    expect(harness.archive).not.toHaveBeenCalled();
    const outcome = await harness.handle.archiveAgentSafely(harness.api, "a-1");
    expect(outcome).toMatchObject({ status: "skipped" });
  });

  test("refresh() returning null without any fallback status is fail-closed (P1)", async () => {
    harness = await buildHarness({
      records: [diskRecord("a-1", { workspaceId: "ws-1" })],
      refFactory: (id) => ({
        refresh: async () => null,
        current: () => null,
        archive: () => harness.archive(id),
      }),
    });
    await invoke("workspace.archive.after", {
      workspace: { id: "ws-1", archivedAt: "2026-11-07" },
    });
    expect(harness.archive).not.toHaveBeenCalled();
  });

  test("handles without refresh() fall back to current() then memory", async () => {
    const currentStatuses = new Map<string, string | null>([["a-current-running", "running"]]);
    harness = await buildHarness({
      records: [
        diskRecord("a-current-running", { workspaceId: "ws-1" }),
        diskRecord("a-current-idle", { workspaceId: "ws-1" }),
        diskRecord("a-memory-running", { workspaceId: "ws-1" }),
      ],
      refFactory: (id) => ({
        current: () => {
          const status = currentStatuses.get(id);
          return status ? { status } : null;
        },
        archive: () => harness.archive(id),
      }),
    });
    currentStatuses.set("a-current-idle", "idle");
    observeStatus("a-memory-running", "running");
    await flush();
    await invoke("workspace.archive.after", {
      workspace: { id: "ws-1", archivedAt: "2026-11-07" },
    });
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["a-current-idle"]);
  });

  test("a parent with a running descendant is never auto-archived (M1/P5)", async () => {
    harness = await buildHarness({
      records: [
        diskRecord("parent", { workspaceId: "ws-1" }),
        diskRecord("child", {
          workspaceId: "ws-2",
          labels: { "paseo.parent-agent-id": "parent" },
        }),
      ],
    });
    observeStatus("child", "running", { "paseo.parent-agent-id": "parent" });
    await flush();
    await invoke("workspace.archive.after", {
      workspace: { id: "ws-1", archivedAt: "2026-11-07" },
    });
    expect(harness.archive).not.toHaveBeenCalled();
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

  test("agent.archive.after never auto-archives running/initializing/error children (M1)", async () => {
    harness = await buildHarness({
      records: [
        diskRecord("parent"),
        diskRecord("child-running", { labels: { "paseo.parent-agent-id": "parent" } }),
        diskRecord("child-init", { labels: { "paseo.parent-agent-id": "parent" } }),
        diskRecord("child-error", { labels: { "paseo.parent-agent-id": "parent" } }),
        diskRecord("child-idle", { labels: { "paseo.parent-agent-id": "parent" } }),
      ],
    });
    harness.liveStatuses.set("child-running", "running");
    harness.liveStatuses.set("child-init", "initializing");
    harness.liveStatuses.set("child-error", "error");
    await invoke("agent.archive.after", {
      agent: hookAgent("parent"),
      archivedAt: "2026-11-07T00:00:00.000Z",
    });
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["child-idle"]);
  });
});

describe("exposed unified safe archive (reconciler injection contract)", () => {
  test("archiveAgentSafely archives idle and reports skipped reasons otherwise", async () => {
    harness = await buildHarness({ records: [diskRecord("a-idle"), diskRecord("a-running")] });
    harness.liveStatuses.set("a-running", "running");
    expect(await harness.handle.archiveAgentSafely(harness.api, "a-idle")).toEqual({
      status: "archived",
    });
    const skipped = await harness.handle.archiveAgentSafely(harness.api, "a-running");
    expect(skipped.status).toBe("skipped");
    if (skipped.status === "skipped") expect(skipped.reason).toContain("running");
    expect(harness.archive.mock.calls.map((call) => call[0])).toEqual(["a-idle"]);
  });
});

describe("deletion observation never hard-deletes in the background (P3)", () => {
  test("agent_update remove only marks the ledger pending_retry", async () => {
    const dsh = makeAdapter("dsh");
    harness = await buildHarness({ records: [diskRecord("agent-1")], adapters: [dsh] });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-1" },
    });
    await flush(150);
    expect(dsh.deleteNative).not.toHaveBeenCalled();
    expect(harness.ledger.get("agent-1")).toMatchObject({
      nativeSyncState: "pending_retry",
      deletedAt: expect.any(String),
      lastError: null,
    });
  });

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
    expect(harness.ledger.get("agent-1")?.deletedAt).toBe("2026-11-07T00:00:00.000Z");
  });

  test("unknown agents are ignored and shared sessions are never touched", async () => {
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

  test("a shared native session is only marked deleted, never pending_retry (layer 1)", async () => {
    const dsh = makeAdapter("dsh");
    harness = await buildHarness({
      records: [
        diskRecord("agent-gone"),
        diskRecord("agent-sharer", { persistence: { provider: "dsh", sessionId: "native-agent-gone" } }),
      ],
      adapters: [dsh],
    });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-gone" },
    });
    await flush(150);
    const entry = harness.ledger.get("agent-gone");
    expect(entry?.deletedAt).toEqual(expect.any(String));
    // The shared native session must not enter the pending-cleanup list.
    expect(entry?.nativeSyncState).toBe("active");
    expect(entry?.lastError).toBeNull();
    expect(dsh.deleteNative).not.toHaveBeenCalled();
    // The live sharer keeps its own state untouched.
    expect(harness.ledger.get("agent-sharer")).toMatchObject({
      deletedAt: null,
      nativeSyncState: "active",
    });
  });

  test("an unshared native session still becomes pending_retry on deletion", async () => {
    const dsh = makeAdapter("dsh");
    harness = await buildHarness({ records: [diskRecord("agent-solo")], adapters: [dsh] });
    harness.updateObserver.current!({
      type: "agent_update",
      payload: { kind: "remove", agentId: "agent-solo" },
    });
    await flush(150);
    expect(harness.ledger.get("agent-solo")).toMatchObject({
      nativeSyncState: "pending_retry",
      deletedAt: expect.any(String),
    });
  });
});

describe("low-frequency reconciliation only calibrates the ledger (P3)", () => {
  test("timer ticks never call deleteNative or ephemeral scans, even for pending retries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const deleteNative = vi.fn(async () => "deleted" as const);
    const scanEphemeralOrphans = vi.fn(async () => [
      { provider: "devin", nativeSessionId: "title-shell-1", reason: "title_generation_session", detail: null },
    ]);
    const devin = makeAdapter("devin", {
      capabilities: { softArchive: false, hardDelete: true, detectEphemeral: true },
      scanEphemeralOrphans,
      deleteNative,
    });
    const dsh = makeAdapter("dsh", { deleteNative });
    harness = await buildHarness({
      adapters: [devin, dsh],
      deps: { reconcileIntervalMs: 60_000 },
    });
    await harness.ledger.upsertFromRecord(diskRecord("agent-x"));
    await harness.ledger.patch("agent-x", {
      deletedAt: "2026-11-07T00:00:00.000Z",
      nativeSyncState: "pending_retry",
      retryCount: 1,
      lastError: "locked",
    });

    for (let tick = 0; tick < 5; tick += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await flush(80);
    }
    expect(deleteNative).not.toHaveBeenCalled();
    expect(scanEphemeralOrphans).not.toHaveBeenCalled();
    expect(harness.ledger.get("agent-x")).toMatchObject({
      nativeSyncState: "pending_retry",
      deletedAt: "2026-11-07T00:00:00.000Z",
    });
  });

  test("reconciliation still calibrates the ledger from disk", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    harness = await buildHarness({ deps: { reconcileIntervalMs: 60_000 } });
    harness.records.push(diskRecord("agent-new-on-disk"));
    await vi.advanceTimersByTimeAsync(60_000);
    await flush(120);
    expect(harness.ledger.get("agent-new-on-disk")).toBeTruthy();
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
    harness = await buildHarness({ adapters: [devin], deps: { reconcileIntervalMs: 60_000 } });
    harness.dispose();
    await flush(50);
    expect(harness.observationDispose).toHaveBeenCalled();
    for (const remover of harness.removers.values()) expect(remover).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    await flush(100);
    expect(scanEphemeralOrphans).not.toHaveBeenCalled();
  });
});