import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { createLeanHostClient } from "@getpaseo/client/node/lean";

import { createPaseoGateway } from "./gateway";
import { resolveLocalDaemonEndpoint } from "./local-daemon";
import { createLocalDaemonTransportFactory } from "./local-transport";

/**
 * Real OS-level local IPC integration tests (#13415, IPC-CONTRACT.md §3).
 * No fake WebSocket: a real node:http server + ws WebSocketServer listens on
 * a real Windows named pipe (\\.\pipe\paseo-test-<hex>) or a real Unix domain
 * socket file, and the production gateway / createLeanHostClient dial it.
 *
 * Scenarios:
 *   A — new daemon: ownerEndpoint, NO local-credential → real handshake and a
 *       real deleteAgent round-trip; hello carries no auth/localCredential;
 *   B — no ownerEndpoint, no local-credential → loopback TCP connects without
 *       ENOENT and without auth;
 *   C — stale ownerEndpoint falls back once to the live loopback listen; a
 *       daemon restart's NEW random pipe is picked up by an auto-reconnect;
 *   D — remote / injected ownerEndpoint values are never dialed.
 */

const SAFE_ID = "4f3c1a2e-9b7d-4c1e-8f00-123456789abc";
const isWindows = process.platform === "win32";
const hex = () => randomBytes(8).toString("hex");

interface ScriptedDaemon {
  address: string;
  hellos: Array<Record<string, unknown>>;
  deleted: string[];
  sockets: WebSocket[];
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A scripted daemon speaking the real envelope protocol over pipe/socket or TCP. */
async function startDaemon(transport: "ipc" | "tcp"): Promise<ScriptedDaemon> {
  const server: Server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  const hellos: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const sockets: WebSocket[] = [];
  wss.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw) => {
      const envelope = JSON.parse(raw.toString()) as {
        type?: string;
        auth?: unknown;
        message?: { type?: string; requestId?: string; agentId?: string };
      };
      if (envelope.type === "hello") {
        hellos.push(envelope as Record<string, unknown>);
        socket.send(JSON.stringify({
          type: "session",
          message: { type: "status", payload: { status: "server_info", serverId: "srv-test", features: {} } },
        }));
        return;
      }
      const message = envelope.message;
      if (envelope.type === "session" && message?.type === "delete_agent_request") {
        deleted.push(message.agentId ?? "");
        socket.send(JSON.stringify({
          type: "session",
          message: { type: "agent_deleted", payload: { requestId: message.requestId, agentId: message.agentId } },
        }));
      }
    });
  });
  const address = transport === "ipc"
    ? (isWindows ? `\\\\.\\pipe\\paseo-test-${hex()}` : path.join(tmpdir(), `paseo-test-${hex()}.sock`))
    : await new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const bound = server.address();
        if (bound === null || typeof bound === "string") reject(new Error("no TCP port"));
        else resolve(`127.0.0.1:${bound.port}`);
      });
    });
  if (transport === "ipc") {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, resolve);
    });
  }
  const close = async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!isWindows && transport === "ipc") await rm(address, { force: true });
  };
  cleanups.push(close);
  return { address, hellos, deleted, sockets, close };
}

async function makeHome(pid: Record<string, unknown> | null, credential?: string): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "asc-ipc-"));
  if (pid) await writeFile(path.join(home, "paseo.pid"), JSON.stringify(pid), "utf8");
  if (credential !== undefined) await writeFile(path.join(home, "local-credential"), credential, "utf8");
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return home;
}

const poll = async (predicate: () => boolean, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("poll timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe("A: #13415 owner IPC without local-credential", () => {
  test("gateway deleteAgent completes over a real named pipe / Unix socket with an auth-free hello", async () => {
    const owner = await startDaemon("ipc");
    const home = await makeHome({ ownerEndpoint: owner.address, listen: "127.0.0.1:1", serverId: "srv-test" });
    const gateway = createPaseoGateway({ paseoHome: home });
    try {
      await gateway.deleteAgent(SAFE_ID);
      expect(owner.deleted).toEqual([SAFE_ID]);
      expect(owner.hellos.length).toBe(1);
      expect(owner.hellos[0]!.auth).toBeUndefined();
      expect(owner.hellos[0]!.localCredential).toBeUndefined();
      expect(owner.hellos[0]!.clientId).toBe("archived-session-cleanup-gateway");
    } finally {
      await gateway.dispose();
    }
  }, 20_000);

  test("createLeanHostClient connects over the real owner pipe via the re-resolving transportFactory", async () => {
    const owner = await startDaemon("ipc");
    const home = await makeHome({ ownerEndpoint: owner.address });
    const client = createLeanHostClient(owner.address, {
      clientId: "asc-ipc-direct",
      clientType: "cli",
      connectTimeoutMs: 5_000,
      reconnect: { enabled: false },
      transportFactory: createLocalDaemonTransportFactory(home),
    });
    try {
      await client.connect();
      expect(client.isConnected).toBe(true);
      expect(owner.hellos.length).toBe(1);
      expect(owner.hellos[0]!.auth).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 20_000);

  test("a credential file present alongside ownerEndpoint is still neither read nor sent", async () => {
    const owner = await startDaemon("ipc");
    const home = await makeHome({ ownerEndpoint: owner.address }, "x".repeat(43));
    const gateway = createPaseoGateway({ paseoHome: home });
    try {
      await gateway.deleteAgent(SAFE_ID);
      expect(owner.hellos[0]!.auth).toBeUndefined();
    } finally {
      await gateway.dispose();
    }
  }, 20_000);
});

describe("B: legacy loopback without ownerEndpoint and without local-credential", () => {
  test("connects without ENOENT and without hello auth", async () => {
    const legacy = await startDaemon("tcp");
    const home = await makeHome({ listen: legacy.address, serverId: "srv-test" });
    const gateway = createPaseoGateway({ paseoHome: home });
    try {
      await gateway.deleteAgent(SAFE_ID);
      expect(legacy.deleted).toEqual([SAFE_ID]);
      expect(legacy.hellos.length).toBe(1);
      expect(legacy.hellos[0]!.auth).toBeUndefined();
    } finally {
      await gateway.dispose();
    }
  }, 20_000);

  test("a valid legacy credential is still sent on the loopback track", async () => {
    const legacy = await startDaemon("tcp");
    const token = "y".repeat(43);
    const home = await makeHome({ listen: legacy.address }, token);
    const gateway = createPaseoGateway({ paseoHome: home });
    try {
      await gateway.deleteAgent(SAFE_ID);
      expect(legacy.hellos[0]!.auth).toEqual({ kind: "localCredential", token });
    } finally {
      await gateway.dispose();
    }
  }, 20_000);
});

describe("C: stale ownerEndpoint fallback and restart re-resolution", () => {
  test("a stale owner pipe falls back once to the live loopback listen", async () => {
    const legacy = await startDaemon("tcp");
    const stale = isWindows
      ? `\\\\.\\pipe\\paseo-test-stale-${hex()}`
      : path.join(tmpdir(), `paseo-stale-${hex()}.sock`);
    const home = await makeHome({ ownerEndpoint: stale, listen: legacy.address });
    const gateway = createPaseoGateway({ paseoHome: home });
    try {
      await gateway.deleteAgent(SAFE_ID);
      expect(legacy.deleted).toEqual([SAFE_ID]);
      expect(legacy.hellos.length).toBe(1);
      expect(legacy.hellos[0]!.auth).toBeUndefined();
    } finally {
      await gateway.dispose();
    }
  }, 20_000);

  test("auto-reconnect re-reads paseo.pid and dials the daemon's NEW random pipe", async () => {
    const first = await startDaemon("ipc");
    const home = await makeHome({ ownerEndpoint: first.address });
    const client = createLeanHostClient(first.address, {
      clientId: "asc-ipc-reconnect",
      clientType: "cli",
      connectTimeoutMs: 5_000,
      reconnect: { enabled: true, baseDelayMs: 50, maxDelayMs: 200 },
      transportFactory: createLocalDaemonTransportFactory(home),
    });
    try {
      await client.connect();
      expect(first.hellos.length).toBe(1);
      // Daemon restart: a NEW random pipe is bound and paseo.pid rewritten.
      const second = await startDaemon("ipc");
      await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: second.address }), "utf8");
      // Drop the live connection server-side; the SDK must reconnect to the NEW pipe.
      for (const socket of first.sockets) socket.terminate();
      await poll(() => second.hellos.length >= 1);
      expect(second.hellos[0]!.auth).toBeUndefined();
      expect(second.hellos[0]!.clientId).toBe("asc-ipc-reconnect");
      expect(first.hellos.length).toBe(1); // the stale pipe is never dialed again
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("D: forward safety — remote and injected endpoints are never dialed", () => {
  test("a remote UNC ownerEndpoint is ignored; the loopback listen carries the removal", async () => {
    const legacy = await startDaemon("tcp");
    const home = await makeHome({
      ownerEndpoint: "\\\\other-host\\pipe\\paseo",
      listen: legacy.address,
    });
    const endpoint = resolveLocalDaemonEndpoint(home);
    expect(endpoint.isOwnerIpc).toBe(false);
    expect(endpoint.address).toBe(legacy.address);
    const gateway = createPaseoGateway({ paseoHome: home });
    try {
      await gateway.deleteAgent(SAFE_ID);
      expect(legacy.deleted).toEqual([SAFE_ID]);
    } finally {
      await gateway.dispose();
    }
  }, 20_000);

  test("injected pipe paths and non-local targets are refused by the resolver", async () => {
    const home = await makeHome(null);
    for (const ownerEndpoint of [
      "\\\\other-host\\pipe\\paseo",
      "pipe://../evil",
      "pipe://a/b",
      "unix://relative.sock",
      "/tmp/../etc/passwd",
      "192.168.1.20:6767",
      "ws://example.com/ws",
    ]) {
      await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint }), "utf8");
      const endpoint = resolveLocalDaemonEndpoint(home);
      expect(endpoint.isOwnerIpc).toBe(false);
      expect(endpoint.address).toBe("127.0.0.1:6767");
    }
    await writeFile(
      path.join(home, "paseo.pid"),
      JSON.stringify({ ownerEndpoint: "\\\\.\\pipe\\ok", listen: "192.168.1.20:6767" }),
      "utf8",
    );
    // Valid owner IPC still wins; the remote listen is not offered as fallback.
    const endpoint = resolveLocalDaemonEndpoint(home);
    expect(endpoint.isOwnerIpc).toBe(true);
    expect(endpoint.fallbackAddress).toBeUndefined();
  });
});