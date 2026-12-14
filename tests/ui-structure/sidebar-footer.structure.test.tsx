/**
 * G2 runtime structure scenario — phase 2 (2026-12-14) sidebar footer entry.
 *
 * Verifies the REAL index.client.tsx contribute() registrations against a
 * recording client context: the entry is registered through
 * addSidebarFooterItem (never addSidebarHeaderItem), every user-visible title
 * is "归档清理" (no collision with the Paseo 0.21.x native footer "已归档"),
 * the ids/keywords stay stable for external references, the entry returns a
 * callable cleanup (registration removal is host-owned), and the rendered
 * footer row carries label "归档清理" with a clean host structure (SidebarRow
 * only).
 */
import { createElement as h } from "react";
import { expect, test, vi } from "vitest";

import type { PluginClientContext } from "@getpaseo/plugin/client";

import contribute from "../../index.client";
import { ArchivedCleanupScreen } from "../../client/cleanup-screen";
import { ArchivedCleanupSidebarItem } from "../../client/sidebar-entry";
import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
} from "../../scripts/ui-structure/structure-check";

function makeRecordingClient() {
  const removers = {
    screen: vi.fn(),
    footer: vi.fn(),
    header: vi.fn(),
    command: vi.fn(),
  };
  const calls = {
    screens: [] as Array<Record<string, unknown>>,
    footerItems: [] as Array<Record<string, unknown>>,
    headerItems: [] as Array<Record<string, unknown>>,
    commandItems: [] as Array<Record<string, unknown>>,
  };
  const client = {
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
  return { client: client as unknown as PluginClientContext, calls, removers };
}

test("contribute registers the footer entry (never header) with stable ids and 归档清理 titles", () => {
  const { client, calls } = makeRecordingClient();

  const cleanup = contribute(client);

  // Footer, not header: the entry sits with account management at the bottom.
  expect(calls.footerItems).toHaveLength(1);
  expect(calls.headerItems).toHaveLength(0);
  expect(calls.footerItems[0]).toMatchObject({
    id: "archived-cleanup",
    title: "归档清理",
    Component: ArchivedCleanupSidebarItem,
  });

  // Screen and Command Center titles are unified; ids and keywords stay stable.
  expect(calls.screens).toHaveLength(1);
  expect(calls.screens[0]).toMatchObject({
    id: "archived-cleanup",
    title: "归档清理",
    Component: ArchivedCleanupScreen,
  });
  expect(calls.commandItems).toHaveLength(1);
  expect(calls.commandItems[0]).toMatchObject({
    id: "open-archived-cleanup",
    title: "归档清理",
    icon: "Trash2",
    keywords: ["archive", "delete", "cleanup", "session"],
    context: "global",
  });

  // The entry returns a callable cleanup; registration removal itself is owned
  // by the host when the plugin stops (the entry keeps no imperative handles).
  expect(typeof cleanup).toBe("function");
  expect(() => cleanup()).not.toThrow();
});

test("the registered footer row renders label 归档清理 with a clean structure", async () => {
  const { client, calls } = makeRecordingClient();
  contribute(client);
  const FooterComponent = calls.footerItems[0]!.Component as typeof ArchivedCleanupSidebarItem;

  const renderer = await renderStructure(
    h(FooterComponent, {
      currentScreen: { screenId: "archived-cleanup" },
      openScreen: () => {},
    } as any),
  );
  const result = assertCleanStructure(renderer.toJSON());
  expect(result.stats.cards).toBe(0);
  expect(result.stats.rows).toBe(0);
  const row = renderer.root.findByProps({ label: "归档清理" });
  expect(row.props.id).toBe("archived-cleanup");
  expect(row.props.icon).toBe("Trash2");
  expect(row.props.active).toBe(true);
  // The old entry name must be gone from the rendered row.
  expect(renderer.root.findAllByProps({ label: "已归档" })).toHaveLength(0);
  await unmountStructure(renderer);
});