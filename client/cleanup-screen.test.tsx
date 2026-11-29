import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, test, vi } from "vitest";

import { ArchivedCleanupScreen } from "./cleanup-screen";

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
  } = {
    items: [],
    listCalls: 0,
    emitUpdate: null,
  };
  const listRpc = async () => {
    state.listCalls += 1;
    return { items: state.items };
  };
  const cleanupRpc = async () => ({ results: [] });
  const unarchiveRpc = async () => ({ results: [] });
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
  return { cleanupRpc, listRpc, paseo, state, unarchiveRpc };
});

vi.mock("@getpaseo/plugin/client", () => {
  return {
    usePaseo: () => harness.paseo,
    useRpc: (contract: { name: string }) => {
      if (contract.name === "archived-cleanup.list") return harness.listRpc;
      if (contract.name === "archived-cleanup.cleanup") return harness.cleanupRpc;
      return harness.unarchiveRpc;
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "ScrollView",
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
}));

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
    hint: expect.stringContaining("0.1.4"),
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
