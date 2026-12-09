import type { PluginClientContext } from "@getpaseo/plugin/client";

import { ArchivedCleanupScreen } from "./client/cleanup-screen";
import { ArchivedCleanupSidebarItem } from "./client/sidebar-entry";
import { mountVisibilityController } from "./client/visibility/visibility-controller";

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

  // Visibility governance is an enhancement: a failure here must never take
  // down the archive screen itself. Older clients skip it via feature checks.
  let visibilityCleanup = () => {};
  try {
    visibilityCleanup = mountVisibilityController(client);
  } catch (error) {
    console.warn("[archived-session-cleanup] visibility controller unavailable", error);
  }

  return () => {
    visibilityCleanup();
  };
}