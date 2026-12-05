import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { resolveLocalDaemonAddress, restorePaseoWorkspace } from "./workspace-restore";

const harness = vi.hoisted(() => ({
  files: new Map<string, string>(),
  client: {
    connect: vi.fn<() => Promise<void>>(),
    restoreWorkspace: vi.fn<(id: string) => Promise<void>>(),
    close: vi.fn<() => Promise<void>>(),
  },
  hostClientFactory: vi.fn(),
  reads: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (file: unknown, ...rest: unknown[]) => {
      if (typeof file === "string") {
        harness.reads(file);
        if (file.startsWith(home)) {
          const value = harness.files.get(file);
          if (value === undefined) throw new Error("ENOENT");
          return value;
        }
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    },
  };
});

const home = path.resolve("synthetic-paseo-home");
const pidFile = path.join(home, "paseo.pid");
const credFile = path.join(home, "local-credential");

beforeEach(() => {
  vi.resetAllMocks();
  harness.files.clear();
  harness.files.set(pidFile, JSON.stringify({ listen: "127.0.0.1:7777" }));
  harness.files.set(credFile, "x".repeat(43));
  harness.client.connect.mockResolvedValue();
  harness.client.restoreWorkspace.mockResolvedValue();
  harness.client.close.mockResolvedValue();
  harness.hostClientFactory.mockReturnValue(harness.client);
});

describe("resolveLocalDaemonAddress", () => {
  test.each([
    ["127.0.0.1:7777", "127.0.0.1:7777"],
    ["localhost:6768", "localhost:6768"],
    ["0.0.0.0:6768", "127.0.0.1:6768"],
    ["[::]:6768", "[::1]:6768"],
    ["[::1]:6768", "[::1]:6768"],
  ])("normalizes valid loopback listen %s to %s", (rawListen, expected) => {
    harness.files.set(pidFile, JSON.stringify({ listen: rawListen }));
    expect(resolveLocalDaemonAddress(home)).toBe(expected);
  });

  test("falls back to 127.0.0.1:6767 when paseo.pid is missing or unreadable", () => {
    harness.files.delete(pidFile);
    expect(resolveLocalDaemonAddress(home)).toBe("127.0.0.1:6767");

    harness.files.set(pidFile, "corrupt-json");
    expect(resolveLocalDaemonAddress(home)).toBe("127.0.0.1:6767");
  });

  test.each(["192.168.1.5:6767", "10.0.0.2:7777", "127.0.0.1:0", "127.0.0.1:70000", "example.com:6767"])(
    "refuses non-loopback or invalid listen target %s",
    (rawListen) => {
      harness.files.set(pidFile, JSON.stringify({ listen: rawListen }));
      expect(() => resolveLocalDaemonAddress(home)).toThrow(/Workspace restore unavailable:.*loopback/);
    },
  );
});

describe("public createHostClient workspace restore", () => {
  test("restores through public createHostClient without probing plugin-sdk directories", async () => {
    await restorePaseoWorkspace("workspace-1", {
      home,
      createHostClient: harness.hostClientFactory,
    });

    expect(harness.hostClientFactory).toHaveBeenCalledTimes(1);
    const [connection, config] = harness.hostClientFactory.mock.calls[0]!;
    expect(connection).toBe("127.0.0.1:7777");
    expect(config).toMatchObject({
      clientId: "archived-session-cleanup",
      clientType: "cli",
      connectTimeoutMs: 5_000,
      reconnect: { enabled: false },
      suppressSendErrors: true,
    });
    expect(config.localCredential()).toBe("x".repeat(43));
    expect(harness.client.connect).toHaveBeenCalledOnce();
    expect(harness.client.restoreWorkspace).toHaveBeenCalledExactlyOnceWith("workspace-1");
    expect(harness.client.close).toHaveBeenCalledOnce();

    const readPaths = harness.reads.mock.calls.flat();
    expect(readPaths.some((p) => String(p).includes("plugin-sdk"))).toBe(false);
  });

  test("passes undefined credential when local-credential is missing or malformed", async () => {
    harness.files.delete(credFile);
    await restorePaseoWorkspace("workspace-1", {
      home,
      createHostClient: harness.hostClientFactory,
    });
    expect(harness.hostClientFactory.mock.calls[0]![1].localCredential()).toBeUndefined();

    harness.files.set(credFile, "too-short");
    expect(harness.hostClientFactory.mock.calls[0]![1].localCredential()).toBeUndefined();
  });

  test("rejects non-loopback daemon address before constructing client", async () => {
    harness.files.set(pidFile, JSON.stringify({ listen: "192.168.1.5:6767" }));
    await expect(
      restorePaseoWorkspace("workspace-1", {
        home,
        createHostClient: harness.hostClientFactory,
      }),
    ).rejects.toThrow(/Workspace restore unavailable:.*loopback/);
    expect(harness.hostClientFactory).not.toHaveBeenCalled();
  });

  test("keeps existing client injection and connection/restore/close order", async () => {
    const order: string[] = [];
    await restorePaseoWorkspace("workspace-2", {
      createClient: () => ({
        connect: async () => { order.push("connect"); },
        restoreWorkspace: async (id) => { order.push(`restore:${id}`); },
        close: async () => { order.push("close"); },
      }),
    });
    expect(order).toEqual(["connect", "restore:workspace-2", "close"]);
    expect(harness.reads).not.toHaveBeenCalled();
  });

  test.each(["connect", "restoreWorkspace"] as const)(
    "preserves %s errors and closes without retrying",
    async (method) => {
      harness.client[method].mockRejectedValue(new Error("Daemon rejected restore"));
      harness.client.close.mockRejectedValue(new Error("Close failed"));
      await expect(
        restorePaseoWorkspace("workspace-1", { createClient: () => harness.client }),
      ).rejects.toThrow("Daemon rejected restore");
      expect(harness.client.close).toHaveBeenCalledOnce();
      expect(harness.client.restoreWorkspace).toHaveBeenCalledTimes(method === "connect" ? 0 : 1);
    },
  );
});
