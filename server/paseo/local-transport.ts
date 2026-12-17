import { connect as netConnect } from "node:net";

import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { WebSocketLike } from "@getpaseo/client/internal/daemon-client-transport-types";
import { createHostTransportFactory } from "@getpaseo/client/node/lean";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { WebSocket } from "ws";

import { resolveLocalDaemonEndpoint } from "./local-daemon";

/**
 * Re-resolving local daemon transport factory (#13415).
 *
 * `DaemonClientCore` calls its `transportFactory` on EVERY connection attempt
 * (initial connect and every auto-reconnect). The default factory binds one
 * fixed address for the client's lifetime — on Windows that would keep dialing
 * a stale random named pipe forever after a daemon restart. This factory
 * instead re-reads `<home>/paseo.pid` on each attempt, so a restarted daemon's
 * fresh `ownerEndpoint` is picked up automatically.
 *
 * IPC dials use the upstream 21b2705 shape: `new WebSocket("ws://localhost/ws",
 * protocols, { headers, createConnection: () => net.connect(socketPath),
 * maxPayload })`. This is REQUIRED on Windows named pipes with Node >= 24:
 * the `ws` package's default `socketPath` option keeps the URL's host/port in
 * the connect options and Node's autoSelectFamily then dials TCP
 * `localhost:80` instead of the pipe (verified ECONNREFUSED on Node 24.18).
 * TCP endpoints keep the SDK's public `createHostTransportFactory`.
 * The IPC dial reuses the official `createWebSocketTransportFactory` wrapper
 * (drain wait, close code/reason normalization, binaryType, early-close error
 * suppression) with only the dial function custom — the same shape as
 * antigravity-accounts and dsh-orchestrator (A-ASC-1).
 *
 * When an attempt dials an owner IPC endpoint and a validated local fallback
 * listen exists, a transport-unreachable failure BEFORE the socket opens
 * (stale pipe: ENOENT / ECONNREFUSED / close) is retried ONCE against that
 * fallback — still strictly local. Failures after the socket opened, and any
 * failure of the fallback itself, propagate to the client's normal reconnect
 * logic (which calls this factory again and thus re-resolves once more).
 */

/** Public type derivation: the factory returned by createHostTransportFactory. */
export type LocalDaemonTransportFactory = ReturnType<typeof createHostTransportFactory>;
type TransportAttemptOptions = Parameters<LocalDaemonTransportFactory>[0];
type DaemonTransport = ReturnType<LocalDaemonTransportFactory>;

export function createLocalDaemonTransportFactory(home: string): LocalDaemonTransportFactory {
  return (attemptOptions) => {
    // Fresh resolution per attempt: never reuse a stale pipe/socket name.
    const endpoint = resolveLocalDaemonEndpoint(home);
    const primary = openTransport(endpoint.address, attemptOptions);
    if (!endpoint.isOwnerIpc || !endpoint.fallbackAddress) return primary;
    return withOwnerFallback(primary, endpoint.fallbackAddress, attemptOptions);
  };
}

/** Dial one address: IPC via the createConnection shape, TCP via the SDK factory. */
function openTransport(address: string, attemptOptions: TransportAttemptOptions): DaemonTransport {
  let target: ReturnType<typeof parseHostTarget> | null = null;
  try {
    target = parseHostTarget(address);
  } catch {
    target = null;
  }
  if (target?.kind === "socket" && target.socketPath) {
    return createIpcTransportFactory(target.socketPath)(attemptOptions);
  }
  return createHostTransportFactory(address)(attemptOptions);
}

/**
 * IPC dial factory (A-ASC-1): the official `createWebSocketTransportFactory`
 * owns every transport semantic (send gated on readyState with a bounded drain
 * wait, close code/reason normalization, binaryType, early-close error
 * suppression); only the dial function is custom, keeping the upstream 21b2705
 * `createConnection` shape that Windows named pipes need on Node >= 24.
 */
function createIpcTransportFactory(socketPath: string) {
  return createWebSocketTransportFactory((_url, options) => {
    const socket = new WebSocket("ws://localhost/ws", options?.protocols, {
      headers: options?.headers,
      createConnection: () => netConnect(socketPath),
      maxPayload: 100 * 1024 * 1024,
    });
    // Release the pipe/socket handle even if the peer never answers the close
    // frame. Kept inside the dial function so every official-wrapper transport
    // over this dial inherits it (A-ASC-1 implementation note).
    socket.once("close", () => socket.terminate());
    // @types/ws types addEventListener with a narrow event-name union; the
    // official wrapper only uses the loose WebSocketLike surface, which ws
    // satisfies at runtime (same dial shape as antigravity-accounts / dsh).
    return socket as unknown as WebSocketLike;
  });
}

/**
 * Wraps the owner IPC transport with a one-shot pre-open fallback to the
 * legacy local listen. Handlers attach before the inner transport exists;
 * events are forwarded from whichever transport is active. Once the primary
 * has opened, its close/error are forwarded unchanged (mid-session drops are
 * the client's reconnect concern, not a fallback trigger).
 */
function withOwnerFallback(
  primary: DaemonTransport,
  fallbackAddress: string,
  attemptOptions: TransportAttemptOptions,
): DaemonTransport {
  const opens = new Set<() => void>();
  const closes = new Set<(event?: unknown) => void>();
  const errors = new Set<(event?: unknown) => void>();
  const messages = new Set<(data: unknown, isBinary: boolean) => void>();
  let active: DaemonTransport | null = null;
  let closed = false;
  let opened = false;
  let fallbackStarted = false;

  const startFallback = (): void => {
    if (fallbackStarted || closed) return;
    fallbackStarted = true;
    try {
      primary.close();
    } catch {
      // The failed primary may already be gone.
    }
    let next: DaemonTransport;
    try {
      next = openTransport(fallbackAddress, attemptOptions);
    } catch (error) {
      for (const handler of errors) handler(error);
      for (const handler of closes) handler(undefined);
      return;
    }
    wire(next, false);
  };

  const wire = (transport: DaemonTransport, isPrimary: boolean): void => {
    active = transport;
    transport.onOpen(() => {
      opened = true;
      if (!closed) for (const handler of opens) handler();
    });
    transport.onClose((event) => {
      if (closed) return;
      if (!opened && isPrimary) {
        // Pre-open close = transport unreachable: try the local fallback once.
        startFallback();
        return;
      }
      for (const handler of closes) handler(event);
    });
    transport.onError((error) => {
      if (closed) return;
      if (!opened && isPrimary) {
        startFallback();
        return;
      }
      for (const handler of errors) handler(error);
    });
    transport.onMessage((data, isBinary) => {
      if (!closed) for (const handler of messages) handler(data, isBinary);
    });
  };

  wire(primary, true);

  return {
    get supportsDrain() {
      return active?.supportsDrain;
    },
    get maxFrameBytes() {
      return active?.maxFrameBytes;
    },
    local: true,
    send(data) {
      if (closed || !active) throw new Error("Host transport is unavailable");
      return active.send(data);
    },
    close(code, reason) {
      if (closed) return;
      closed = true;
      try {
        active?.close(code, reason);
      } catch {
        // Ignore teardown errors.
      }
    },
    onOpen(handler) {
      opens.add(handler);
      return () => opens.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
      return () => closes.delete(handler);
    },
    onError(handler) {
      errors.add(handler);
      return () => errors.delete(handler);
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
  };
}
