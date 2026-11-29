import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { restorePaseoWorkspace } from "./workspace-restore";

const harness = vi.hoisted(() => ({
  files: new Map<string, string>(),
  target: "",
  exists: true,
  client: {
    connect: vi.fn<() => Promise<void>>(),
    restoreWorkspace: vi.fn<(id: string) => Promise<void>>(),
    close: vi.fn<() => Promise<void>>(),
  },
  construct: vi.fn(),
  reads: vi.fn(),
}));

vi.mock("node:fs", () => ({
  readFileSync: (file: string) => {
    harness.reads(file);
    const value = harness.files.get(file);
    if (value === undefined) throw new Error("ENOENT");
    return value;
  },
  existsSync: (file: string) => file.endsWith("daemon-client.js")
    ? harness.exists
    : harness.files.has(file),
  realpathSync: (file: string) => file.replace(
    path.join("plugin-sdk", "current"), path.join("plugin-sdk", harness.target),
  ),
}));

vi.mock("@getpaseo/client/internal/daemon-client", () => ({
  DaemonClient: class {
    constructor() { throw new Error("Plugin-local client fallback forbidden"); }
  },
}));

const home = path.resolve("synthetic-paseo-home");
const healthFile = path.join(home, "plugin-compat", "upgrade-health.json");
const currentFile = path.join(home, "plugin-sdk", "current-sdk.json");
const packageFile = path.join(home, "plugin-sdk", "current", "node_modules", "@getpaseo", "client", "package.json");

class FakeDaemonClient {
  constructor(config: unknown) { harness.construct(config); }
  connect() { return harness.client.connect(); }
  restoreWorkspace(id: string) { return harness.client.restoreWorkspace(id); }
  close() { return harness.client.close(); }
}

const importModule = vi.fn<(url: string) => Promise<unknown>>();

function select(version: string) {
  harness.target = version;
  const selection = { version, directory: path.join(home, "plugin-sdk", version) };
  const candidate = { ...selection, status: "verified" };
  const checkedAt = "2026-11-06T02:32:05.672Z";
  harness.files.set(healthFile, JSON.stringify({
    schemaVersion: 1, daemonVersion: version, status: "passed", checkedAt,
    sdk: candidate, current: selection, currentSdkDirectory: selection.directory,
  }));
  harness.files.set(currentFile, JSON.stringify({
    schemaVersion: 1, daemonVersion: version, status: "passed", updatedAt: checkedAt,
    candidate, current: selection,
  }));
  harness.files.set(packageFile, JSON.stringify({ name: "@getpaseo/client", version }));
}

beforeEach(() => {
  vi.resetAllMocks();
  harness.files.clear();
  harness.exists = true;
  select("0.15.2");
  harness.files.set(path.join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:7777" }));
  harness.files.set(path.join(home, "local-credential"), "x".repeat(43));
  harness.client.connect.mockResolvedValue();
  harness.client.restoreWorkspace.mockResolvedValue();
  harness.client.close.mockResolvedValue();
  importModule.mockResolvedValue({ DaemonClient: FakeDaemonClient });
});

describe("managed current SDK workspace restore", () => {
  test("restores without the retired patrol or its receipt files", async () => {
    harness.files.delete(healthFile);
    harness.files.delete(currentFile);
    await restorePaseoWorkspace("workspace-1", { home, importModule });
    expect(harness.client.restoreWorkspace).toHaveBeenCalledExactlyOnceWith("workspace-1");
    expect(harness.reads.mock.calls.flat()).not.toContain(healthFile);
    expect(harness.reads.mock.calls.flat()).not.toContain(currentFile);
  });
  test("validates selected host version and restores through its canonical SDK file URL", async () => {
    await restorePaseoWorkspace("workspace-1", { home, importModule });
    const modulePath = path.join(home, "plugin-sdk", "0.15.2", "node_modules", "@getpaseo", "client", "dist", "daemon-client.js");
    expect(importModule).toHaveBeenCalledExactlyOnceWith(pathToFileURL(modulePath).href);
    const config = harness.construct.mock.calls[0]![0];
    expect(config).toMatchObject({ url: "ws://127.0.0.1:7777/ws", clientId: "archived-session-cleanup", clientType: "cli", reconnect: { enabled: false } });
    expect(config.localCredential()).toBe("x".repeat(43));
    expect(harness.client.restoreWorkspace).toHaveBeenCalledExactlyOnceWith("workspace-1");
    expect(harness.client.close).toHaveBeenCalledOnce();
  });

  test("follows a validated SDK upgrade with a different import URL in the same process", async () => {
    await restorePaseoWorkspace("workspace-1", { home, importModule });
    select("0.16.0");
    await restorePaseoWorkspace("workspace-2", { home, importModule });
    const urls = importModule.mock.calls.map(([url]) => url);
    expect(urls[0]).toContain("/plugin-sdk/0.15.2/");
    expect(urls[1]).toContain("/plugin-sdk/0.16.0/");
    expect(harness.client.restoreWorkspace.mock.calls).toEqual([["workspace-1"], ["workspace-2"]]);
  });

  test.each([healthFile, currentFile])("does not require the retired patrol receipt %s", async (file) => {
    harness.files.delete(file);
    await restorePaseoWorkspace("workspace-1", { home, importModule });
    expect(harness.client.restoreWorkspace).toHaveBeenCalledOnce();
    expect(harness.reads.mock.calls.flat()).not.toContain(file);
  });

  test.each([
    { file: healthFile, content: "invalid-json" },
    { file: healthFile, content: JSON.stringify({ daemonVersion: "0.15.2", status: "failed" }) },
    { file: healthFile, content: JSON.stringify({ daemonVersion: "../../outside" }) },
    { file: currentFile, content: JSON.stringify({ version: "0.15.1" }) },
  ])("ignores obsolete patrol metadata: $file $content", async ({ file, content }) => {
    harness.files.set(file, content);
    await restorePaseoWorkspace("workspace-1", { home, importModule });
    expect(harness.client.restoreWorkspace).toHaveBeenCalledOnce();
    expect(harness.reads.mock.calls.flat()).not.toContain(file);
  });

  test("refuses a current junction pointing at the wrong SDK version", async () => {
    harness.target = "0.15.1";
    await expect(restorePaseoWorkspace("workspace-1", { home, importModule })).rejects.toThrow(/Workspace restore unavailable:.*current/);
    expect(importModule).not.toHaveBeenCalled();
  });

  test.each([
    { status: "blocked" },
    { daemonVersion: "0.15.1" },
    { updatedAt: "different-check-generation" },
    { current: { version: "0.15.1", directory: path.join(home, "plugin-sdk", "0.15.1") } },
    { candidate: { version: "0.15.2", directory: path.join(home, "plugin-sdk", "0.15.2"), status: "unavailable" } },
  ])("legacy patrol status cannot block a user restore: %o", async (override) => {
    harness.files.set(currentFile, JSON.stringify({ ...JSON.parse(harness.files.get(currentFile)!), ...override }));
    await restorePaseoWorkspace("workspace-1", { home, importModule });
    expect(harness.client.restoreWorkspace).toHaveBeenCalledOnce();
    expect(harness.reads.mock.calls.flat()).not.toContain(currentFile);
    expect(harness.client.connect).toHaveBeenCalledOnce();
  });

  test.each([
    { name: "unexpected-package", version: "0.15.2" },
    { name: "@getpaseo/client", version: "0.15.1" },
  ])("still rejects mismatched restore dependencies: %o", async (content) => {
    harness.files.set(packageFile, JSON.stringify(content));
    await expect(restorePaseoWorkspace("workspace-1", { home, importModule })).rejects.toThrow(/Workspace restore unavailable:/);
    expect(importModule).not.toHaveBeenCalled();
    expect(harness.client.connect).not.toHaveBeenCalled();
  });

  test("refuses a missing current client module without another fallback", async () => {
    harness.exists = false;
    await expect(restorePaseoWorkspace("workspace-1", { home, importModule })).rejects.toThrow(/Workspace restore unavailable:/);
    expect(importModule).not.toHaveBeenCalled();
  });

  test("reports import failures clearly before opening a connection", async () => {
    importModule.mockRejectedValue(new Error("Module removed"));
    await expect(restorePaseoWorkspace("workspace-1", { home, importModule })).rejects.toThrow(/Workspace restore unavailable:.*load/);
    expect(harness.client.connect).not.toHaveBeenCalled();
  });

  test.each([{}, { DaemonClient: class {} }])("checks the raw recovery capability before constructing a client: %o", async (module) => {
    importModule.mockResolvedValue(module);
    await expect(restorePaseoWorkspace("workspace-1", { home, importModule })).rejects.toThrow(/Workspace restore unavailable:.*restoreWorkspace/);
    expect(harness.construct).not.toHaveBeenCalled();
    expect(harness.client.connect).not.toHaveBeenCalled();
  });

  test("rejects a selection change during module import before connecting", async () => {
    importModule.mockImplementation(async () => {
      select("0.16.0");
      return { DaemonClient: FakeDaemonClient };
    });
    await expect(restorePaseoWorkspace("workspace-1", { home, importModule })).rejects.toThrow(/Workspace restore unavailable:.*changed/);
    expect(harness.construct).not.toHaveBeenCalled();
    expect(harness.client.connect).not.toHaveBeenCalled();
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

  test.each(["connect", "restoreWorkspace"] as const)("preserves %s errors and closes without retrying", async (method) => {
    harness.client[method].mockRejectedValue(new Error("Daemon rejected restore"));
    harness.client.close.mockRejectedValue(new Error("Close failed"));
    await expect(restorePaseoWorkspace("workspace-1", { createClient: () => harness.client })).rejects.toThrow("Daemon rejected restore");
    expect(harness.client.close).toHaveBeenCalledOnce();
    expect(harness.client.restoreWorkspace).toHaveBeenCalledTimes(method === "connect" ? 0 : 1);
  });
});
