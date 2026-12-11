import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

import { ArchivedCleanupScreen, CLIENT_BATCH_SIZE } from "./cleanup-screen";
import { PLUGIN_VERSION } from "../shared/version";
import {
  MAX_BATCH_SIZE,
  type AuditCategory,
  type CleanupResult,
  type ConsistencyRepairReport,
  type RepairResult,
  type UnarchiveResult,
} from "../shared/contracts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const harness = vi.hoisted(() => {
  const state: {
    items: Array<{
      agentId: string;
      provider: string;
      title: string | null;
      cwd: string;
      archivedAt: string;
    }>;
    listCalls: number;
    listCallsAtOpen: number | null;
    emitUpdate: (() => void) | null;
    auditWarnings: string[];
    hardTargets: string[];
    unarchiveResults: UnarchiveResult[];
  } = {
    items: [],
    listCalls: 0,
    listCallsAtOpen: null,
    emitUpdate: null,
    auditWarnings: [],
    hardTargets: ["shell-1", "shell-2"],
    unarchiveResults: [],
  };
  const listRpc = async () => {
    state.listCalls += 1;
    return { items: state.items };
  };
  const cleanupRpc = vi.fn(async (_input: { agentIds: string[] }) => ({
    results: [] as CleanupResult[],
  }));
  const unarchiveRpc = vi.fn(async () => ({ results: state.unarchiveResults }));
  // Records how many list refreshes had completed when the host navigated,
  // so tests can prove the list is reloaded before the session is opened.
  const openAgent = vi.fn((_input: { agentId: string; serverId?: string }) => {
    state.listCallsAtOpen = state.listCalls;
  });
  const toastShow = vi.fn();
  const toastError = vi.fn();
  const auditRpc = vi.fn(async () => ({
    generatedAt: "2026-11-07T00:00:00.000Z",
    counts: {
      orphanWorkspaceAgents: 2,
      crossHostOrphanChildren: 1,
      ephemeralOrphans: 3,
      uncleanedNativeResiduals: 1,
    },
    orphanWorkspaceAgents: [
      {
        agentId: "orphan-1",
        provider: "codex",
        title: null,
        workspaceId: "ws-archived",
        reason: "workspace_archived" as const,
      },
    ],
    crossHostOrphanChildren: [],
    ephemeralOrphans: [],
    uncleanedNativeResiduals: [],
    warnings: state.auditWarnings,
  }));
  const repairRpc = vi.fn(
    async (input: {
      categories: AuditCategory[];
      dryRun: boolean;
      confirmTargetIds?: string[];
    }): Promise<ConsistencyRepairReport> => {
      const category = input.categories[0]!;
      if (category === "ephemeralOrphans" || category === "uncleanedNativeResiduals") {
        const targets = state.hardTargets;
        if (input.dryRun) {
          return {
            dryRun: true,
            results: targets.map((targetId) => ({
              category,
              targetId,
              action: "delete",
              status: "planned" as const,
              error: null,
            })),
          };
        }
        const confirmed = input.confirmTargetIds ?? [];
        if (confirmed.length === 0) {
          return {
            dryRun: false,
            results: targets.map((targetId) => ({
              category,
              targetId,
              action: "delete",
              status: "failed" as const,
              error: "confirm required",
            })),
          };
        }
        return {
          dryRun: false,
          results: targets
            .filter((targetId) => confirmed.includes(targetId))
            .map((targetId) => ({
              category,
              targetId,
              action: "delete",
              status: "repaired" as const,
              error: null,
            })),
        };
      }
      return {
        dryRun: input.dryRun,
        results: [
          {
            category,
            targetId: "orphan-1",
            action: "归档所属工作区已归档或缺失的会话",
            status: input.dryRun ? ("planned" as const) : ("repaired" as const),
            error: null,
          },
        ],
      };
    },
  );
  const subscription = {
    release: async () => {},
    subscribe: ({ update }: { update: () => void }) => {
      state.emitUpdate = update;
    },
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: [], subscription }),
    },
  };
  return {
    auditRpc,
    cleanupRpc,
    listRpc,
    openAgent,
    paseo,
    repairRpc,
    state,
    toastError,
    toastShow,
    unarchiveRpc,
  };
});

vi.mock("@getpaseo/plugin/client", () => {
  return {
    usePaseo: () => harness.paseo,
    useRpc: (contract: { name: string }) => {
      if (contract.name === "archived-cleanup.list") return harness.listRpc;
      if (contract.name === "archived-cleanup.cleanup") return harness.cleanupRpc;
      if (contract.name === "archived-cleanup.audit") return harness.auditRpc;
      if (contract.name === "archived-cleanup.repair") return harness.repairRpc;
      return harness.unarchiveRpc;
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  // One stable object: the screen keeps `toast` in callback dependencies.
  const toast = { show: harness.toastShow, error: harness.toastError };
  return {
    Icon: "Icon",
    ScrollView: "ScrollView",
    SettingsAction: "SettingsAction",
    SettingsCard: "SettingsCard",
    SettingsRow: "SettingsRow",
    useToast: () => toast,
    // Render the trailing slot like the real component so header actions
    // are reachable in tests.
    SettingsSection: (props: { trailing?: ReactNode; children?: ReactNode }) =>
      React.createElement("SettingsSection", props, props.trailing, props.children),
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  View: "View",
}));

beforeEach(() => {
  harness.state.items = [];
  harness.state.listCalls = 0;
  harness.state.emitUpdate = null;
  harness.state.auditWarnings = [];
  harness.state.hardTargets = ["shell-1", "shell-2"];
  harness.state.listCallsAtOpen = null;
  harness.state.unarchiveResults = [];
  harness.auditRpc.mockClear();
  harness.repairRpc.mockClear();
  harness.cleanupRpc.mockClear();
  harness.openAgent.mockClear();
  harness.unarchiveRpc.mockClear();
  harness.toastShow.mockReset();
  harness.toastError.mockReset();
});

test.each([
  { compact: false, platform: "web" as const },
  { compact: true, platform: "ios" as const },
  { compact: true, platform: "android" as const },
])("keeps the archived session list in a vertical scroll owner on %o", async (layout) => {
  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <ArchivedCleanupScreen
        theme={{
          colors: {
            accent: "#00ff00",
            accentForeground: "#000000",
            border: "#333333",
            foreground: "#ffffff",
            foregroundMuted: "#aaaaaa",
            statusDanger: "#ff0000",
            statusSuccess: "#00aa00",
            statusWarning: "#ffaa00",
            surface0: "#000000",
            surface1: "#111111",
            surface2: "#222222",
          },
        }}
        host={{ id: "host", label: "Host" }}
        layout={layout}
      />,
    );
  });

  const scrollView = renderer!.root.findByProps({
    testID: "archived-session-scroll",
  });
  expect(scrollView.props.style).toMatchObject({ flex: 1, minHeight: 0 });
  expect(scrollView.props.contentContainerStyle).toMatchObject({ flexGrow: 1 });
  expect(scrollView.props.nestedScrollEnabled).toBe(true);
  expect(scrollView.props.keyboardShouldPersistTaps).toBe("handled");
  expect(renderer!.root.findByProps({ testID: "archived-session-host" }).props).toMatchObject({
    label: "Host",
    hint: expect.stringContaining(PLUGIN_VERSION),
  });

  await act(async () => renderer!.unmount());
});

test("refreshes an open screen when another client changes agent records", async () => {
  harness.state.items = [
    {
      agentId: "archived-agent",
      provider: "codex",
      title: "Archived elsewhere",
      cwd: "C:\\workspace",
      archivedAt: "2026-11-05T00:00:00.000Z",
    },
  ];
  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <ArchivedCleanupScreen
        theme={{
          colors: {
            accent: "#00ff00",
            accentForeground: "#000000",
            border: "#333333",
            foreground: "#ffffff",
            foregroundMuted: "#aaaaaa",
            statusDanger: "#ff0000",
            statusSuccess: "#00aa00",
            statusWarning: "#ffaa00",
            surface0: "#000000",
            surface1: "#111111",
            surface2: "#222222",
          },
        }}
        host={{ id: "host", label: "Host" }}
        layout={{ compact: true, platform: "ios" }}
      />,
    );
  });

  expect(harness.state.listCalls).toBe(1);
  expect(
    renderer!.root.findAllByProps({
      testID: "archived-session-archived-agent",
    }),
  ).toHaveLength(1);

  harness.state.items = [];
  await act(async () => {
    harness.state.emitUpdate?.();
    await new Promise((resolve) => setTimeout(resolve, 180));
  });

  expect(harness.state.listCalls).toBeGreaterThanOrEqual(2);
  expect(
    renderer!.root.findAllByProps({
      testID: "archived-session-archived-agent",
    }),
  ).toHaveLength(0);

  await act(async () => renderer!.unmount());
});

const auditTheme = {
  colors: {
    accent: "#00ff00",
    accentForeground: "#000000",
    border: "#333333",
    foreground: "#ffffff",
    foregroundMuted: "#aaaaaa",
    statusDanger: "#ff0000",
    statusSuccess: "#00aa00",
    statusWarning: "#ffaa00",
    surface0: "#000000",
    surface1: "#111111",
    surface2: "#222222",
  },
};

async function renderScreen(navigation?: PluginSurfaceProps["navigation"]) {
  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <ArchivedCleanupScreen
        theme={auditTheme}
        host={{ id: "host", label: "Host" }}
        layout={{ compact: false, platform: "web" }}
        navigation={navigation}
      />,
    );
  });
  return renderer!;
}

test("shows the consistency audit section and loads four category counts", async () => {
  const renderer = await renderScreen();

  // Before the first audit the section invites the user to run it.
  expect(renderer.root.findByProps({ testID: "audit-empty" })).toBeTruthy();

  const refresh = renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" });
  await act(async () => {
    refresh.props.onPress();
  });

  expect(harness.auditRpc).toHaveBeenCalledTimes(1);
  expect(
    renderer.root.findByProps({ testID: "audit-count-orphanWorkspaceAgents" }).props.label,
  ).toContain("(2)");
  expect(
    renderer.root.findByProps({ testID: "audit-count-crossHostOrphanChildren" }).props.label,
  ).toContain("(1)");
  expect(
    renderer.root.findByProps({ testID: "audit-count-ephemeralOrphans" }).props.label,
  ).toContain("(3)");
  expect(
    renderer.root.findByProps({ testID: "audit-count-uncleanedNativeResiduals" }).props.label,
  ).toContain("(1)");
  // The retired categories must no longer render.
  expect(
    renderer.root.findAllByProps({ testID: "audit-count-unsyncedNativeArchives" }),
  ).toHaveLength(0);
  expect(
    renderer.root.findAllByProps({ testID: "audit-count-pendingDeleteRetries" }),
  ).toHaveLength(0);

  await act(async () => renderer.unmount());
});

test("cross-host orphan repair is reversible: the wrench executes without hard confirmation", async () => {
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-crossHostOrphanChildren" }).props.onPress();
  });
  expect(harness.repairRpc).toHaveBeenCalledWith({
    categories: ["crossHostOrphanChildren"],
    dryRun: false,
  });
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);

  await act(async () => renderer.unmount());
});

test("dry-run previews planned actions without repair; repair re-audits", async () => {
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });

  const dryRun = renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" });
  await act(async () => {
    dryRun.props.onPress();
  });
  expect(harness.repairRpc).toHaveBeenCalledWith({
    categories: ["orphanWorkspaceAgents"],
    dryRun: true,
  });
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain(
    "计划",
  );

  const repair = renderer.root.findByProps({ testID: "audit-repair-orphanWorkspaceAgents" });
  await act(async () => {
    repair.props.onPress();
  });
  expect(harness.repairRpc).toHaveBeenCalledWith({
    categories: ["orphanWorkspaceAgents"],
    dryRun: false,
  });
  // A real repair refreshes the audit afterwards.
  expect(harness.auditRpc.mock.calls.length).toBeGreaterThanOrEqual(2);

  await act(async () => renderer.unmount());
});

test("shows audit warnings prominently when reads or scans failed (G3)", async () => {
  harness.state.auditWarnings = [
    "Paseo agent list failed: daemon offline; audit results may be incomplete",
    'provider "devin" ephemeral scan failed: db locked',
  ];
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });

  expect(renderer.root.findByProps({ testID: "audit-warnings" }).props.label).toContain("2");
  expect(renderer.root.findByProps({ testID: "audit-warning-0" }).props.error).toContain(
    "Paseo agent list failed",
  );
  expect(renderer.root.findByProps({ testID: "audit-warning-1" }).props.error).toContain(
    "db locked",
  );

  await act(async () => renderer.unmount());
});

test("hard-delete repair previews first, then deletes only after explicit confirmation (P4)", async () => {
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });

  // The wrench must NOT execute dryRun: false directly.
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  expect(harness.repairRpc).toHaveBeenCalledWith({
    categories: ["ephemeralOrphans"],
    dryRun: true,
  });
  expect(
    harness.repairRpc.mock.calls.some(([input]) => input.dryRun === false),
  ).toBe(false);

  // The confirmation block lists the planned targets and the audit trail.
  const confirm = renderer.root.findByProps({ testID: "hard-delete-confirm" });
  expect(confirm.props.hint).toContain("2");
  expect(confirm.props.hint).toContain("shell-1");
  expect(confirm.props.hint).toContain("audit-log.jsonl");

  await act(async () => {
    confirm.props.onPress();
  });
  expect(harness.repairRpc).toHaveBeenCalledWith({
    categories: ["ephemeralOrphans"],
    dryRun: false,
    confirmTargetIds: ["shell-1", "shell-2"],
  });
  // Confirmation repairs re-audit afterwards.
  expect(harness.auditRpc.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);

  await act(async () => renderer.unmount());
});

test("cancelling the hard-delete confirmation never submits dryRun: false", async () => {
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  const cancel = renderer.root.findByProps({ testID: "hard-delete-cancel" });
  await act(async () => {
    cancel.props.onPress();
  });
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  expect(
    harness.repairRpc.mock.calls.some(([input]) => input.dryRun === false),
  ).toBe(false);

  await act(async () => renderer.unmount());
});

test("renders the consistency audit section above the sessions section", async () => {
  const renderer = await renderScreen();
  const scroll = renderer.root.findByProps({ testID: "archived-session-scroll" });

  // Document order of the rendered nodes: the host info card stays first,
  // then the consistency audit section, then the sessions section.
  const nodes = scroll.findAll(() => true);
  const hostIndex = nodes.findIndex((node) => node.props.testID === "archived-session-host");
  const auditIndex = nodes.findIndex((node) => node.props.title === "一致性体检");
  const sessionsIndex = nodes.findIndex((node) => node.props.title === "已归档会话");
  expect(hostIndex).toBeGreaterThanOrEqual(0);
  expect(auditIndex).toBeGreaterThan(hostIndex);
  expect(sessionsIndex).toBeGreaterThan(auditIndex);

  await act(async () => renderer.unmount());
});

test("summarizes repair results and collapses non-failed details behind a toggle", async () => {
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });

  // 2 failed + 8 planned results, with the failed items NOT first in the input
  // order so the test also proves the failed-first sorting.
  const mixedResults: RepairResult[] = [
    ...Array.from({ length: 8 }, (_, index) => ({
      category: "orphanWorkspaceAgents" as const,
      targetId: `planned-${index}`,
      action: "归档所属工作区已归档或缺失的会话",
      status: "planned" as const,
      error: null,
    })),
    ...Array.from({ length: 2 }, (_, index) => ({
      category: "orphanWorkspaceAgents" as const,
      targetId: `failed-${index}`,
      action: "归档所属工作区已归档或缺失的会话",
      status: "failed" as const,
      error: `boom-${index}`,
    })),
  ];
  harness.repairRpc.mockImplementationOnce(async () => ({
    dryRun: true,
    results: mixedResults,
  }));
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.onPress();
  });

  const detailRows = () =>
    renderer.root.findAll(
      (node) =>
        typeof node.props.testID === "string" && /^repair-result-\d+$/.test(node.props.testID),
    );

  // Summary counts are accurate.
  const summary = renderer.root.findByProps({ testID: "repair-results-summary" });
  expect(summary.props.label).toBe("执行结果（共 10 项）");
  expect(summary.props.hint).toBe("已修复 0 · 计划 8 · 跳过 0 · 失败 2");

  // Collapsed: all 2 failed first + the first 5 non-failed = 7 rows.
  expect(detailRows()).toHaveLength(7);
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("failed-0");
  expect(renderer.root.findByProps({ testID: "repair-result-1" }).props.label).toContain("failed-1");
  expect(renderer.root.findByProps({ testID: "repair-result-2" }).props.label).toContain("planned-0");
  expect(renderer.root.findByProps({ testID: "repair-result-6" }).props.label).toContain("planned-4");
  expect(renderer.root.findAllByProps({ testID: "repair-result-7" })).toHaveLength(0);

  // The toggle advertises the 3 hidden items.
  const toggle = renderer.root.findByProps({ testID: "repair-results-toggle" });
  expect(toggle.props.label).toContain("3");
  expect(toggle.props.actionLabel).toBe("展开全部");

  // Expand: all 10 rows, failed items still first.
  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  expect(detailRows()).toHaveLength(10);
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("failed-0");
  expect(renderer.root.findByProps({ testID: "repair-result-9" }).props.label).toContain("planned-7");
  expect(renderer.root.findByProps({ testID: "repair-results-toggle" }).props.actionLabel).toBe(
    "收起明细",
  );

  // Collapse again: back to 7 rows.
  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  expect(detailRows()).toHaveLength(7);

  // A fresh batch of results resets the expansion state back to collapsed.
  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  expect(detailRows()).toHaveLength(10);
  harness.repairRpc.mockImplementationOnce(async () => ({
    dryRun: true,
    results: mixedResults,
  }));
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.onPress();
  });
  expect(detailRows()).toHaveLength(7);

  // Clear removes the whole results card.
  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-clear" }).props.onPress();
  });
  expect(renderer.root.findAllByProps({ testID: "repair-results-summary" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "repair-results-toggle" })).toHaveLength(0);
  expect(detailRows()).toHaveLength(0);

  await act(async () => renderer.unmount());
});

test("auto re-audit after a real repair keeps the summary; a manual audit clears it", async () => {
  const renderer = await renderScreen();
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });

  // Real (dryRun: false) repair of a reversible category.
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-orphanWorkspaceAgents" }).props.onPress();
  });
  expect(harness.repairRpc).toHaveBeenCalledWith({
    categories: ["orphanWorkspaceAgents"],
    dryRun: false,
  });
  // The automatic re-audit ran but preserved the fresh repair results.
  expect(harness.auditRpc.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(renderer.root.findByProps({ testID: "repair-results-summary" }).props.label).toContain(
    "共 1 项",
  );
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("已修复");

  // A manual audit clears the results and the expansion state.
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  expect(renderer.root.findAllByProps({ testID: "repair-results-summary" })).toHaveLength(0);
  expect(
    renderer.root.findAll(
      (node) =>
        typeof node.props.testID === "string" && /^repair-result-\d+$/.test(node.props.testID),
    ),
  ).toHaveLength(0);

  // Hard-delete confirmation also preserves its results through the auto re-audit.
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "hard-delete-confirm" }).props.onPress();
  });
  expect(renderer.root.findByProps({ testID: "repair-results-summary" }).props.label).toContain(
    "共 2 项",
  );
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("已修复");

  await act(async () => renderer.unmount());
});

const archivedSession = {
  agentId: "archived-agent",
  provider: "codex",
  title: "Archived elsewhere",
  cwd: "C:\\workspace",
  archivedAt: "2026-11-05T00:00:00.000Z",
};

function navigationWithOpenAgent() {
  return { openAgent: harness.openAgent, openWorkspace: () => {} };
}

async function pressButton(renderer: ReactTestRenderer, accessibilityLabel: string) {
  const button = renderer.root.findByProps({ accessibilityLabel });
  await act(async () => {
    button.props.onPress();
  });
}

test("the restore button refreshes the list, then opens the restored session in this client", async () => {
  harness.state.items = [archivedSession];
  harness.state.unarchiveResults = [
    { agentId: "archived-agent", status: "unarchived", error: null },
  ];
  const renderer = await renderScreen(navigationWithOpenAgent());
  expect(harness.state.listCalls).toBe(1);

  // A host that supports navigation gets the combined action label.
  await pressButton(renderer, "恢复并打开 Archived elsewhere");

  expect(harness.unarchiveRpc).toHaveBeenCalledWith({ agentIds: ["archived-agent"] });
  // The list is reloaded before the host navigates to the session.
  expect(harness.state.listCallsAtOpen).toBe(2);
  expect(harness.openAgent).toHaveBeenCalledTimes(1);
  expect(harness.openAgent).toHaveBeenCalledWith({ agentId: "archived-agent", serverId: "host" });
  // focusHost is never sent: it would clear the user's multi-host sidebar filters.
  expect(harness.openAgent.mock.calls[0]![0]).not.toHaveProperty("focusHost");
  expect(harness.toastShow).toHaveBeenCalledWith("会话已恢复并打开", { variant: "success" });
  expect(harness.toastError).not.toHaveBeenCalled();

  await act(async () => renderer.unmount());
});

test.each(["failed", "not_found"] as const)(
  "does not open the session when the server reports %s",
  async (status) => {
    harness.state.items = [archivedSession];
    harness.state.unarchiveResults = [
      { agentId: "archived-agent", status, error: `restore ${status}` },
    ];
    const renderer = await renderScreen(navigationWithOpenAgent());

    await pressButton(renderer, "恢复并打开 Archived elsewhere");

    expect(harness.unarchiveRpc).toHaveBeenCalledWith({ agentIds: ["archived-agent"] });
    expect(harness.openAgent).not.toHaveBeenCalled();
    expect(harness.state.listCallsAtOpen).toBeNull();
    expect(harness.toastError).toHaveBeenCalledWith(`restore ${status}`);
    expect(harness.toastShow).not.toHaveBeenCalled();

    await act(async () => renderer.unmount());
  },
);

test("older hosts without navigation still restore the session with a plain success toast", async () => {
  harness.state.items = [archivedSession];
  harness.state.unarchiveResults = [
    { agentId: "archived-agent", status: "unarchived", error: null },
  ];
  const renderer = await renderScreen();

  // Without navigation the button keeps the plain restore label.
  await pressButton(renderer, "恢复 Archived elsewhere");

  expect(harness.unarchiveRpc).toHaveBeenCalledWith({ agentIds: ["archived-agent"] });
  expect(harness.state.listCalls).toBe(2);
  expect(harness.toastShow).toHaveBeenCalledWith("会话已恢复", { variant: "success" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("会话已恢复并打开", { variant: "success" });
  expect(harness.toastError).not.toHaveBeenCalled();

  await act(async () => renderer.unmount());
});

test("a host navigation that throws degrades to the plain success toast without breaking the restore", async () => {
  harness.state.items = [archivedSession];
  harness.state.unarchiveResults = [
    { agentId: "archived-agent", status: "unarchived", error: null },
  ];
  harness.openAgent.mockImplementationOnce(() => {
    throw new Error("host navigation unavailable");
  });
  const renderer = await renderScreen(navigationWithOpenAgent());

  await pressButton(renderer, "恢复并打开 Archived elsewhere");

  expect(harness.openAgent).toHaveBeenCalledTimes(1);
  // The list was still refreshed and no failure is surfaced.
  expect(harness.state.listCalls).toBe(2);
  expect(harness.toastShow).toHaveBeenCalledWith("会话已恢复", { variant: "success" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("会话已恢复并打开", { variant: "success" });
  expect(harness.toastError).not.toHaveBeenCalled();
  // The screen remains interactive after the swallowed failure.
  expect(
    renderer.root.findAllByProps({ accessibilityLabel: "恢复并打开 Archived elsewhere" }),
  ).toHaveLength(1);

  await act(async () => renderer.unmount());
});

test("P2-C: a selection larger than the batch cap is submitted in bounded batches", async () => {
  // A2-4.2: the client batch is now the safe small CLIENT_BATCH_SIZE (25);
  // the server's MAX_BATCH_SIZE (200) stays the hard input cap.
  const total = MAX_BATCH_SIZE + 5;
  harness.state.items = Array.from({ length: total }, (_, index) => ({
    agentId: `agent-${index}`,
    provider: "codex",
    title: `Title ${index}`,
    cwd: "C:\\workspace",
    archivedAt: "2026-11-05T00:00:00.000Z",
  }));
  harness.cleanupRpc.mockImplementation(async ({ agentIds }: { agentIds: string[] }) => ({
    results: agentIds.map((agentId) => ({
      agentId,
      status: "deleted" as const,
      providerDeleted: true,
      paseoDeleted: true,
      error: null,
      provider: "codex",
      nativeSessionId: `native-${agentId}`,
    })),
  }));
  const renderer = await renderScreen();

  // Select all, open the batch confirmation, then confirm the permanent delete.
  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  const batches = harness.cleanupRpc.mock.calls.map(([input]) => input.agentIds);
  expect(batches).toHaveLength(Math.ceil(total / CLIENT_BATCH_SIZE));
  expect(batches.every((ids) => ids.length > 0 && ids.length <= CLIENT_BATCH_SIZE)).toBe(true);
  // Every selected id is submitted exactly once, in selection order.
  expect(batches.flat()).toEqual(harness.state.items.map((item) => item.agentId));
  expect(harness.toastError).not.toHaveBeenCalled();

  await act(async () => renderer.unmount());
}, 20_000);

// ---------------------------------------------------------------------------
// A2-4.2 / L7 / L8: small client batches with progress, budget truncation
// continuation, idempotent not_found, and refresh after a failed restore.
// ---------------------------------------------------------------------------

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeItems(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    agentId: `agent-${index}`,
    provider: "codex",
    title: `Title ${index}`,
    cwd: "C:\\workspace",
    archivedAt: "2026-11-05T00:00:00.000Z",
  }));
}

function deletedResult(agentId: string): CleanupResult {
  return {
    agentId,
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: true,
    error: null,
    provider: "codex",
    nativeSessionId: `native-${agentId}`,
  };
}

test("A2-4.2: cleanup submits 25-id batches with visible progress", async () => {
  harness.state.items = makeItems(60);
  const ids = harness.state.items.map((item) => item.agentId);
  const gates = [
    deferred<{ results: CleanupResult[] }>(),
    deferred<{ results: CleanupResult[] }>(),
    deferred<{ results: CleanupResult[] }>(),
  ];
  let callIndex = 0;
  harness.cleanupRpc.mockImplementation(async () => gates[callIndex++]!.promise);
  const renderer = await renderScreen();

  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  expect(harness.cleanupRpc).toHaveBeenCalledTimes(1);
  expect(harness.cleanupRpc.mock.calls[0]![0].agentIds).toEqual(ids.slice(0, 25));
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe(
    "正在清理 0 / 60…",
  );

  await act(async () => {
    gates[0]!.resolve({ results: ids.slice(0, 25).map(deletedResult) });
  });
  expect(harness.cleanupRpc).toHaveBeenCalledTimes(2);
  expect(harness.cleanupRpc.mock.calls[1]![0].agentIds).toEqual(ids.slice(25, 50));
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe(
    "正在清理 25 / 60…",
  );

  await act(async () => {
    gates[1]!.resolve({ results: ids.slice(25, 50).map(deletedResult) });
  });
  expect(harness.cleanupRpc).toHaveBeenCalledTimes(3);
  expect(harness.cleanupRpc.mock.calls[2]![0].agentIds).toEqual(ids.slice(50));
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe(
    "正在清理 50 / 60…",
  );

  await act(async () => {
    gates[2]!.resolve({ results: ids.slice(50).map(deletedResult) });
  });
  expect(renderer.root.findAllByProps({ testID: "batch-progress" })).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话", { variant: "success" });
  expect(harness.toastError).not.toHaveBeenCalled();

  await act(async () => renderer.unmount());
}, 20_000);

test("A2-4.2: a truncated batch stops, keeps the remainder and offers continuation", async () => {
  harness.state.items = makeItems(60);
  const ids = harness.state.items.map((item) => item.agentId);
  harness.cleanupRpc.mockImplementation(async ({ agentIds }: { agentIds: string[] }) => ({
    results: agentIds.map(deletedResult),
  }));
  harness.cleanupRpc.mockImplementationOnce(async () => ({
    results: ids.slice(0, 10).map(deletedResult),
    truncated: true,
    remainingIds: ids.slice(10, 25),
  }));
  const renderer = await renderScreen();

  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  // The client must NOT start further batches after a budget truncation, and
  // must not report the whole selection as failed.
  expect(harness.cleanupRpc).toHaveBeenCalledTimes(1);
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).toHaveBeenCalledWith(
    "已清理 10 项，剩余 50 项未处理，可继续清理",
    { variant: "info" },
  );
  const banner = renderer.root.findByProps({ testID: "cleanup-remaining" });
  expect(banner.props.label).toContain("50");

  // Continue: server remainder (15) + never-sent ids (35) = 50, in order,
  // re-submitted in safe 25-id batches.
  await act(async () => {
    banner.props.onPress();
  });
  const calls = harness.cleanupRpc.mock.calls.map(([input]) => input.agentIds);
  expect(calls).toHaveLength(3);
  expect(calls[1]).toEqual(ids.slice(10, 35));
  expect(calls[2]).toEqual(ids.slice(35));
  expect(renderer.root.findAllByProps({ testID: "cleanup-remaining" })).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话", { variant: "success" });

  await act(async () => renderer.unmount());
}, 20_000);

test("L7: not_found is an idempotent success, not a deletion failure", async () => {
  harness.state.items = [archivedSession];
  harness.cleanupRpc.mockImplementationOnce(async () => ({
    results: [
      {
        agentId: "archived-agent",
        status: "not_found" as const,
        providerDeleted: false,
        paseoDeleted: false,
        error: null,
        provider: null,
        nativeSessionId: null,
      },
    ],
  }));
  const renderer = await renderScreen();

  await pressButton(renderer, "永久删除 Archived elsewhere");
  const confirm = renderer.root.findByProps({ label: "确认永久删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).toHaveBeenCalledWith(
    "已删除已归档会话（1 项此前已被清理）",
    { variant: "success" },
  );

  await act(async () => renderer.unmount());
});

test("L7: a real deletion failure still surfaces as an error toast", async () => {
  harness.state.items = [archivedSession];
  harness.cleanupRpc.mockImplementationOnce(async () => ({
    results: [
      {
        agentId: "archived-agent",
        status: "paseo_failed" as const,
        providerDeleted: true,
        paseoDeleted: false,
        error: "daemon denied",
        provider: "codex",
        nativeSessionId: "native-1",
      },
    ],
  }));
  const renderer = await renderScreen();

  await pressButton(renderer, "永久删除 Archived elsewhere");
  const confirm = renderer.root.findByProps({ label: "确认永久删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  expect(harness.toastError).toHaveBeenCalledWith("daemon denied");

  await act(async () => renderer.unmount());
});

test("L8: a restore RPC failure still refreshes the archived list", async () => {
  harness.state.items = [archivedSession];
  harness.unarchiveRpc.mockRejectedValueOnce(new Error("rpc down"));
  const renderer = await renderScreen(navigationWithOpenAgent());
  expect(harness.state.listCalls).toBe(1);

  await pressButton(renderer, "恢复并打开 Archived elsewhere");

  expect(harness.toastError).toHaveBeenCalledWith("rpc down");
  expect(harness.openAgent).not.toHaveBeenCalled();
  // Earlier batches may already be restored server-side: the list must refresh
  // so restored sessions never linger in the archived list.
  expect(harness.state.listCalls).toBe(2);

  await act(async () => renderer.unmount());
});
