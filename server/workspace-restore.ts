import { readFileSync } from "node:fs";
import path from "node:path";
import { createHostClient } from "@getpaseo/client/node";

import { resolvePaseoHome } from "./storage";

export interface WorkspaceRestoreClient {
  connect(): Promise<void>;
  restoreWorkspace(workspaceId: string): Promise<void>;
  close(): Promise<void>;
}

export interface RestorePaseoWorkspaceDependencies {
  createClient?: () => WorkspaceRestoreClient;
  createHostClient?: typeof createHostClient;
  home?: string;
}

export async function restorePaseoWorkspace(
  workspaceId: string,
  dependencies: RestorePaseoWorkspaceDependencies = {},
): Promise<void> {
  const client = dependencies.createClient?.() ?? createLocalDaemonClient(dependencies);
  try {
    await client.connect();
    await client.restoreWorkspace(workspaceId);
  } finally {
    await client.close().catch(() => {});
  }
}

function createLocalDaemonClient(
  dependencies: RestorePaseoWorkspaceDependencies,
): WorkspaceRestoreClient {
  const paseoHome = dependencies.home ?? resolvePaseoHome();
  const hostClientFactory = dependencies.createHostClient ?? createHostClient;
  return hostClientFactory(resolveLocalDaemonAddress(paseoHome), {
    clientId: "archived-session-cleanup",
    clientType: "cli",
    localCredential: () => readLocalCredentialToken(paseoHome) ?? undefined,
    connectTimeoutMs: 5_000,
    reconnect: { enabled: false },
    suppressSendErrors: true,
  });
}

function unavailable(reason: string): Error {
  return new Error(
    `Workspace restore unavailable: ${reason}. The restore dependency or daemon API needs repair.`,
  );
}

export function resolveLocalDaemonAddress(home: string): string {
  let rawListen: string | undefined;
  try {
    const lock = JSON.parse(readFileSync(path.join(home, "paseo.pid"), "utf8")) as {
      listen?: unknown;
    };
    if (typeof lock.listen === "string" && lock.listen.trim()) {
      rawListen = lock.listen.trim();
    }
  } catch {
    // Missing or unreadable pid file falls back to the default loopback daemon port.
  }
  if (!rawListen) return "127.0.0.1:6767";

  const mapped = rawListen
    .replace(/^0\.0\.0\.0:(\d{1,5})$/, "127.0.0.1:$1")
    .replace(/^\[::\]:(\d{1,5})$/, "[::1]:$1");
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(mapped);
  if (!match) {
    throw unavailable("only loopback daemon connections are allowed");
  }
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw unavailable("only loopback daemon connections are allowed");
  }
  return mapped;
}

export function readLocalCredentialToken(home: string): string | null {
  try {
    const token = readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}
