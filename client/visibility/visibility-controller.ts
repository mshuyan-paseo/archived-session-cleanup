import {
  PluginWorkspaceUnavailableError,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";

import {
  classifyCrossHostOrHiddenAgent,
  decideTabCloseAction,
  type VisibilityAgentSnapshot,
} from "./classify";

/**
 * Client-side visibility controller, built only on public plugin APIs.
 *
 * - Feature-detects `client.workspaceLayout`; older clients skip gracefully.
 * - Force-shows cross-host children and unarchived background helpers through
 *   `workspaceLayout.open(..., { intent: "background" })` (no focus stealing).
 * - Tracks monitored tabs through `layout.subscribe`, ignoring temporary
 *   `UNAVAILABLE_STATE` (`panes: [], tabs: []`) snapshots during reconnects;
 *   never auto-archives on tab disappearance, and moves running agents into a
 *   header capsule ("运行中协作会话 (N)") instead of losing track of them.
 *
 * All decision logic lives in ./classify.ts as pure functions.
 */

interface VisibilityAgentEntry {
  agent: VisibilityAgentSnapshot;
}

interface WireMessage {
  type?: string;
  payload?: { kind?: string; agent?: VisibilityAgentSnapshot; agentId?: string };
}

interface AgentsListResult {
  entries: VisibilityAgentEntry[];
  subscription?: {
    subscribe(observer: {
      snapshot?: (snapshot: AgentsListResult) => void;
      update?: (message: WireMessage) => void;
    }): () => void;
    release(): Promise<void>;
  };
}

interface OpenedTab {
  workspaceId: string;
  tabId: string;
}

export interface VisibilityControllerOptions {
  logger?: { warn: (...args: unknown[]) => void };
}

export function mountVisibilityController(
  client: PluginClientContext,
  options: VisibilityControllerOptions = {},
): () => void {
  // Older clients without the layout API keep the plugin fully functional.
  if (typeof client.workspaceLayout !== "function") return () => {};

  const log = options.logger ?? console;
  const abort = new AbortController();
  const activeAgents = new Map<string, VisibilityAgentSnapshot>();
  const closedByUser = new Set<string>();
  const monitoredAgents = new Set<string>();
  const openedTabs = new Map<string, OpenedTab>();
  const runningCollaborators = new Map<string, Set<string>>();
  const headerButtons = new Map<string, PluginButtonRegistration>();
  const layoutWatches = new Map<
    string,
    { unsubscribe: () => void; lastTabIds: Set<string> }
  >();
  let localServerId: string | null = null;
  let released = false;
  const subscriptionReleasers: Array<() => void> = [];

  function layoutOf(workspaceId: string): PluginWorkspaceLayout {
    return client.workspaceLayout(workspaceId);
  }

  function updateHeaderButton(workspaceId: string): void {
    const collaborators = runningCollaborators.get(workspaceId);
    if (!collaborators || collaborators.size === 0) {
      headerButtons.get(workspaceId)?.remove();
      headerButtons.delete(workspaceId);
      runningCollaborators.delete(workspaceId);
      return;
    }
    if (typeof client.addHeaderButton !== "function") return;
    const title = `运行中协作会话 (${collaborators.size})`;
    const button = {
      title,
      label: title,
      icon: "Users",
      behavior: {
        kind: "menu" as const,
        items: [
          {
            kind: "item" as const,
            id: "reopen-tabs",
            title: "重新打开标签页",
            icon: "PanelTopOpen",
            behavior: {
              kind: "action" as const,
              onPress: () => reopenCollaborators(workspaceId),
            },
          },
          {
            kind: "item" as const,
            id: "stop-and-archive",
            title: "停止并归档",
            icon: "Archive",
            behavior: {
              kind: "action" as const,
              onPress: () => stopAndArchiveCollaborators(workspaceId),
            },
          },
        ],
      },
    };
    const existing = headerButtons.get(workspaceId);
    if (existing) {
      existing.update(button);
    } else {
      try {
        headerButtons.set(
          workspaceId,
          client.addHeaderButton({ id: "running-collaborators", workspaceId, button }),
        );
      } catch (error) {
        log.warn("[visibility] header button registration failed", error);
      }
    }
  }

  function reopenCollaborators(workspaceId: string): void {
    const collaborators = runningCollaborators.get(workspaceId);
    if (!collaborators) return;
    for (const agentId of [...collaborators]) {
      const agent = activeAgents.get(agentId);
      collaborators.delete(agentId);
      if (agent && !agent.archivedAt) openTab(agent, "reveal");
    }
    updateHeaderButton(workspaceId);
  }

  function stopAndArchiveCollaborators(workspaceId: string): void {
    const collaborators = runningCollaborators.get(workspaceId);
    if (!collaborators) return;
    for (const agentId of [...collaborators]) {
      collaborators.delete(agentId);
      closedByUser.add(agentId);
      monitoredAgents.delete(agentId);
      openedTabs.delete(agentId);
      // Archive closes the provider session through Paseo core; no force-kill.
      void client.paseo.agents
        .ref(agentId)
        .archive()
        .catch((error) => log.warn("[visibility] collaborator archive failed", agentId, error));
    }
    updateHeaderButton(workspaceId);
  }

  function openTab(agent: VisibilityAgentSnapshot, intent: "background" | "reveal"): void {
    const workspaceId = agent.workspaceId;
    if (!workspaceId) return;
    try {
      const layout = layoutOf(workspaceId);
      watchLayout(workspaceId);
      const location = layout.open(
        { panelId: "paseo/agent", params: { agentId: agent.id } },
        { intent },
      );
      openedTabs.set(agent.id, { workspaceId, tabId: location.tabId });
      monitoredAgents.add(agent.id);
      // Track our own open deterministically instead of relying on the
      // change event arriving before the next layout diff.
      layoutWatches.get(workspaceId)?.lastTabIds.add(location.tabId);
    } catch (error) {
      if (!(error instanceof PluginWorkspaceUnavailableError)) {
        log.warn("[visibility] opening agent tab failed", agent.id, error);
      }
    }
  }

  function watchLayout(workspaceId: string): void {
    if (layoutWatches.has(workspaceId)) return;
    try {
      const layout = layoutOf(workspaceId);
      // One shared watch object: the listener reassigns watch.lastTabIds so
      // openTab always adds to the live Set, never a stale closure capture.
      const watch = {
        unsubscribe: () => {},
        lastTabIds: new Set(layout.get().tabs.map((tab) => tab.id)),
      };
      watch.unsubscribe = layout.subscribe(() => {
        if (released) return;
        const state = layout.get();
        // Paseo returns UNAVAILABLE_STATE ({ panes: [], tabs: [] }) during relay
        // reconnects or store hydration; skip diffing so nothing is falsely
        // treated as closed while the workspace layout is temporarily offline.
        if (state.panes.length === 0 && state.tabs.length === 0) return;
        const currentTabIds = new Set(state.tabs.map((tab) => tab.id));
        for (const tabId of watch.lastTabIds) {
          if (!currentTabIds.has(tabId)) handleTabClosed(workspaceId, tabId);
        }
        // A collaborator whose tab is open again leaves the capsule.
        const collaborators = runningCollaborators.get(workspaceId);
        if (collaborators) {
          for (const agentId of [...collaborators]) {
            const reopened = state.tabs.some(
              (tab) => tab.panelId === "paseo/agent" && tab.params.agentId === agentId,
            );
            if (reopened) collaborators.delete(agentId);
          }
          updateHeaderButton(workspaceId);
        }
        watch.lastTabIds = currentTabIds;
      });
      layoutWatches.set(workspaceId, watch);
    } catch (error) {
      if (!(error instanceof PluginWorkspaceUnavailableError)) {
        log.warn("[visibility] layout watch failed", workspaceId, error);
      }
    }
  }

  function handleTabClosed(workspaceId: string, tabId: string): void {
    let closedAgentId: string | null = null;
    for (const [agentId, opened] of openedTabs) {
      if (opened.tabId === tabId && opened.workspaceId === workspaceId) {
        closedAgentId = agentId;
        break;
      }
    }
    if (!closedAgentId) return;
    openedTabs.delete(closedAgentId);
    const agent = activeAgents.get(closedAgentId);
    const action = decideTabCloseAction(agent, monitoredAgents.has(closedAgentId));
    monitoredAgents.delete(closedAgentId);
    if (action === "keep-running") {
      let collaborators = runningCollaborators.get(workspaceId);
      if (!collaborators) {
        collaborators = new Set();
        runningCollaborators.set(workspaceId, collaborators);
      }
      collaborators.add(closedAgentId);
      updateHeaderButton(workspaceId);
    } else if (agent && !agent.archivedAt) {
      // Remember that the user dismissed the auto-opened tab so subsequent
      // snapshots do not spam-reopen it, while leaving the agent unarchived.
      closedByUser.add(closedAgentId);
    }
  }

  function reevaluateVisibility(): void {
    if (released) return;
    for (const agent of activeAgents.values()) {
      const classification = classifyCrossHostOrHiddenAgent(
        agent,
        activeAgents,
        localServerId,
      );
      if (
        classification.needsVisibility &&
        !closedByUser.has(agent.id) &&
        !openedTabs.has(agent.id)
      ) {
        openTab(agent, "background");
      }
    }
  }

  function applySnapshot(entries: readonly VisibilityAgentEntry[]): void {
    activeAgents.clear();
    for (const entry of entries) {
      activeAgents.set(entry.agent.id, entry.agent);
    }
    for (const agentId of [...openedTabs.keys()]) {
      const agent = activeAgents.get(agentId);
      if (!agent || agent.archivedAt) {
        openedTabs.delete(agentId);
        monitoredAgents.delete(agentId);
      }
    }
    reevaluateVisibility();
  }

  function applyUpdate(message: WireMessage): void {
    if (released || message.type !== "agent_update" || !message.payload) return;
    if (message.payload.kind === "remove" && message.payload.agentId) {
      const agentId = message.payload.agentId;
      activeAgents.delete(agentId);
      openedTabs.delete(agentId);
      monitoredAgents.delete(agentId);
      for (const [workspaceId, collaborators] of runningCollaborators) {
        if (collaborators.delete(agentId)) updateHeaderButton(workspaceId);
      }
      return;
    }
    const agent = message.payload.agent;
    if (!agent) return;
    activeAgents.set(agent.id, agent);
    if (agent.archivedAt) {
      openedTabs.delete(agent.id);
      monitoredAgents.delete(agent.id);
      closedByUser.delete(agent.id);
    }
    // Finished collaborators leave the capsule automatically.
    for (const [workspaceId, collaborators] of runningCollaborators) {
      if (
        collaborators.has(agent.id) &&
        agent.status !== "running" &&
        agent.status !== "initializing"
      ) {
        collaborators.delete(agent.id);
        updateHeaderButton(workspaceId);
      }
    }
    reevaluateVisibility();
  }

  void (async () => {
    try {
      const paseo = client.paseo;
      if (paseo?.hosts && typeof paseo.hosts.list === "function") {
        try {
          const directory = (await paseo.hosts.list()) as unknown as {
            self?: { serverId?: string };
          };
          localServerId = directory?.self?.serverId ?? null;
        } catch {
          // Fall back to label-presence / parent-absence classification.
          localServerId = null;
        }
      }
      if (!paseo?.agents || typeof paseo.agents.list !== "function") return;
      const listed = (await paseo.agents.list({
        filter: { includeArchived: false, includeBackground: true },
        subscribe: {},
        signal: abort.signal,
      })) as unknown as AgentsListResult;
      if (released) return;
      if (listed.subscription) {
        const subscription = listed.subscription;
        subscriptionReleasers.push(() => void subscription.release().catch(() => {}));
        subscription.subscribe({
          snapshot: (snapshot) => applySnapshot(snapshot.entries),
          update: (message) => applyUpdate(message),
        });
      }
      applySnapshot(listed.entries);
    } catch (error) {
      if (!abort.signal.aborted) {
        log.warn("[visibility] agent observation failed", error);
      }
    }
  })();

  return () => {
    if (released) return;
    released = true;
    abort.abort();
    for (const release of subscriptionReleasers) {
      try {
        release();
      } catch {
        // already released
      }
    }
    for (const watch of layoutWatches.values()) {
      try {
        watch.unsubscribe();
      } catch {
        // already released
      }
    }
    layoutWatches.clear();
    for (const button of headerButtons.values()) {
      try {
        button.remove();
      } catch {
        // already removed
      }
    }
    headerButtons.clear();
  };
}