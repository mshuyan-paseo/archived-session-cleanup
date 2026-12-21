import { describe, expect, test, vi } from "vitest";

import { createOpenCodeVersionProbe } from "./adapters/opencode";
import { resolveCommand } from "./command-resolution";
import { createProviderLaunchResolver } from "./provider-launch";

describe("G1-ASC-03: Windows case-insensitive environment variable handling", () => {
  test("resolveCommand finds executables using Windows mixed-case Path", () => {
    const resolved = resolveCommand(
      "codex",
      { Path: "C:\\tools" },
      "win32",
      (candidate) => candidate === "C:\\tools\\codex.cmd",
    );
    expect(resolved).toBe("C:\\tools\\codex.cmd");
  });

  test("resolveCommand finds npm shims using Windows mixed-case AppData", () => {
    const resolved = resolveCommand(
      "codex",
      { AppData: "C:\\Users\\u\\AppData\\Roaming" },
      "win32",
      (candidate) => candidate === "C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd",
    );
    expect(resolved).toBe("C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd");
  });

  test("createProviderLaunchResolver merges overlay PATH case-insensitively and strips mixed-case parent session vars on win32", async () => {
    const resolver = createProviderLaunchResolver({
      paseo: {
        config: {
          get: async () => ({
            requestId: "r1",
            config: {
              providers: {
                antigravity: {
                  env: { PATH: "C:\\override" },
                },
              },
            },
          }),
        },
      } as never,
      env: { Path: "C:\\base", claudecode: "1" },
      platform: "win32",
      isFile: (candidate) => candidate === "C:\\override\\agy.exe",
    });

    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:\\override\\agy.exe"]);
    const pathKeys = Object.keys(launch.env).filter((key) => key.toLowerCase() === "path");
    expect(pathKeys).toHaveLength(1);
    expect(launch.env[pathKeys[0]!]).toBe("C:\\override");
    const claudeKeys = Object.keys(launch.env).filter((key) => key.toLowerCase() === "claudecode");
    expect(claudeKeys).toHaveLength(0);
  });

  test("opencode version probe differentiates Windows mixed-case Path values", async () => {
    const runCommand = vi.fn(async () => ({ stdout: "1.19.6", stderr: "" }));
    const probe = createOpenCodeVersionProbe();

    await probe.supportsStandalone(
      { env: { Path: "C:\\a" }, runCommand },
      "C:\\project",
    );
    await probe.supportsStandalone(
      { env: { Path: "C:\\b" }, runCommand },
      "C:\\project",
    );

    expect(runCommand).toHaveBeenCalledTimes(2);
  });
});
