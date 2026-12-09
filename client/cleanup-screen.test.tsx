import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import { ArchivedCleanupScreen } from "./cleanup-screen";
import { PLUGIN_VERSION } from "../shared/version";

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
    emitUpdate: (() => void) | null;
    auditWarnings: string[];
    hardTargets: string[];
  } = {
    items: [],
    listCalls: 0,
    emitUpdate: null,
    auditWarnings: [],
    hardTargets: ["shell-1", "shell-2"],
  };
  const listRpc = async () => {
    state.listCalls += 1;
    return { items: state.items };
  };
  const cleanupRpc = async () => ({ results: [] });
  const unarchiveRpc = async () => ({ results: [] });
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
    async (input: { categories: string[]; dryRun: boolean; confirmTargetIds?: string[] }) => {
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
            action: "archive agent in archived/missing workspace",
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
  return { auditRpc, cleanupRpc, listRpc, paseo, repairRpc, state, unarchiveRpc };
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
  return {
    ScrollView: "ScrollView",
    SettingsAction: "SettingsAction",
    SettingsCard: "SettingsCard",
    SettingsRow: "SettingsRow",
    // Render the trailing slot like the real component so header actions
    // are reachable in tests.
    SettingsSection: (props: { trailing?: ReactNode; children?: ReactNode }) =>
      React.createElement("SettingsSection", props, props.trailing, props.children),
  };
});

vi.mock("@getpaseo/plugin/client/react-native", () => {
  const toast = { show: () => {}, error: () => {} };
  return { Icon: "Icon", useToast: () => toast };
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
  harness.auditRpc.mockClear();
  harness.repairRpc.mockClear();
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

async function renderScreen() {
  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <ArchivedCleanupScreen
        theme={auditTheme}
        host={{ id: "host", label: "Host" }}
        layout={{ compact: false, platform: "web" }}
      />,
    );
  });
  return renderer!;
}

test("shows the consistency audit section and loads four category counts", async () => {
  const renderer = await renderScreen();

  // Before the first audit the section invites the user to run it.
  expect(renderer.root.findByProps({ testID: "audit-empty" })).toBeTruthy();

  const refresh = renderer.root.findByProps({ accessibilityLabel: "Run consistency audit" });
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
    renderer.root.findByProps({ accessibilityLabel: "Run consistency audit" }).props.onPress();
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
    renderer.root.findByProps({ accessibilityLabel: "Run consistency audit" }).props.onPress();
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
    "planned",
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
    renderer.root.findByProps({ accessibilityLabel: "Run consistency audit" }).props.onPress();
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
    renderer.root.findByProps({ accessibilityLabel: "Run consistency audit" }).props.onPress();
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
    renderer.root.findByProps({ accessibilityLabel: "Run consistency audit" }).props.onPress();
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
