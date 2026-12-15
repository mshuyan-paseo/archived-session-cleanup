import { connect as netConnect } from "node:net";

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
    return createIpcTransport(target.socketPath, attemptOptions);
  }
  return createHostTransportFactory(address)(attemptOptions);
}

/**
 * A DaemonTransport over one `ws` WebSocket dialing a local IPC endpoint.
 * Event semantics mirror the SDK's createWebSocketTransportFactory: open /
 * close({code, reason}) / error(Error) / message(data, isBinary), send gated
 * on readyState with a bounded drain wait, close codes/reasons normalized to
 * what every WebSocket runtime accepts.
 */
function createIpcTransport(socketPath: string, attemptOptions: TransportAttemptOptions): DaemonTransport {
  const socket = new WebSocket("ws://localhost/ws", attemptOptions.protocols, {
    headers: attemptOptions.headers,
    createConnection: () => netConnect(socketPath),
    maxPayload: 100 * 1024 * 1024,
  });
  try {
    socket.binaryType = "arraybuffer";
  } catch {
    // no-op
  }
  // Release the pipe/socket handle even if the peer never answers the close frame.
  socket.once("close", () => socket.terminate());

  return {
    supportsDrain: true,
    local: true,
    send(data) {
      if (socket.readyState !== 1) {
        throw new Error(`WebSocket not open (readyState=${socket.readyState})`);
      }
      socket.send(data);
      if (socket.bufferedAmount > 1024 * 1024) {
        return new Promise<void>((resolve, reject) => {
          const drain = () => {
            if (socket.readyState !== 1) {
              reject(new Error("WebSocket closed while draining"));
              return;
            }
            if (socket.bufferedAmount <= 1024 * 1024) {
              resolve();
              return;
            }
            setTimeout(drain, 10);
          };
          drain();
        });
      }
    },
    close(code, reason) {
      // Closing a connecting `ws` socket can emit an error; keep a temporary
      // no-op handler so teardown never crashes with an unhandled error event.
      const noop = () => {};
      socket.on("error", noop);
      socket.once("close", () => socket.off("error", noop));
      try {
        socket.close(sendableCloseCode(code), sendableCloseReason(reason));
      } catch {
        socket.terminate();
      }
    },
    onOpen(handler) {
      socket.on("open", handler);
      return () => socket.off("open", handler);
    },
    onClose(handler) {
      const listener = (code: number, reason: Buffer) => handler({ code, reason: reason?.toString() ?? "" });
      socket.on("close", listener);
      return () => socket.off("close", listener);
    },
    onError(handler) {
      socket.on("error", handler);
      return () => socket.off("error", handler);
    },
    onMessage(handler) {
      const listener = (data: unknown, isBinary: boolean) => handler(data, isBinary);
      socket.on("message", listener);
      return () => socket.off("message", listener);
    },
  };
}

/** WHATWG close codes: 1000 or 3000-4999 only (mirrors the SDK normalization). */
function sendableCloseCode(code: number | undefined): number {
  if (code === 1000 || (code !== undefined && code >= 3000 && code <= 4999)) return code;
  return 1000;
}

const MAX_CLOSE_REASON_BYTES = 123;
function sendableCloseReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const encoder = new TextEncoder();
  if (encoder.encode(reason).byteLength <= MAX_CLOSE_REASON_BYTES) return reason;
  let truncated = "";
  let bytes = 0;
  for (const character of reason) {
    bytes += encoder.encode(character).byteLength;
    if (bytes > MAX_CLOSE_REASON_BYTES) break;
    truncated += character;
  }
  return truncated;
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