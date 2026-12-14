import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, test, vi } from "vitest";

/**
 * v0.6.1: the DEFAULT production path of server/run-command.ts reuses the
 * SDK's public process primitives. This suite runs under the MAIN vitest
 * config (no ui-structure aliases): `importOriginal` loading the real
 * `@getpaseo/plugin/server` entry is itself the regression proof that the
 * canonical doubles no longer intercept server SDK imports — under the old
 * global alias this import would hit the uncovered-entry poison and throw.
 * The spies wrap the REAL implementations, so the Windows tree-kill below is
 * a genuine taskkill /T /F run, not a fake.
 */
vi.mock("@getpaseo/plugin/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@getpaseo/plugin/server")>();
  return {
    ...actual,
    spawnProcess: vi.fn((...args: Parameters<typeof actual.spawnProcess>) =>
      actual.spawnProcess(...args),
    ),
    terminateProcess: vi.fn((...args: Parameters<typeof actual.terminateProcess>) =>
      actual.terminateProcess(...args),
    ),
  };
});

import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";

import { createRunCommand } from "./run-command";

beforeEach(() => {
  vi.mocked(spawnProcess).mockClear();
  vi.mocked(terminateProcess).mockClear();
});

describe("SDK process primitives on the default production path", () => {
  test("the real SDK server entry loads unintercepted under the main config", () => {
    expect(typeof spawnProcess).toBe("function");
    expect(typeof terminateProcess).toBe("function");
  });

  test("a default invocation launches through SDK spawnProcess with the group/stdio options", async () => {
    const run = createRunCommand();
    const result = await run(process.execPath, ["-e", "process.stdout.write('ok')"]);
    expect(result).toEqual({ stdout: "ok", stderr: "" });
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    const [command, args, options] = vi.mocked(spawnProcess).mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(args).toEqual(["-e", "process.stdout.write('ok')"]);
    expect(options).toMatchObject({
      windowsHide: true,
      // POSIX keeps detached process-group leadership for the whole-tree kill.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(terminateProcess).not.toHaveBeenCalled();
  });

  test("injected primitives bypass the SDK launcher (unit-test path stays injectable)", async () => {
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.pid = 42;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const run = createRunCommand({ spawn: () => child as never, kill: () => {}, platform: "linux" });
    const promise = run("codex", ["delete", "t-1"], { timeoutMs: 1_000 });
    child.stdout.emit("data", Buffer.from("out"));
    child.emit("close", 0, null);
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== "win32")("Windows production termination", () => {
  test("a timeout terminates through SDK terminateProcess (taskkill /T /F retry semantics)", async () => {
    const run = createRunCommand();
    await expect(
      run(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(terminateProcess).toHaveBeenCalledTimes(1);
    const child = vi.mocked(terminateProcess).mock.calls[0]![0];
    expect(child.pid).toBeGreaterThan(0);
    // The real terminateProcess ran: taskkill is asynchronous, so poll until
    // the child is gone (same terminal-state polling as the real tree-kill
    // regression in run-command.test.ts).
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && isAlive(child.pid!)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isAlive(child.pid!)).toBe(false);
  }, 15_000);
});