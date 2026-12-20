import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createPaseoGateway } from "./gateway";

/**
 * v0.6.1: the DEFAULT managed connection is the lean host client
 * (`createLeanHostClient` from `@getpaseo/client/node/lean`): envelope-level
 * parsing tolerates `projectId: null` responses (projectless workspaces,
 * introduced in 0.22.0 and gated by the client capability opt-in
 * `projectless_workspaces`, which this managed connection advertises) and lowers cold-start
 * memory. These tests prove the default
 * factory wiring, the unchanged connect-failure/reconnect lifecycle and the
 * normalized event stream compatibility — the injected-factory suites in
 * gateway.test.ts keep covering the rest.
 */

const lean = vi.hoisted(() => ({
  createLeanHostClient: vi.fn(),
}));

vi.mock("@getpaseo/client/node/lean", () => ({
  createLeanHostClient: lean.createLeanHostClient,
}));

function makeFakeDaemon() {
  const client = {
    isConnected: false,
    connect: vi.fn(async () => {
      client.isConnected = true;
    }),
    close: vi.fn(async () => {
      client.isConnected = false;
    }),
    deleteAgent: vi.fn(async (_agentId: string) => {}),
    listArchivedWorkspaces: vi.fn(async () => ({ workspaces: [], hasMore: false })),
    subscribe: vi.fn((_handler: (event: unknown) => void) => () => {}),
  };
  return client;
}

const SAFE_ID = "4f3c1a2e-9b7d-4c1e-8f00-123456789abc";
const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

let home: string;

beforeEach(async () => {
  lean.createLeanHostClient.mockReset();
  home = await mkdtemp(path.join(tmpdir(), "paseo-gateway-lean-test-"));
  await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
  await writeFile(path.join(home, "local-credential"), "x".repeat(43), "utf8");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("default lean client wiring", () => {
  test("creates the lean client with the local address and the gateway identity", async () => {
    const daemon = makeFakeDaemon();
    lean.createLeanHostClient.mockReturnValue(daemon);
    const gateway = createPaseoGateway({ paseoHome: home });

    await gateway.deleteAgent(SAFE_ID);

    expect(lean.createLeanHostClient).toHaveBeenCalledTimes(1);
    const [address, config] = lean.createLeanHostClient.mock.calls[0] as [string, Record<string, unknown>];
    expect(address).toBe("127.0.0.1:7777");
    expect(config).toMatchObject({
      clientId: "archived-session-cleanup-gateway",
      clientType: "cli",
      connectTimeoutMs: 5_000,
      reconnect: { enabled: true },
      suppressSendErrors: true,
      // G1-05: the default factory wiring carries the projectless opt-in.
      capabilities: { projectless_workspaces: true },
    });
    // 0.22.0 static contract: the TCP track reads the credential file ONCE at
    // client creation and passes it as the static legacyLocalCredential string.
    expect(config.legacyLocalCredential).toBe("x".repeat(43));
    expect(daemon.connect).toHaveBeenCalledTimes(1);
    expect(daemon.deleteAgent).toHaveBeenCalledWith(SAFE_ID);

    await gateway.dispose();
    expect(daemon.close).toHaveBeenCalledTimes(1);
  });

  test("#13415: ownerEndpoint is dialed with a re-resolving transportFactory and NO credential wiring", async () => {
    const pipe = "\\\\.\\pipe\\paseo-owner-test-abc";
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: pipe, listen: "127.0.0.1:7777" }), "utf8");
    const daemon = makeFakeDaemon();
    lean.createLeanHostClient.mockReturnValue(daemon);
    const gateway = createPaseoGateway({ paseoHome: home });

    await gateway.deleteAgent(SAFE_ID);

    const [address, config] = lean.createLeanHostClient.mock.calls[0] as [string, Record<string, unknown>];
    expect(address).toBe(pipe);
    // 0.22.0 static contract: owner IPC is pre-admitted — the credential file
    // (which exists here) is never read and no legacyLocalCredential is attached.
    expect(config.legacyLocalCredential).toBeUndefined();
    // A public transportFactory re-resolves paseo.pid on every attempt.
    expect(typeof config.transportFactory).toBe("function");

    await gateway.dispose();
  });

  test("0.22.0 static credential: failed-connect recreation re-reads the track and the token", async () => {
    // Phase 1 starts on owner IPC; the daemon then restarts into a TCP-only pid.
    const pipe = "\\\\.\\pipe\\paseo-owner-test-stale";
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: pipe, listen: "127.0.0.1:7777" }), "utf8");
    const first = makeFakeDaemon();
    first.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const second = makeFakeDaemon();
    second.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const third = makeFakeDaemon();
    lean.createLeanHostClient
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second)
      .mockReturnValueOnce(third);
    const gateway = createPaseoGateway({ paseoHome: home });

    // Owner IPC client: no credential attached even though the file exists.
    await expect(gateway.deleteAgent(SAFE_ID)).rejects.toThrow("daemon offline");
    const config1 = (lean.createLeanHostClient.mock.calls[0] as [string, Record<string, unknown>])[1];
    expect(config1.legacyLocalCredential).toBeUndefined();

    // Daemon restart: pid loses ownerEndpoint. The recreated TCP client reads
    // the still-present credential file ONCE and attaches the static string.
    await writeFile(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }), "utf8");
    await expect(gateway.deleteAgent(SAFE_ID)).rejects.toThrow("daemon offline");
    const [address2, config2] = lean.createLeanHostClient.mock.calls[1] as [string, Record<string, unknown>];
    expect(address2).toBe("127.0.0.1:7777");
    expect(config2.legacyLocalCredential).toBe("x".repeat(43));

    // Credential file gone (0.22.0 daemons never write it): the next recreation
    // omits the field entirely — tolerant read, no ENOENT, auth-free hello.
    await rm(path.join(home, "local-credential"), { force: true });
    await gateway.deleteAgent(SAFE_ID);
    const config3 = (lean.createLeanHostClient.mock.calls[2] as [string, Record<string, unknown>])[1];
    expect(config3.legacyLocalCredential).toBeUndefined();
    expect(third.deleteAgent).toHaveBeenCalledWith(SAFE_ID);

    await gateway.dispose();
  });

  test("a failed first connect releases the lean instance; the next attempt re-creates it", async () => {
    const failed = makeFakeDaemon();
    failed.connect.mockRejectedValueOnce(new Error("daemon offline"));
    const fresh = makeFakeDaemon();
    lean.createLeanHostClient.mockReturnValueOnce(failed).mockReturnValueOnce(fresh);
    const gateway = createPaseoGateway({ paseoHome: home });

    await expect(gateway.deleteAgent(SAFE_ID)).rejects.toThrow("daemon offline");
    expect(failed.close).toHaveBeenCalledTimes(1);

    await gateway.deleteAgent(SAFE_ID);
    expect(lean.createLeanHostClient).toHaveBeenCalledTimes(2);
    expect(fresh.deleteAgent).toHaveBeenCalledWith(SAFE_ID);

    await gateway.dispose();
  });

  test("agent_deleted on the lean client's normalized stream still drives onDeleted", async () => {
    const daemon = makeFakeDaemon();
    lean.createLeanHostClient.mockReturnValue(daemon);
    const subscription = { release: vi.fn(async () => {}), subscribe: vi.fn() };
    const api = {
      agents: {
        list: vi.fn(async () => ({
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription,
        })),
      },
      observeEvents: vi.fn(() => ({ release: vi.fn(async () => {}), subscribe: vi.fn() })),
      dispose: vi.fn(async () => {}),
    };
    const gateway = createPaseoGateway({
      paseoHome: home,
      createApi: () => api as never,
    });
    const onDeleted = vi.fn();
    const stop = gateway.startObservation({
      onSnapshot: vi.fn(),
      onUpdate: vi.fn(),
      onDeleted,
    });
    await flush();

    expect(daemon.subscribe).toHaveBeenCalledTimes(1);
    const handler = daemon.subscribe.mock.calls[0]![0] as (event: unknown) => void;
    handler({ type: "agent_deleted", agentId: "agent-x" });
    expect(onDeleted).toHaveBeenCalledWith("agent-x");

    stop();
    await gateway.dispose();
  });
});
