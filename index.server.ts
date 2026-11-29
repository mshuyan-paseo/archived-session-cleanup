import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  cleanupArchivedSessions,
  listArchivedSessions,
  unarchiveArchivedSessions,
} from "./shared/contracts";
import {
  cleanupArchivedSessions as cleanupArchivedSessionsService,
  listArchivedSessions as listArchivedSessionsService,
  unarchiveArchivedSessions as unarchiveArchivedSessionsService,
} from "./server/service";

export default function contribute(server: PluginServerContext) {
  server.handle(listArchivedSessions, async () => ({
    items: await listArchivedSessionsService(),
  }));
  server.handle(cleanupArchivedSessions, async ({ agentIds }) => ({
    results: await cleanupArchivedSessionsService(agentIds),
  }));
  server.handle(unarchiveArchivedSessions, async ({ agentIds }) => ({
    results: await unarchiveArchivedSessionsService(agentIds),
  }));
  return () => {};
}
