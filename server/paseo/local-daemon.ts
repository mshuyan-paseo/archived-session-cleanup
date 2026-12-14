import { readFileSync } from "node:fs";
import path from "node:path";

import { isLocalHostTarget, parseHostTarget } from "@getpaseo/protocol/host-target";

/**
 * Local daemon discovery for the plugin's single managed gateway connection.
 *
 * Consolidated here (task G module 1) from the former `workspace-restore.ts`
 * so every local-daemon address/credential concern has one authoritative home.
 * Only LOCAL daemon endpoints are ever accepted: loopback TCP (including
 * protocol-headed forms like `tcp://127.0.0.1:6767` / `ws://localhost:6767`),
 * Unix sockets (`unix://…`) and Windows named pipes (`pipe://…`,
 * `\\.\pipe\…`). Parsing and the local/remote decision reuse the official
 * `@getpaseo/protocol/host-target` grammar instead of a hand-written regex, so
 * every address form the daemon can record in `paseo.pid` is understood, while
 * non-local remote targets (LAN IPs, hostnames, SSH, relay/pairing offers) are
 * strictly refused.
 */

function unavailable(reason: string): Error {
  return new Error(
    `Local daemon connection unavailable: ${reason}. The daemon address or credential needs repair.`,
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

  // Wildcard listens are dialed through their loopback counterpart.
  const mapped = rawListen
    .replace(/^0\.0\.0\.0:(\d{1,5})$/, "127.0.0.1:$1")
    .replace(/^\[::\]:(\d{1,5})$/, "[::1]:$1");
  let target;
  try {
    target = parseHostTarget(mapped);
  } catch {
    throw unavailable("only loopback daemon connections are allowed");
  }
  if (!isLocalHostTarget(target)) {
    throw unavailable("only loopback daemon connections are allowed");
  }
  // TCP endpoints must carry an explicit, valid port (the old regex contract):
  // a scheme-default or out-of-range port is not a dialable daemon listen.
  if (target.kind === "socket" && !target.socketPath) {
    const port = Number(new URL(target.url).port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw unavailable("only loopback daemon connections are allowed");
    }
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