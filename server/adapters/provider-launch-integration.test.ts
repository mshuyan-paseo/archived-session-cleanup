import { describe, expect, test, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import type { ProviderLaunch } from "../provider-launch";
import { antigravityAdapter } from "./antigravity";
import { codexAdapter } from "./codex";
import { devinAdapter } from "./devin";
import { opencodeAdapter } from "./opencode";
import type { AdapterDependencies, NativeTarget } from "./types";

/**
 * Task K: all four CLI adapters resolve their executable through the injected
 * Paseo-config launch resolver (one authority), and a resolver failure is
 * fail-closed — the CLI is never spawned with a guessed path.
 */

const UUID = "71063716-25f1-4f21-b7d6-a23e58722f65";

function record(provider: string, overrides: Partial<ArchivedAgentRecord> = {}): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider,
    cwd: "C:\\project",
    archivedAt: "2026-12-09T00:00:00.000Z",
    persistence: { provider, sessionId: "native-1" },
    ...overrides,
  };
}

function makeLaunch(argv: string[], env: NodeJS.ProcessEnv = { PATH: "C:\\custom" }): ProviderLaunch {
  return { argv, env, source: "replace", detail: "test launch" };
}

function makeDeps(launch: ProviderLaunch | Error) {
  const resolve = vi.fn(async (_providerIds: readonly string[], _program: string) => {
    if (launch instanceof Error) throw launch;
    return launch;
  });
  const runCommand = vi.fn(
    async (
      _command: string,
      _args: string[],
      _options?: { env?: NodeJS.ProcessEnv; cwd?: string },
    ) => ({ stdout: "", stderr: "" }),
  );
  const dependencies: AdapterDependencies = {
    runCommand,
    launchResolver: { resolve },
    // cwd fallback must not touch the real disk layout of the test machine.
    env: { PATH: "C:\\base" },
  };
  return { dependencies, resolve, runCommand };
}

describe("antigravity adapter", () => {
  const target: NativeTarget = {
    record: record("antigravity-forms"),
    nativeSessionId: UUID,
  };

  test("resolves agy through both provider ids and prepends the launch prefix", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(makeLaunch(["C:\\agy\\bin\\agy.exe"]));
    const result = await antigravityAdapter.deleteNative(target, dependencies);
    expect(result).toBe("deleted");
    expect(resolve).toHaveBeenCalledWith(["antigravity", "antigravity-forms"], "agy");
    expect(runCommand).toHaveBeenCalledTimes(1);
    const [command, args, options] = runCommand.mock.calls[0]!;
    expect(command).toBe("C:\\agy\\bin\\agy.exe");
    expect(args).toEqual(["conversations", "clean", "--yes", UUID]);
    expect(options?.env).toEqual({ PATH: "C:\\custom" });
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("Paseo config unavailable (fail-closed)"));
    await expect(antigravityAdapter.deleteNative(target, dependencies)).rejects.toThrow(/fail-closed/);
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("devin adapter", () => {
  const target: NativeTarget = { record: record("devin"), nativeSessionId: "polarized-heron" };

  test("resolves devin through the config launch and keeps the rm subcommand", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(
      makeLaunch(["C:/Users/x/devin/cli/bin/devin.exe"]),
    );
    const result = await devinAdapter.deleteNative(target, dependencies);
    expect(result).toBe("deleted");
    expect(resolve).toHaveBeenCalledWith(["devin"], "devin");
    const [command, args] = runCommand.mock.calls[0]!;
    expect(command).toBe("C:/Users/x/devin/cli/bin/devin.exe");
    expect(args).toEqual(["rm", "polarized-heron", "--force"]);
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("config read failed"));
    await expect(devinAdapter.deleteNative(target, dependencies)).rejects.toThrow("config read failed");
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("codex adapter", () => {
  const target: NativeTarget = {
    record: record("codex", { persistence: { provider: "codex", sessionId: "thread-1" } }),
    nativeSessionId: "thread-1",
  };

  test("resolves codex through the config launch", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(makeLaunch(["C:\\tools\\codex.cmd"]));
    const result = await codexAdapter.deleteNative(target, dependencies);
    expect(result).toBe("deleted");
    expect(resolve).toHaveBeenCalledWith(["codex"], "codex");
    const [command, args] = runCommand.mock.calls[0]!;
    expect(command).toBe("C:\\tools\\codex.cmd");
    expect(args).toEqual(["delete", "thread-1", "--force"]);
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("config read failed"));
    await expect(codexAdapter.deleteNative(target, dependencies)).rejects.toThrow("config read failed");
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("opencode adapter", () => {
  const target: NativeTarget = {
    record: record("opencode", { persistence: { provider: "opencode", sessionId: "session-1" } }),
    nativeSessionId: "session-1",
  };

  test("the version probe and the delete both go through the resolver", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(makeLaunch(["/usr/local/bin/opencode"]));
    runCommand.mockResolvedValueOnce({ stdout: "opencode 2.1.0", stderr: "" });
    const result = await opencodeAdapter.deleteNative(target, dependencies);
    expect(result).toBe("deleted");
    expect(resolve).toHaveBeenCalledWith(["opencode"], "opencode");
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(runCommand.mock.calls[0]![1]).toEqual(["--version"]);
    expect(runCommand.mock.calls[1]![0]).toBe("/usr/local/bin/opencode");
    expect(runCommand.mock.calls[1]![1]).toEqual(["session", "delete", "session-1", "--standalone"]);
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("config read failed"));
    await expect(opencodeAdapter.deleteNative(target, dependencies)).rejects.toThrow("config read failed");
    expect(runCommand).not.toHaveBeenCalled();
  });
});