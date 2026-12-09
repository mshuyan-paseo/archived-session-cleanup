import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Local daemon discovery for the plugin's single managed gateway connection.
 *
 * Consolidated here (task G module 1) from the former `workspace-restore.ts`
 * so every local-daemon address/credential concern has one authoritative home.
 * Only loopback daemon endpoints are ever accepted.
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