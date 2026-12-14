import type { PluginClientContext } from "@getpaseo/plugin/client";

import { ArchivedCleanupScreen } from "./client/cleanup-screen";

export default function contribute(client: PluginClientContext) {
  // Phase 3 (2026-12-14): the entry lives in Settings → Plugin settings instead
  // of a persistent sidebar row. The Command Center item stays as the direct
  // Ctrl+K shortcut into the same settings screen.
  const removeSettings = client.addSettingsScreen({
    id: "archived-cleanup",
    title: "归档清理",
    icon: "Trash2",
    Component: ArchivedCleanupScreen,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "open-archived-cleanup",
    title: "归档清理",
    icon: "Trash2",
    keywords: ["archive", "delete", "cleanup", "session"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("archived-cleanup");
    },
  });
  return () => {
    removeCommand();
    removeSettings();
  };
}
