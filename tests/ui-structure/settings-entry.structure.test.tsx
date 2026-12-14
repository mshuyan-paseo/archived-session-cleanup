/**
 * G2 runtime structure scenario — phase 3 (2026-12-14) settings-screen entry.
 *
 * Verifies the REAL index.client.tsx contribute() registrations against a
 * recording client context: the entry is registered through addSettingsScreen
 * (id "archived-cleanup", title 归档清理, icon Trash2) and NEVER through
 * addSidebarHeaderItem / addSidebarFooterItem / addScreen; the global Command
 * Center item opens that settings screen via openSettings("archived-cleanup")
 * (never openScreen); the returned cleanup removes the command first and the
 * settings registration last; and the registered settings Component renders
 * cleanly under the PluginSurfaceProps contract (no Settings* structure
 * violations) with the real cleanup screen.
 */
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import type { PluginClientContext } from "@getpaseo/plugin/client";

import contribute from "../../index.client";
import { ArchivedCleanupScreen } from "../../client/cleanup-screen";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
} from "../../scripts/ui-structure/structure-check";
import { listArchivedSessions } from "../../shared/contracts";

function makeRecordingClient() {
  const removers = {
    settings: vi.fn(),
    screen: vi.fn(),
    footer: vi.fn(),
    header: vi.fn(),
    command: vi.fn(),
  };
  const calls = {
    settingsScreens: [] as Array<Record<string, unknown>>,
    screens: [] as Array<Record<string, unknown>>,
    footerItems: [] as Array<Record<string, unknown>>,
    headerItems: [] as Array<Record<string, unknown>>,
    commandItems: [] as Array<Record<string, unknown>>,
  };
  const client = {
    addSettingsScreen: vi.fn((contribution: Record<string, unknown>) => {
      calls.settingsScreens.push(contribution);
      return removers.settings;
    }),
    addScreen: vi.fn((contribution: Record<string, unknown>) => {
      calls.screens.push(contribution);
      return removers.screen;
    }),
    addSidebarFooterItem: vi.fn((contribution: Record<string, unknown>) => {
      calls.footerItems.push(contribution);
      return removers.footer;
    }),
    addSidebarHeaderItem: vi.fn((contribution: Record<string, unknown>) => {
      calls.headerItems.push(contribution);
      return removers.header;
    }),
    addCommandCenterItem: vi.fn((contribution: Record<string, unknown>) => {
      calls.commandItems.push(contribution);
      return removers.command;
    }),
  };
  return { client, calls, removers };
}

const theme = {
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
} as any;

beforeEach(() => {
  resetHarness();
  // The registered cleanup screen observes the live agent list; the standard
  // mock never fabricates protocol wire results (ADOPTION §6 injection surface).
  harness.paseoListResults.agents = {
    requestId: "req-settings-entry",
    subscriptionId: "sub-settings-entry",
    entries: [],
    pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    subscription: { release: async () => {}, subscribe: () => {} },
  };
});

test("contribute registers the settings screen only, with stable ids and 归档清理 titles", () => {
  const { client, calls } = makeRecordingClient();

  const cleanup = contribute(client as unknown as PluginClientContext);

  // Settings, not a sidebar surface: no footer, header or screen contribution.
  expect(calls.settingsScreens).toHaveLength(1);
  expect(calls.settingsScreens[0]).toMatchObject({
    id: "archived-cleanup",
    title: "归档清理",
    icon: "Trash2",
    Component: ArchivedCleanupScreen,
  });
  expect(calls.screens).toHaveLength(0);
  expect(calls.footerItems).toHaveLength(0);
  expect(calls.headerItems).toHaveLength(0);
  expect(client.addSidebarHeaderItem).not.toHaveBeenCalled();
  expect(client.addSidebarFooterItem).not.toHaveBeenCalled();
  expect(client.addScreen).not.toHaveBeenCalled();

  // Command Center stays as the direct Ctrl+K shortcut; ids/keywords stable.
  expect(calls.commandItems).toHaveLength(1);
  expect(calls.commandItems[0]).toMatchObject({
    id: "open-archived-cleanup",
    title: "归档清理",
    icon: "Trash2",
    keywords: ["archive", "delete", "cleanup", "session"],
    context: "global",
  });

  expect(typeof cleanup).toBe("function");
});

test("the Command Center item opens the settings screen via openSettings (never openScreen)", () => {
  const { client, calls } = makeRecordingClient();
  contribute(client as unknown as PluginClientContext);
  const onSelect = calls.commandItems[0]!.onSelect as (context: {
    openSettings: (id: string) => void;
    openScreen: (input: unknown) => void;
  }) => void;
  const openSettings = vi.fn();
  const openScreen = vi.fn();

  onSelect({ openSettings, openScreen });

  expect(openSettings).toHaveBeenCalledTimes(1);
  expect(openSettings).toHaveBeenCalledWith("archived-cleanup");
  expect(openScreen).not.toHaveBeenCalled();
});

test("cleanup removes the command first and the settings screen last", () => {
  const { client, removers } = makeRecordingClient();

  const cleanup = contribute(client as unknown as PluginClientContext);
  cleanup();

  expect(removers.command).toHaveBeenCalledTimes(1);
  expect(removers.settings).toHaveBeenCalledTimes(1);
  expect(removers.command.mock.invocationCallOrder[0]).toBeLessThan(
    removers.settings.mock.invocationCallOrder[0],
  );
  expect(removers.screen).not.toHaveBeenCalled();
  expect(removers.footer).not.toHaveBeenCalled();
  expect(removers.header).not.toHaveBeenCalled();
});

test("the registered settings Component renders the cleanup screen cleanly", async () => {
  harness.rpcImpls["archived-cleanup.list"] = async () =>
    listArchivedSessions.output.parse({ items: [] });
  const { client, calls } = makeRecordingClient();
  contribute(client as unknown as PluginClientContext);
  const SettingsScreen = calls.settingsScreens[0]!.Component as typeof ArchivedCleanupScreen;

  // Settings screens receive exactly PluginSurfaceProps (no screen params or
  // openScreen): the real cleanup screen must render without them.
  const renderer = await renderStructure(
    h(SettingsScreen, {
      theme,
      host: { id: "h", label: "H" },
      layout: { compact: false, platform: "web" },
    } as any),
  );
  const result = assertCleanStructure(renderer.toJSON());
  expect(result.stats.cards).toBeGreaterThan(0);
  // findAllByProps matches both the component and its host node; count host nodes.
  expect(
    renderer.root.findAll(
      (node) => typeof node.type === "string" && node.props.label === "没有已归档会话",
    ),
  ).toHaveLength(1);
  await unmountStructure(renderer);
});
