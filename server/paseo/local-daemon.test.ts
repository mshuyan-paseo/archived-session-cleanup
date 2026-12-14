import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { readLocalCredentialToken, resolveLocalDaemonAddress } from "./local-daemon";

/**
 * Migrated from the former workspace-restore.test.ts (task G module 1): the
 * address/credential contract now lives in the gateway's local-daemon module.
 */

const harness = vi.hoisted(() => ({
  files: new Map<string, string>(),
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
      expect(() => resolveLocalDaemonAddress(home)).toThrow(/loopback/);
    },
  );

  // v0.6.1: the official host-target grammar replaces the loopback-only regex,
  // so every local IPC form the daemon can record is accepted unchanged.
  test.each([
    ["unix:///tmp/paseo-daemon.sock", "unix:///tmp/paseo-daemon.sock"],
    ["/tmp/paseo-daemon.sock", "/tmp/paseo-daemon.sock"],
    ["pipe://paseo-daemon", "pipe://paseo-daemon"],
    ["\\\\.\\pipe\\paseo-daemon", "\\\\.\\pipe\\paseo-daemon"],
    ["tcp://127.0.0.1:6767", "tcp://127.0.0.1:6767"],
    ["tcp://localhost:6767", "tcp://localhost:6767"],
    ["tcp://[::1]:6767", "tcp://[::1]:6767"],
    ["ws://127.0.0.1:6767", "ws://127.0.0.1:6767"],
    ["ws://localhost:6767/ws", "ws://localhost:6767/ws"],
  ])("accepts local IPC / protocol-headed listen %s", (rawListen, expected) => {
    harness.files.set(pidFile, JSON.stringify({ listen: rawListen }));
    expect(resolveLocalDaemonAddress(home)).toBe(expected);
  });

  test.each([
    "ssh://user@127.0.0.1:22",
    "tcp://192.168.1.5:6767",
    "ws://example.com:6767",
    "wss://remote.example.com:443",
    "tcp://127.0.0.1:0",
    "not a valid target",
  ])("refuses remote, tunneled or malformed target %s", (rawListen) => {
    harness.files.set(pidFile, JSON.stringify({ listen: rawListen }));
    expect(() => resolveLocalDaemonAddress(home)).toThrow(/loopback/);
  });
});

describe("readLocalCredentialToken", () => {
  test("returns a well-formed 43-char token", () => {
    expect(readLocalCredentialToken(home)).toBe("x".repeat(43));
  });

  test("returns null when the credential is missing or malformed", () => {
    harness.files.delete(credFile);
    expect(readLocalCredentialToken(home)).toBeNull();

    harness.files.set(credFile, "too-short");
    expect(readLocalCredentialToken(home)).toBeNull();

    harness.files.set(credFile, `${"x".repeat(42)}!`);
    expect(readLocalCredentialToken(home)).toBeNull();
  });
});