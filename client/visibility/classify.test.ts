import { describe, expect, test } from "vitest";

import {
  classifyCrossHostOrHiddenAgent,
  decideTabCloseAction,
  parentAgentIdOf,
  parentServerIdOf,
  PARENT_AGENT_LABEL,
  PARENT_SERVER_LABEL,
  type VisibilityAgentSnapshot,
} from "./classify";

function agent(overrides: Partial<VisibilityAgentSnapshot> = {}): VisibilityAgentSnapshot {
  return { id: "agent-1", workspaceId: "ws-1", status: "idle", ...overrides };
}

describe("parent label extraction", () => {
  test("reads the public paseo parent labels", () => {
    const a = agent({
      labels: { [PARENT_AGENT_LABEL]: "parent-1", [PARENT_SERVER_LABEL]: "server-2" },
    });
    expect(parentAgentIdOf(a)).toBe("parent-1");
    expect(parentServerIdOf(a)).toBe("server-2");
  });

  test("missing or empty labels yield null", () => {
    expect(parentAgentIdOf(agent())).toBeNull();
    expect(parentServerIdOf(agent({ labels: {} }))).toBeNull();
    expect(parentAgentIdOf(agent({ labels: { [PARENT_AGENT_LABEL]: "" } }))).toBeNull();
  });
});

describe("classifyCrossHostOrHiddenAgent", () => {
  const empty = new Map<string, VisibilityAgentSnapshot>();

  test("archived agents never need visibility", () => {
    const a = agent({ archivedAt: "2026-11-07", background: true, labels: { [PARENT_SERVER_LABEL]: "remote" } });
    expect(classifyCrossHostOrHiddenAgent(a, empty, "local")).toEqual({
      crossHostChild: false,
      hiddenBackground: false,
      needsVisibility: false,
    });
  });

  test("cross-host child: parent server differs from the local host", () => {
    const a = agent({ labels: { [PARENT_SERVER_LABEL]: "remote-server" } });
    const result = classifyCrossHostOrHiddenAgent(a, empty, "local-server");
    expect(result.crossHostChild).toBe(true);
    expect(result.needsVisibility).toBe(true);
  });

  test("same-host child with a live parent is not cross-host", () => {
    const parent = agent({ id: "parent-1" });
    const map = new Map([["parent-1", parent]]);
    const a = agent({
      labels: { [PARENT_SERVER_LABEL]: "local-server", [PARENT_AGENT_LABEL]: "parent-1" },
    });
    const result = classifyCrossHostOrHiddenAgent(a, map, "local-server");
    expect(result.crossHostChild).toBe(false);
    expect(result.needsVisibility).toBe(false);
  });

  test("orphan child: parent absent from the local active set", () => {
    const a = agent({ labels: { [PARENT_AGENT_LABEL]: "missing-parent" } });
    expect(classifyCrossHostOrHiddenAgent(a, empty, "local-server").crossHostChild).toBe(true);
  });

  test("unknown local host falls back to label presence", () => {
    const a = agent({ labels: { [PARENT_SERVER_LABEL]: "some-server" } });
    expect(classifyCrossHostOrHiddenAgent(a, empty, null).crossHostChild).toBe(true);
    expect(classifyCrossHostOrHiddenAgent(agent(), empty, null).crossHostChild).toBe(false);
  });

  test("unarchived background helpers are hidden and need visibility", () => {
    const result = classifyCrossHostOrHiddenAgent(agent({ background: true }), empty, "local-server");
    expect(result.hiddenBackground).toBe(true);
    expect(result.needsVisibility).toBe(true);
  });

  test("visibility requires a workspace to open the tab in", () => {
    expect(
      classifyCrossHostOrHiddenAgent(agent({ background: true, workspaceId: null }), empty, "local")
        .needsVisibility,
    ).toBe(false);
    expect(
      classifyCrossHostOrHiddenAgent(agent({ background: true, workspaceId: "" }), empty, "local")
        .needsVisibility,
    ).toBe(false);
  });

  test("plain local foreground agents stay untouched", () => {
    expect(classifyCrossHostOrHiddenAgent(agent(), empty, "local-server")).toEqual({
      crossHostChild: false,
      hiddenBackground: false,
      needsVisibility: false,
    });
  });
});

describe("decideTabCloseAction", () => {
  test.each([
    ["idle", "archive"],
    ["closed", "archive"],
    ["running", "keep-running"],
    ["initializing", "keep-running"],
    ["error", "ignore"],
  ] as const)("monitored %s agent -> %s", (status, expected) => {
    expect(decideTabCloseAction(agent({ status }), true)).toBe(expected);
  });

  test("unmonitored tabs, missing agents and archived agents are ignored", () => {
    expect(decideTabCloseAction(agent(), false)).toBe("ignore");
    expect(decideTabCloseAction(undefined, true)).toBe("ignore");
    expect(decideTabCloseAction(agent({ archivedAt: "2026-11-07" }), true)).toBe("ignore");
  });
});