import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";

export function ArchivedCleanupSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      id="archived-cleanup"
      icon="Trash2"
      label="归档清理"
      active={currentScreen?.screenId === "archived-cleanup"}
      onPress={() => openScreen({ screenId: "archived-cleanup" })}
    />
  );
}
