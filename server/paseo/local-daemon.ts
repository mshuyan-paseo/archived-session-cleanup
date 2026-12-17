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
 *
 * v0.6.3 (#13415): `paseo.pid` may carry an `ownerEndpoint` — the daemon's
 * private local IPC channel (a Windows named pipe with a fresh random name on
 * every daemon start, or a 0600 Unix socket). A valid local ownerEndpoint is
 * preferred (`isOwnerIpc: true`): owner sockets are pre-admitted by the daemon,
 * so no `local-credential` is read and no hello credential is sent. Without it
 * the legacy track resolves `paseo.pid.listen` → `config.json daemon.listen` →
 * `127.0.0.1:6767` exactly as before, and the credential read stays tolerant
 * of a missing file. Verified against 0.21.5: the daemon still writes
 * `local-credential` unconditionally, so the legacy listen track is the
 * effective main path; the owner track is forward-compatible retention.
 */

function unavailable(reason: string): Error {
  return new Error(
    `Local daemon connection unavailable: ${reason}. The daemon address or credential needs repair.`,
  );
}

/**
 * Validates the optional #13415 `ownerEndpoint`. Only genuine local IPC is
 * accepted: a Windows named pipe (`\\.\pipe\…` / `pipe://…`) or an absolute
 * Unix socket path (`/…` / `unix:///…`). Remote UNC hosts, directory
 * traversal, relative paths, TCP/relay/SSH targets and malformed values return
 * `null` so the caller falls back to the legacy listen track — a non-local
 * endpoint is never dialed.
 */
export function resolveOwnerIpcAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let target;
  try {
    target = parseHostTarget(trimmed);
  } catch {
    return null;
  }
  if (target.kind !== "socket" || !target.socketPath || target.offer) return null;
  const socketPath = target.socketPath;
  if (target.url === "ws://localhost/ws") {
    // Windows named pipe: strip the optional \\.\pipe\ prefix, then refuse an
    // empty name, traversal, slashes and UNC-like shapes.
    const prefix = "\\\\.\\pipe\\";
    const name = socketPath.startsWith(prefix) ? socketPath.slice(prefix.length) : socketPath;
    if (!name || name.includes("/") || name.includes("..") || name.startsWith("\\\\")) return null;
  } else {
    // Unix domain socket: an absolute POSIX path without traversal segments.
    if (!socketPath.startsWith("/") || socketPath.split("/").includes("..")) return null;
  }
  return trimmed;
}

interface PidInfo {
  listen?: string;
  ownerEndpoint?: string;
}

function readPidInfo(home: string): PidInfo {
  try {
    const lock = JSON.parse(readFileSync(path.join(home, "paseo.pid"), "utf8")) as {
      listen?: unknown;
      ownerEndpoint?: unknown;
    };
    return {
      ...(typeof lock.listen === "string" && lock.listen.trim() ? { listen: lock.listen.trim() } : {}),
      ...(typeof lock.ownerEndpoint === "string" && lock.ownerEndpoint.trim()
        ? { ownerEndpoint: lock.ownerEndpoint.trim() }
        : {}),
    };
  } catch {
    // Missing or unreadable pid file falls back to config / the default loopback port.
    return {};
  }
}

function readConfigListen(home: string): string | undefined {
  try {
    const config = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as {
      daemon?: { listen?: unknown };
    };
    const listen = config?.daemon?.listen;
    return typeof listen === "string" && listen.trim() ? listen.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Validates a legacy listen value; throws for anything non-local or undialable. */
function validateListen(rawListen: string): string {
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

export interface LocalDaemonEndpoint {
  /** The address to dial: a local IPC ownerEndpoint or a legacy local listen. */
  address: string;
  /** True for the #13415 private IPC channel (owner pre-admission, no credential). */
  isOwnerIpc: boolean;
  /**
   * The validated legacy listen to try ONCE when a stale ownerEndpoint is
   * transport-unreachable (ENOENT / ECONNREFUSED). Only present with owner IPC.
   */
  fallbackAddress?: string;
}

/**
 * Dual-track local daemon resolution (#13415). Fresh on every call: Windows
 * daemons bind a NEW random named pipe on each start, so long-lived connections
 * must re-read `paseo.pid` on every connect/reconnect attempt instead of
 * caching the endpoint.
 */
export function resolveLocalDaemonEndpoint(home: string): LocalDaemonEndpoint {
  const pid = readPidInfo(home);
  const owner = pid.ownerEndpoint ? resolveOwnerIpcAddress(pid.ownerEndpoint) : null;
  const rawFallback = pid.listen ?? readConfigListen(home);
  let fallback: string | undefined;
  try {
    fallback = rawFallback ? validateListen(rawFallback) : "127.0.0.1:6767";
  } catch {
    // A non-local/invalid listen never becomes a dial target. With a valid
    // owner IPC endpoint it is simply not offered as a fallback; without one
    // the resolution fails closed below.
    fallback = undefined;
  }
  if (owner) {
    return { address: owner, isOwnerIpc: true, ...(fallback ? { fallbackAddress: fallback } : {}) };
  }
  if (!fallback) throw unavailable("only loopback daemon connections are allowed");
  return { address: fallback, isOwnerIpc: false };
}

/** Legacy string form kept for callers/tests: the dial address of the resolution. */
export function resolveLocalDaemonAddress(home: string): string {
  return resolveLocalDaemonEndpoint(home).address;
}

export function readLocalCredentialToken(home: string): string | null {
  try {
    const token = readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}
