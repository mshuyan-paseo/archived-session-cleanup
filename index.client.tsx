import type { PluginClientContext } from "@getpaseo/plugin/client";

import { ArchivedCleanupScreen } from "./client/cleanup-screen";
import { ArchivedCleanupSidebarItem } from "./client/sidebar-entry";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "archived-cleanup",
    title: "归档清理",
    Component: ArchivedCleanupScreen,
  });
  // Phase 2 (2026-12-14): the entry lives at the sidebar FOOTER alongside
  // account management, matching the Paseo 0.21.x native layout; the title is
  // "归档清理" so it never collides with the native footer's "已归档" view.
  client.addSidebarFooterItem({
    id: "archived-cleanup",
    title: "归档清理",
    Component: ArchivedCleanupSidebarItem,
  });
  client.addCommandCenterItem({
    id: "open-archived-cleanup",
    title: "归档清理",
    icon: "Trash2",
    keywords: ["archive", "delete", "cleanup", "session"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "archived-cleanup" });
    },
  });

  // Visibility governance is owned by remote-workspaces-sidebar (v0.4.0+);
  // this plugin only contributes the archive screen, sidebar item and command.
  return () => {};
}