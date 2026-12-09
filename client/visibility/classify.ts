/**
 * Pure visibility decision logic. No SDK, DOM or platform imports — fully
 * unit-testable outside Electron.
 */

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const PARENT_SERVER_LABEL = "paseo.parent-server-id";

/** The agent fields visibility decisions need (subset of the Paseo snapshot). */
export interface VisibilityAgentSnapshot {
  id: string;
  workspaceId?: string | null;
  status: string;
  background?: boolean;
  archivedAt?: string | null;
  labels?: Readonly<Record<string, string>> | null;
}

export function parentAgentIdOf(agent: VisibilityAgentSnapshot): string | null {
  const value = agent.labels?.[PARENT_AGENT_LABEL];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parentServerIdOf(agent: VisibilityAgentSnapshot): string | null {
  const value = agent.labels?.[PARENT_SERVER_LABEL];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export interface VisibilityClassification {
  crossHostChild: boolean;
  hiddenBackground: boolean;
  needsVisibility: boolean;
}

/**
 * Identify sessions that must stay visible in the client:
 * a) cross-host children — `paseo.parent-server-id` differs from the local
 *    host (or cannot be verified because the local id is unknown), or the
 *    parent agent is absent from the local active set;
 * b) unarchived `background: true` helpers hidden from tabs and lists.
 * Archived agents never need visibility.
 */
export function classifyCrossHostOrHiddenAgent(
  agent: VisibilityAgentSnapshot,
  activeAgentsMap: ReadonlyMap<string, VisibilityAgentSnapshot>,
  localServerId: string | null,
): VisibilityClassification {
  if (agent.archivedAt) {
    return { crossHostChild: false, hiddenBackground: false, needsVisibility: false };
  }
  const parentServerId = parentServerIdOf(agent);
  const parentAgentId = parentAgentIdOf(agent);
  const crossHostChild =
    (parentServerId !== null &&
      (localServerId === null || parentServerId !== localServerId)) ||
    (parentAgentId !== null && !activeAgentsMap.has(parentAgentId));
  const hiddenBackground = agent.background === true;
  const hasWorkspace =
    typeof agent.workspaceId === "string" && agent.workspaceId.length > 0;
  return {
    crossHostChild,
    hiddenBackground,
    needsVisibility: (crossHostChild || hiddenBackground) && hasWorkspace,
  };
}

export type TabCloseAction = "keep-running" | "ignore";

/**
 * Decide what a closed/hidden monitored tab triggers:
 * - running/initializing agents surface in the workspace header capsule so
 *   collaborators are never silently lost;
 * - idle/closed/other agents are never auto-archived on layout changes (layout
 *   disconnects, UNAVAILABLE_STATE blips, compact mode switches, or remote
 *   multi-client layout sync must never archive an active or steerable session).
 */
export function decideTabCloseAction(
  agent: VisibilityAgentSnapshot | undefined,
  monitored: boolean,
): TabCloseAction {
  if (!monitored || !agent || agent.archivedAt) return "ignore";
  if (agent.status === "running" || agent.status === "initializing") return "keep-running";
  return "ignore";
}