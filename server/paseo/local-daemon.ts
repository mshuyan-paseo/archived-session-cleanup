import {
  assertResolutionReady,
  grammarOwnerValidator,
  readLocalCredentialText,
  resolveLocalDaemonCandidates,
  resolveOwnerIpcAddress as sharedResolveOwnerIpcAddress,
} from "../local-daemon-connection";

/**
 * Local daemon discovery for the plugin's single managed gateway connection.
 *
 * Address resolution (owner-IPC-first ordering, multi-listen comma-split,
 * wildcard mapping, local-only filtering, readiness classification) and the
 * credential read live in the shared `server/local-daemon-connection.ts` module
 * (sync-gates template, byte-identical across the five connector plugins). This
 * file is the archived-session-cleanup adapter: it keeps the public contract the
 * gateway/transport consume while delegating all parsing to the shared module.
 *
 * Only LOCAL daemon endpoints are ever accepted: loopback TCP, Windows named
 * pipes and absolute Unix sockets. Non-local remote targets are strictly refused.
 * The owner IPC track (#13415) is pre-admitted by the daemon: no local-credential
 * read and no hello credential. The legacy track tolerates a missing credential.
 */

/**
 * Validates the optional #13415 `ownerEndpoint`. Only genuine local IPC is
 * accepted (Windows named pipe or absolute Unix socket, including the
 * `pipe://` / `unix://` headed forms Paseo's host-target grammar records).
 * Remote UNC hosts, traversal, relative paths and TCP/relay/SSH targets return
 * null so the caller falls back to the legacy listen track.
 */
export function resolveOwnerIpcAddress(raw: string): string | null {
  return sharedResolveOwnerIpcAddress(raw)?.address ?? null;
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
 * Dual-track local daemon resolution (#13415), fresh on every call: Windows
 * daemons bind a NEW random named pipe on each start, so long-lived connections
 * re-read `paseo.pid` on every connect/reconnect attempt instead of caching.
 * Multi-listen config values (e.g. "127.0.0.1:6767,127.0.0.1:6768") are split.
 */
export function resolveLocalDaemonEndpoint(home: string): LocalDaemonEndpoint {
  const resolution = resolveLocalDaemonCandidates(home, grammarOwnerValidator);
  if (resolution.owner) {
    return {
      address: resolution.owner.address,
      isOwnerIpc: true,
      ...(resolution.fallbackListen ? { fallbackAddress: resolution.fallbackListen } : {}),
    };
  }
  if (!resolution.fallbackListen) {
    // Accurate classified error: not-ready (daemon restarting) vs no-address
    // (configured listen is non-local). Never a blanket "loopback only".
    assertResolutionReady(resolution);
  }
  return { address: resolution.fallbackListen as string, isOwnerIpc: false };
}

/** Legacy string form kept for callers/tests: the dial address of the resolution. */
export function resolveLocalDaemonAddress(home: string): string {
  return resolveLocalDaemonEndpoint(home).address;
}

/**
 * The legacy-track credential read (43-char base64url token). Missing/invalid
 * files return null. The guarded read itself lives in the shared module's single
 * credential function; owner IPC never calls this.
 */
export function readLocalCredentialToken(home: string): string | null {
  const token = readLocalCredentialText(home, "local-credential");
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}