import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  buildInvocation,
  createRunCommand,
  DEFAULT_COMMAND_TIMEOUT_MS,
  runCommandWithDefault,
  type RunCommand,
} from "./run-command";
import { assertSafeId } from "./safe-id";

describe("assertSafeId", () => {
  test.each(["4f3c1a2e-9b7d-4c1e-8f00-123456789abc", "ses_123", "thread-1", "A"])(
    "accepts %s",
    (value) => expect(assertSafeId(value, "test")).toBe(value),
  );

  test.each(["", "-rf", "--force", "../escape", "a/b", "a\\b", "a b", "a&b", "a%PATH%", "x".repeat(201), undefined, 42])(
    "rejects %s",
    (value) => expect(() => assertSafeId(value, "test")).toThrow(/Refusing unsafe test ID/),
  );
});

describe("buildInvocation", () => {
  test("runs executables directly on every platform", () => {
    expect(buildInvocation("/usr/bin/codex", ["delete", "t-1"], "linux")).toEqual({
      file: "/usr/bin/codex",
      args: ["delete", "t-1"],
      windowsVerbatimArguments: false,
    });
    expect(buildInvocation("C:\\bin\\codex.exe", ["delete", "t-1"], "win32")).toEqual({
      file: "C:\\bin\\codex.exe",
      args: ["delete", "t-1"],
      windowsVerbatimArguments: false,
    });
  });

  test("quotes every token for Windows batch shims", () => {
    const invocation = buildInvocation(
      "C:\\Program Files (x86)\\npm\\codex.cmd",
      ["delete", "t-1", "--force"],
      "win32",
      { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
    );
    expect(invocation).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/v:off", "/c", '""C:\\Program Files (x86)\\npm\\codex.cmd" "delete" "t-1" "--force""'],
      windowsVerbatimArguments: true,
    });
  });

  test.each(['a"b', "%PATH%", "line\nbreak", "trailing\\", ""])("refuses cmd.exe token %j", (token) => {
    expect(() => buildInvocation("C:\\npm\\codex.cmd", ["delete", token], "win32", {})).toThrow(
      /unsafe argument/,
    );
  });
});

describe.skipIf(process.platform !== "win32")("Windows batch shim execution", () => {
  test("passes arguments verbatim without shell concatenation or DEP0190", async () => {
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo cleanup (shim) "));
    const marker = path.join(fixture, "injected.txt");
    const shim = path.join(fixture, "fake cli.cmd");
    const warnings: string[] = [];
    const onWarning = (warning: Error & { code?: string }) => warnings.push(warning.code ?? warning.name);
    process.on("warning", onWarning);
    try {
      await writeFile(
        shim,
        `@"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
        "utf8",
      );
      const payload = `ses_1 & echo hacked > "${marker}"`.replace(/"/g, "");
      const result = await runCommandWithDefault(undefined, shim, ["delete", payload, "--force"]);
      expect(JSON.parse(result.stdout.trim())).toEqual(["delete", payload, "--force"]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(warnings).not.toContain("DEP0190");
      await expect(access(marker)).rejects.toThrow();
    } finally {
      process.off("warning", onWarning);
      await rm(fixture, { recursive: true, force: true });
    }
  });
});

/**
 * P1-A regression: a provider CLI that never exits must be bounded by a timeout
 * and have its WHOLE process tree terminated, surfacing a classifiable TIMEOUT
 * error (never a silent hang, never a false "missing"/"deleted").
 */
describe("createRunCommand bounded execution (injected primitives)", () => {
  function fakeChild(pid: number) {
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
  }

  test("defaults to a finite timeout constant", () => {
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBeGreaterThan(0);
    expect(Number.isFinite(DEFAULT_COMMAND_TIMEOUT_MS)).toBe(true);
  });

  test("resolves stdout/stderr on a clean exit and clears the timeout", async () => {
    const child = fakeChild(11);
    const run = createRunCommand({ spawn: () => child as never, kill: () => {}, platform: "linux" });
    const promise = run("codex", ["delete", "t-1"], { timeoutMs: 1_000 });
    child.stdout.emit("data", Buffer.from("out"));
    child.stderr.emit("data", Buffer.from("err"));
    child.emit("close", 0, null);
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "err" });
  });

  test("decodes a multi-byte UTF-8 character split across data chunks (P2-2)", async () => {
    const child = fakeChild(21);
    const run = createRunCommand({ spawn: () => child as never, kill: () => {}, platform: "linux" });
    const promise = run("codex", ["delete", "t-1"], { timeoutMs: 1_000 });
    // "删除会话 abc ✓": every multi-byte character is cut at a byte boundary.
    const bytes = Buffer.from("删除会话 abc ✓", "utf8");
    child.stdout.emit("data", bytes.subarray(0, 1)); // first byte of 删
    child.stdout.emit("data", bytes.subarray(1, 3)); // rest of 删
    child.stderr.emit("data", bytes.subarray(3, 5)); // first two bytes of 除
    child.stderr.emit("data", bytes.subarray(5)); // rest of the stream
    child.emit("close", 0, null);
    await expect(promise).resolves.toEqual({ stdout: "删", stderr: "除会话 abc ✓" });
  });

  test("a non-zero exit reports stderr that was split inside a multi-byte character intact", async () => {
    const child = fakeChild(22);
    const run = createRunCommand({ spawn: () => child as never, kill: () => {}, platform: "linux" });
    const promise = run("codex", ["delete", "t-1"], { timeoutMs: 1_000 });
    const bytes = Buffer.from("找不到会话", "utf8");
    child.stderr.emit("data", bytes.subarray(0, 2));
    child.stderr.emit("data", bytes.subarray(2));
    child.emit("close", 1, null);
    await expect(promise).rejects.toThrow(/failed: 找不到会话/);
  });

  test("a non-zero exit rejects with the stderr detail", async () => {
    const child = fakeChild(12);
    const run = createRunCommand({ spawn: () => child as never, kill: () => {}, platform: "linux" });
    const promise = run("codex", ["delete", "t-1"], { timeoutMs: 1_000 });
    child.stderr.emit("data", Buffer.from("boom"));
    child.emit("close", 1, null);
    await expect(promise).rejects.toThrow(/failed: boom/);
  });

  test("a spawn error preserves its code (ENOENT) for adapter classification", async () => {
    const child = fakeChild(13);
    const run = createRunCommand({ spawn: () => child as never, kill: () => {}, platform: "linux" });
    const promise = run("codex", ["delete", "t-1"], { timeoutMs: 1_000 });
    child.emit("error", Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }));
    await expect(promise).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("POSIX timeout kills the detached process group with SIGKILL", async () => {
    const child = fakeChild(4321);
    const spawnCalls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
    const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
    const run = createRunCommand({
      spawn: ((file: string, args: string[], options: Record<string, unknown>) => {
        spawnCalls.push({ file, args, options });
        return child;
      }) as never,
      kill: (pid, signal) => killCalls.push([pid, signal]),
      platform: "linux",
    });
    // The fake child never closes: only the timeout can settle this.
    await expect(run("codex", ["delete", "t-1"], { timeoutMs: 30 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    expect(spawnCalls[0]!.options.detached).toBe(true);
    expect(killCalls).toContainEqual([-4321, "SIGKILL"]);
  });

  test("Windows timeout kills the whole tree via taskkill /PID <pid> /T /F", async () => {
    const child = fakeChild(999);
    const killer = fakeChild(1000);
    const spawnCalls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
    const run = createRunCommand({
      spawn: ((file: string, args: string[], options: Record<string, unknown>) => {
        spawnCalls.push({ file, args, options });
        return file === "taskkill" ? killer : child;
      }) as never,
      kill: () => {},
      platform: "win32",
    });
    await expect(
      run("C:\\npm\\codex.cmd", ["delete", "t-1"], { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    // The .cmd shim is wrapped in cmd.exe; taskkill must target that pid's tree.
    expect(spawnCalls[0]!.options.detached).toBe(false);
    const taskkill = spawnCalls.find((call) => call.file === "taskkill");
    expect(taskkill?.args).toEqual(["/PID", "999", "/T", "/F"]);
  });

  test("exceeding maxBuffer fails the invocation and kills the tree", async () => {
    const child = fakeChild(555);
    const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
    const run = createRunCommand({
      spawn: () => child as never,
      kill: (pid, signal) => killCalls.push([pid, signal]),
      platform: "linux",
    });
    const promise = run("codex", ["delete", "t-1"], { maxBuffer: 10, timeoutMs: 1_000 });
    child.stdout.emit("data", Buffer.from("x".repeat(20)));
    await expect(promise).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    expect(killCalls).toContainEqual([-555, "SIGKILL"]);
  });

  test("a per-call timeout override is honored", async () => {
    const child = fakeChild(777);
    const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
    const run = createRunCommand({
      spawn: () => child as never,
      kill: (pid, signal) => killCalls.push([pid, signal]),
      platform: "linux",
    });
    const started = Date.now();
    await expect(run("codex", ["delete", "t-1"], { timeoutMs: 40 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(killCalls).toContainEqual([-777, "SIGKILL"]);
  });
});

/**
 * P2-2 real-process regression on every platform: a child that writes one
 * multi-byte character in separate writes must arrive intact, exactly like the
 * former execFile whole-buffer decoding.
 */
describe("createRunCommand real UTF-8 output", () => {
  test("a character written byte-by-byte from a real child decodes intact", async () => {
    const script =
      'process.stdout.write(Buffer.from([0xe5]));' +
      'setTimeout(() => { process.stdout.write(Buffer.from([0x88, 0xa0])); process.stdout.write("\\n"); }, 30);';
    const run: RunCommand = createRunCommand();
    await expect(run(process.execPath, ["-e", script])).resolves.toEqual({ stdout: "删\n", stderr: "" });
  });
});

/**
 * P1-A real Windows regression: spawn a node script that hangs forever AND
 * spawns a hanging grandchild, then prove the timeout terminates BOTH (the
 * whole tree), not just the direct child. POSIX tree-kill is covered by the
 * injected unit test above; this real-run is Windows-only.
 */
describe.skipIf(process.platform !== "win32")("Windows real process-tree termination", () => {
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("a hanging CLI and its grandchild are both killed on timeout", async () => {
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo-cleanup-hang-"));
    const pidFile = path.join(fixture, "pids.json");
    const hangScript = path.join(fixture, "hang.cjs");
    let parentPid = -1;
    let childPid = -1;
    try {
      await writeFile(
        hangScript,
        [
          'const { spawn } = require("node:child_process");',
          'const fs = require("node:fs");',
          "const pidFile = process.argv[2];",
          'const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });',
          "fs.writeFileSync(pidFile, JSON.stringify({ parent: process.pid, child: grandchild.pid }));",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        "utf8",
      );
      const run: RunCommand = createRunCommand();
      await expect(
        run(process.execPath, [hangScript, pidFile], { timeoutMs: 2_000 }),
      ).rejects.toMatchObject({ code: "TIMEOUT" });

      const pids = JSON.parse(await readFile(pidFile, "utf8")) as { parent: number; child: number };
      parentPid = pids.parent;
      childPid = pids.child;
      expect(parentPid).toBeGreaterThan(0);
      expect(childPid).toBeGreaterThan(0);

      // taskkill /T /F is asynchronous; poll until the whole tree is gone.
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && (isAlive(parentPid) || isAlive(childPid))) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(isAlive(parentPid)).toBe(false);
      expect(isAlive(childPid)).toBe(false);
    } finally {
      // Never leave orphans behind, even if an assertion failed mid-test.
      for (const pid of [parentPid, childPid]) {
        if (pid > 0 && isAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
        }
      }
      await rm(fixture, { recursive: true, force: true });
    }
  }, 20_000);
});