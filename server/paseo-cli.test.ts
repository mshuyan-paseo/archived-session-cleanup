import { describe, expect, test } from "vitest";

import {
  deletePaseoAgent,
  reloadPaseoAgent,
  resolvePaseoCli,
  type RunCommand,
} from "./paseo-cli";

describe("resolvePaseoCli", () => {
  test("prefers the configured CLI path", () => {
    expect(
      resolvePaseoCli({
        env: { PASEO_CLI_PATH: "C:\\custom\\paseo.cmd" },
        execPath: "C:\\Paseo\\Paseo.exe",
        platform: "win32",
        exists: () => false,
      }),
    ).toBe("C:\\custom\\paseo.cmd");
  });

  test("finds the bundled desktop CLI", () => {
    expect(
      resolvePaseoCli({
        env: {},
        execPath: "C:\\software\\Paseo\\Paseo.exe",
        platform: "win32",
        exists: (candidate) => candidate === "C:\\software\\Paseo\\resources\\bin\\paseo.cmd",
      }),
    ).toBe("C:\\software\\Paseo\\resources\\bin\\paseo.cmd");
  });
});

describe("deletePaseoAgent", () => {
  test("deletes a Paseo agent through the official CLI", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand: RunCommand = async (command, args) => {
      calls.push({ command, args });
      return { stdout: "", stderr: "" };
    };

    await deletePaseoAgent("agent-1", { runCommand, command: "paseo" });

    expect(calls).toEqual([{ command: "paseo", args: ["agent", "delete", "agent-1"] }]);
  });

  test("refuses unsafe agent IDs without running the CLI", async () => {
    const calls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      calls.push(args);
      return { stdout: "", stderr: "" };
    };

    await expect(deletePaseoAgent("--all", { runCommand, command: "paseo" })).rejects.toThrow(
      /Refusing unsafe Paseo agent ID/,
    );
    await expect(reloadPaseoAgent("a b", { runCommand, command: "paseo" })).rejects.toThrow(
      /Refusing unsafe Paseo agent ID/,
    );
    expect(calls).toEqual([]);
  });
});
