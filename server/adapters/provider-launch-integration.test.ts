import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import type { ProviderLaunch } from "../provider-launch";
import { antigravityAdapter } from "./antigravity";
import { codexAdapter } from "./codex";
import { opencodeAdapter } from "./opencode";
import type { AdapterDependencies } from "./types";

/**
 * Task K, migrated to the frozen 229-5 lifecycle `purge` by the 232 final
 * ruling: all three CLI adapters resolve their executable through the injected
 * Paseo-config launch resolver (one authority), and a resolver failure is
 * fail-closed — the CLI is never spawned with a guessed path.
 *
 * RED LINE: every fixture lives under a fresh mkdtemp sandbox home; the real
 * user data root is never read or written.
 */

const UUID = "71063716-25f1-4f21-b7d6-a23e58722f65";

let sandboxHome: string;
beforeAll(async () => {
  sandboxHome = await mkdtemp(path.join(tmpdir(), "paseo-launch-int-"));
  // Antigravity purge only invokes the official CLI when inspect proves a real
  // session present (summary row + conversation file) in the sandbox root.
  const agyRoot = path.join(sandboxHome, ".gemini", "antigravity-cli");
  await mkdir(path.join(agyRoot, "conversations"), { recursive: true });
  const specifier: string = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
  };
  const db = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
  db.exec(`INSERT INTO conversation_summaries (conversation_id, step_count) VALUES ('${UUID}', 3)`);
  db.close();
  await writeFile(path.join(agyRoot, "conversations", `${UUID}.db`), "");
  // Codex purge preflights the state directory + state_5.sqlite under CODEX_HOME/home.
  const codexRoot = path.join(sandboxHome, ".codex");
  await mkdir(codexRoot, { recursive: true });
  await writeFile(path.join(codexRoot, "state_5.sqlite"), "");
});
afterAll(async () => {
  await rm(sandboxHome, { recursive: true, force: true });
});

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
    env: { PATH: "C:\\base" },
    home: sandboxHome,
  };
  return { dependencies, resolve, runCommand };
}

describe("antigravity adapter purge", () => {
  const target = { provider: "antigravity", nativeSessionId: UUID, cwd: "C:\\project" };

  test("resolves agy through the provider id and prepends the launch prefix", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(makeLaunch(["C:\\agy\\bin\\agy.exe"]));
    await expect(antigravityAdapter.purge(target, dependencies)).resolves.toEqual({});
    expect(resolve).toHaveBeenCalledWith(["antigravity"], "agy");
    expect(runCommand).toHaveBeenCalledTimes(1);
    const [command, args, options] = runCommand.mock.calls[0]!;
    expect(command).toBe("C:\\agy\\bin\\agy.exe");
    expect(args).toEqual(["conversations", "clean", "--yes", UUID]);
    expect(options?.env).toEqual({ PATH: "C:\\custom" });
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("Paseo config unavailable (fail-closed)"));
    await expect(antigravityAdapter.purge(target, dependencies)).rejects.toThrow(/fail-closed/);
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("codex adapter purge", () => {
  const target = { provider: "codex", nativeSessionId: UUID, cwd: "C:\\project" };

  test("resolves codex through the config launch", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(makeLaunch(["C:\\tools\\codex.cmd"]));
    await expect(codexAdapter.purge(target, dependencies)).resolves.toEqual({});
    expect(resolve).toHaveBeenCalledWith(["codex"], "codex");
    const [command, args] = runCommand.mock.calls[0]!;
    expect(command).toBe("C:\\tools\\codex.cmd");
    expect(args).toEqual(["delete", UUID, "--force"]);
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("config read failed"));
    await expect(codexAdapter.purge(target, dependencies)).rejects.toThrow("config read failed");
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("opencode adapter purge", () => {
  const target = { provider: "opencode", nativeSessionId: "session-1", cwd: "C:\\project" };

  test("the version probe and the delete both go through the resolver", async () => {
    const { dependencies, resolve, runCommand } = makeDeps(makeLaunch(["/usr/local/bin/opencode"]));
    runCommand.mockResolvedValueOnce({ stdout: "opencode 2.1.0", stderr: "" });
    await expect(opencodeAdapter.purge(target, dependencies)).resolves.toEqual({});
    expect(resolve).toHaveBeenCalledWith(["opencode"], "opencode");
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(runCommand.mock.calls[0]![1]).toEqual(["--version"]);
    expect(runCommand.mock.calls[1]![0]).toBe("/usr/local/bin/opencode");
    expect(runCommand.mock.calls[1]![1]).toEqual(["session", "delete", "session-1", "--standalone"]);
  });

  test("a resolver failure is fail-closed: no CLI spawn", async () => {
    const { dependencies, runCommand } = makeDeps(new Error("config read failed"));
    await expect(opencodeAdapter.purge(target, dependencies)).rejects.toThrow("config read failed");
    expect(runCommand).not.toHaveBeenCalled();
  });
});
