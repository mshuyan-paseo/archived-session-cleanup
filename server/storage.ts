import { homedir } from "node:os";
import path from "node:path";

import { readEnvValue } from "./env";

/**
 * Paseo home resolution — the ONLY storage helper left in this module.
 *
 * Architecture convergence (task G module 1, W3): all direct reads of Paseo
 * private storage were removed. Agent state comes exclusively from the
 * official SDK through `server/paseo/gateway.ts`; workspace membership
 * (active / archived / missing) comes from the official
 * `paseo.workspaces.list` + `DaemonClient.listArchivedWorkspaces` queries in
 * the same gateway (Paseo 0.21.3+). The former read-only
 * `projects/workspaces.json` projection is gone — no code path reads it.
 *
 * `resolvePaseoHome` remains because the plugin's OWN durable state (pending
 * cleanup queue, deletion audit log) and the local daemon endpoint discovery
 * files (config.json / paseo.pid, 0.22+ owner IPC / loopback) still live under
 * the Paseo home directory.
 */

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return readEnvValue(env, "PASEO_HOME")?.trim() || path.join(homedir(), ".paseo");
}
