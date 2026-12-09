import { afterEach, describe, expect, test, vi } from "vitest";
import { PluginWorkspaceUnavailableError, type PluginClientContext } from "@getpaseo/plugin/client";

import { mountVisibilityController } from "./visibility-controller";
import type { VisibilityAgentSnapshot } from "./classify";

const flush = async (ms = 30) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

interface FakeTab {
  id: string;
  paneId: string | null;
  panelId: string;
  params: Record<string, string | number | undefined>;
  locations: string[];
  title: string;
  modified: boolean;
}

interface FakeLayout {
  open: ReturnType<typeof vi.fn>;
  get: () => { tabs: FakeTab[]; panes: unknown[]; focusedPaneId: null; focusedTabId: null; explorer: { visible: false } };
  subscribe: (listener: () => void) => () => void;
  tabs: FakeTab[];
  listeners: Array<() => void>;
  closeTab: (tabId: string) => void;
  addTab: (tab: FakeTab) => void;
  emitUnavailable: (runWhileUnavailable?: () => void) => void;
}

function makeAgent(overrides: Partial<VisibilityAgentSnapshot> = {}): VisibilityAgentSnapshot {
  return { id: "agent-1", workspaceId: "ws-1", status: "idle", ...overrides };
}

function makeHarness(entries: VisibilityAgentSnapshot[] = []) {
  const layouts = new Map<string, FakeLayout>();
  const openCalls: Array<{ workspaceId: string; target: unknown; options: unknown }> = [];
  const archived: string[] = [];
  const headerButtons = new Map<
    string,
    { contribution: { button: { title: string; behavior: { kind: string; items?: Array<{ id: string; behavior: { onPress: () => void } }> } } }; update: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }
  >();
  let observer: { snapshot?: (s: { entries: Array<{ agent: VisibilityAgentSnapshot }> }) => void; update?: (m: unknown) => void } | null = null;
  let currentEntries = entries.map((agent) => ({ agent }));
  let unavailable = false;

  function layoutOf(workspaceId: string): FakeLayout {
    let layout = layouts.get(workspaceId);
    if (!layout) {
      const tabs: FakeTab[] = [];
      const listeners: Array<() => void> = [];
      let layoutUnavailable = false;
      layout = {
        tabs,
        listeners,
        open: vi.fn((target: { params?: { agentId?: string } }, options: unknown) => {
          if (unavailable) throw new PluginWorkspaceUnavailableError("workspace not on this host");
          const tabId = `tab-${target.params?.agentId ?? "unknown"}`;
          openCalls.push({ workspaceId, target, options });
          if (!tabs.some((tab) => tab.id === tabId)) {
            tabs.push({
              id: tabId,
              paneId: "main",
              panelId: "paseo/agent",
              params: { agentId: target.params?.agentId },
              locations: ["workspace"],
              title: "Agent",
              modified: false,
            });
            // Real Paseo notifies layout subscribers after every change.
            for (const listener of [...listeners]) listener();
          }
          return { tabId, paneId: "main" };
        }),
        get: () =>
          layoutUnavailable
            ? { tabs: [], panes: [], focusedPaneId: null, focusedTabId: null, explorer: { visible: false } }
            : {
                tabs,
                panes: [{ id: "main", kind: "main", tabIds: tabs.map((t) => t.id), activeTabId: tabs[0]?.id ?? null }],
                focusedPaneId: null,
                focusedTabId: null,
                explorer: { visible: false },
              },
        subscribe: (listener: () => void) => {
          listeners.push(listener);
          return () => {
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
          };
        },
        closeTab: (tabId: string) => {
          const index = tabs.findIndex((tab) => tab.id === tabId);
          if (index >= 0) tabs.splice(index, 1);
          for (const listener of [...listeners]) listener();
        },
        addTab: (tab: FakeTab) => {
          tabs.push(tab);
          for (const listener of [...listeners]) listener();
        },
        emitUnavailable: () => {
          layoutUnavailable = true;
          for (const listener of [...listeners]) listener();
          layoutUnavailable = false;
          for (const listener of [...listeners]) listener();
        },
      };
      layouts.set(workspaceId, layout);
    }
    return layout;
  }

  const client = {
    workspaceLayout: (workspaceId: string) => layoutOf(workspaceId),
    addHeaderButton: vi.fn((contribution: { workspaceId: string; button: { title: string; behavior: { kind: string; items?: Array<{ id: string; behavior: { onPress: () => void } }> } } }) => {
      const registration = {
        contribution,
        update: vi.fn((patch: { title?: string }) => {
          if (patch.title) registration.contribution.button.title = patch.title;
        }),
        remove: vi.fn(() => headerButtons.delete(contribution.workspaceId)),
      };
      headerButtons.set(contribution.workspaceId, registration);
      return registration;
    }),
    paseo: {
      hosts: { list: vi.fn(async () => ({ self: { serverId: "local-server", label: "Local" }, hosts: [] })) },
      agents: {
        list: vi.fn(async () => ({
          entries: currentEntries,
          subscription: {
            subscribe: (o: typeof observer) => {
              observer = o;
              return () => {};
            },
            release: vi.fn(async () => {}),
          },
        })),
        ref: (agentId: string) => ({
          archive: vi.fn(async () => {
            archived.push(agentId);
            return { archivedAt: "2026-11-07T00:00:00.000Z" };
          }),
        }),
      },
    },
  };

  return {
    client: client as unknown as PluginClientContext,
    rawClient: client,
    layouts,
    layoutOf,
    openCalls,
    archived,
    headerButtons,
    observer: () => observer,
    setEntries: (agents: VisibilityAgentSnapshot[]) => {
      currentEntries = agents.map((agent) => ({ agent }));
    },
    emitUpdate: (message: unknown) => observer?.update?.(message),
    setUnavailable: (value: boolean) => {
      unavailable = value;
    },
  };
}

let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

async function mount(harness: ReturnType<typeof makeHarness>) {
  const cleanup = mountVisibilityController(harness.client, { logger: { warn: () => {} } });
  cleanups.push(cleanup);
  await flush();
  return cleanup;
}

describe("mountVisibilityController", () => {
  test("older clients without workspaceLayout skip gracefully", async () => {
    const harness = makeHarness();
    const oldClient = { ...harness.rawClient, workspaceLayout: undefined } as unknown as PluginClientContext;
    const cleanup = mountVisibilityController(oldClient, { logger: { warn: () => {} } });
    await flush();
    expect(harness.openCalls).toHaveLength(0);
    expect(() => cleanup()).not.toThrow();
  });

  test("opens cross-host children and background helpers in background tabs", async () => {
    const harness = makeHarness([
      makeAgent({ id: "cross-child", labels: { "paseo.parent-server-id": "remote-server" } }),
      makeAgent({ id: "hidden-helper", background: true }),
      makeAgent({ id: "plain-local" }),
    ]);
    await mount(harness);
    expect(harness.openCalls.map((call) => (call.target as { params: { agentId: string } }).params.agentId).sort()).toEqual([
      "cross-child",
      "hidden-helper",
    ]);
    for (const call of harness.openCalls) {
      expect(call.target).toMatchObject({ panelId: "paseo/agent" });
      expect(call.options).toMatchObject({ intent: "background" });
    }
  });

  test("PluginWorkspaceUnavailableError is swallowed without crashing", async () => {
    const harness = makeHarness([makeAgent({ id: "a", background: true })]);
    harness.setUnavailable(true);
    await mount(harness);
    expect(harness.openCalls).toHaveLength(0);
  });

  test("closing a monitored idle tab never auto-archives and does not reopen it", async () => {
    const harness = makeHarness([makeAgent({ id: "idle-agent", background: true })]);
    await mount(harness);
    const layout = harness.layoutOf("ws-1");
    expect(layout.tabs.map((tab) => tab.id)).toContain("tab-idle-agent");

    layout.closeTab("tab-idle-agent");
    await flush();
    expect(harness.archived).toEqual([]);

    // The agent still appears in a later snapshot: the user's dismissal sticks.
    harness.emitUpdate({ type: "agent_update", payload: { kind: "upsert", agent: makeAgent({ id: "idle-agent", background: true }) } });
    await flush();
    expect(harness.openCalls.filter((call) => (call.target as { params: { agentId: string } }).params.agentId === "idle-agent")).toHaveLength(1);
  });

  test("UNAVAILABLE_STATE during reconnect never triggers close handling, archives, or capsule entries", async () => {
    const harness = makeHarness([
      makeAgent({ id: "idle-child", labels: { "paseo.parent-server-id": "remote-server" }, status: "idle" }),
      makeAgent({ id: "running-child", labels: { "paseo.parent-server-id": "remote-server" }, status: "running" }),
    ]);
    await mount(harness);
    const layout = harness.layoutOf("ws-1");
    layout.emitUnavailable();
    await flush();

    expect(harness.archived).toEqual([]);
    expect(harness.headerButtons.has("ws-1")).toBe(false);
  });

  test("closing a running tab keeps the agent alive and shows the header capsule", async () => {
    const harness = makeHarness([
      makeAgent({ id: "runner", background: true, status: "running" }),
    ]);
    await mount(harness);
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();

    expect(harness.archived).toEqual([]);
    const button = harness.headerButtons.get("ws-1");
    expect(button).toBeTruthy();
    expect(button!.contribution.button.title).toContain("运行中协作会话 (1)");
    const items = button!.contribution.button.behavior.items ?? [];
    expect(items.map((item) => item.id)).toEqual(["reopen-tabs", "stop-and-archive"]);
  });

  test("the capsule reopen action restores the tab and removes the button", async () => {
    const harness = makeHarness([makeAgent({ id: "runner", background: true, status: "running" })]);
    await mount(harness);
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();
    const button = harness.headerButtons.get("ws-1")!;
    const reopen = button.contribution.button.behavior.items!.find((item) => item.id === "reopen-tabs")!;
    reopen.behavior.onPress();
    await flush();
    expect(harness.layoutOf("ws-1").tabs.map((tab) => tab.id)).toContain("tab-runner");
    expect(harness.headerButtons.has("ws-1")).toBe(false);
    expect(button.remove).toHaveBeenCalled();
  });

  test("the capsule stop-and-archive action archives without force-killing", async () => {
    const harness = makeHarness([makeAgent({ id: "runner", background: true, status: "running" })]);
    await mount(harness);
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();
    const button = harness.headerButtons.get("ws-1")!;
    const stop = button.contribution.button.behavior.items!.find((item) => item.id === "stop-and-archive")!;
    stop.behavior.onPress();
    await flush();
    expect(harness.archived).toEqual(["runner"]);
    expect(harness.headerButtons.has("ws-1")).toBe(false);
  });

  test("a finished collaborator leaves the capsule automatically", async () => {
    const harness = makeHarness([makeAgent({ id: "runner", background: true, status: "running" })]);
    await mount(harness);
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();
    expect(harness.headerButtons.has("ws-1")).toBe(true);

    harness.emitUpdate({
      type: "agent_update",
      payload: { kind: "upsert", agent: makeAgent({ id: "runner", background: true, status: "idle" }) },
    });
    await flush();
    expect(harness.headerButtons.has("ws-1")).toBe(false);
  });

  test("agent removal clears monitoring state", async () => {
    const harness = makeHarness([makeAgent({ id: "runner", background: true, status: "running" })]);
    await mount(harness);
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();
    harness.emitUpdate({ type: "agent_update", payload: { kind: "remove", agentId: "runner" } });
    await flush();
    expect(harness.headerButtons.has("ws-1")).toBe(false);
  });

  test("sequential opens in one workspace stay tracked: closing the second running tab puts it in capsule", async () => {
    const harness = makeHarness([
      makeAgent({ id: "a1", background: true, status: "running" }),
      makeAgent({ id: "a2", background: true, status: "running" }),
    ]);
    await mount(harness);
    const layout = harness.layoutOf("ws-1");
    expect(layout.tabs.map((tab) => tab.id).sort()).toEqual(["tab-a1", "tab-a2"]);

    // The first open already fired a layout change event; the second open
    // must still be tracked by the live watch Set without touching idle agents.
    layout.closeTab("tab-a2");
    await flush();
    expect(harness.archived).toEqual([]);
    expect(harness.headerButtons.get("ws-1")?.contribution.button.title).toContain("运行中协作会话 (1)");

    layout.closeTab("tab-a1");
    await flush();
    expect(harness.archived).toEqual([]);
    expect(harness.headerButtons.get("ws-1")?.contribution.button.title).toContain("运行中协作会话 (2)");
  });

  test("cleanup releases subscriptions and buttons", async () => {
    const harness = makeHarness([makeAgent({ id: "runner", background: true, status: "running" })]);
    const cleanup = await mount(harness);
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();
    cleanup();
    expect(harness.headerButtons.size).toBe(0);
    // Layout listeners detached: closing another tab triggers nothing.
    harness.archived.length = 0;
    harness.layoutOf("ws-1").closeTab("tab-runner");
    await flush();
    expect(harness.archived).toEqual([]);
  });
});