import type { PluginClientContext } from "@getpaseo/plugin/client";

import { ArchivedCleanupScreen } from "./client/cleanup-screen";
import { ArchivedCleanupSidebarItem } from "./client/sidebar-entry";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "archived-cleanup",
    title: "已归档",
    Component: ArchivedCleanupScreen,
  });
  client.addSidebarHeaderItem({
    id: "archived-cleanup",
    title: "已归档",
    Component: ArchivedCleanupSidebarItem,
  });
  client.addCommandCenterItem({
    id: "open-archived-cleanup",
    title: "已归档会话",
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