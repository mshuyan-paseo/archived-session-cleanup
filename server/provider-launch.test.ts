import { describe, expect, test, vi } from "vitest";

import {
  createProviderLaunchResolver,
  programBasename,
  ProviderLaunchResolutionError,
  type ProviderLaunchResolverDependencies,
} from "./provider-launch";

/**
 * Task K module A: provider executable resolution with the Paseo daemon config
 * as the single authority. Covers replace/append/no-config, the verified
 * agy-bridge wrapper extraction, provider env overlays, and every fail-closed
 * branch. Env VALUES must never leak into detail/error strings.
 */

const SECRET_VALUE = "super-secret-token-value";

function makeDeps(options: {
  config?: unknown;
  configError?: Error;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existingPaths?: string[];
  /** CL-F13: paths that exist but are DIRECTORIES (never executable). */
  directoryPaths?: string[];
  getSpy?: ReturnType<typeof vi.fn>;
}): ProviderLaunchResolverDependencies {
  const existing = new Set(options.existingPaths ?? []);
  const directories = new Set(options.directoryPaths ?? []);
  const get =
    options.getSpy ??
    vi.fn(async () => {
      if (options.configError) throw options.configError;
      return { requestId: "r1", config: options.config ?? {} };
    });
  return {
    paseo: { config: { get } } as unknown as ProviderLaunchResolverDependencies["paseo"],
    env: options.env ?? {},
    platform: options.platform ?? "win32",
    exists: (candidate) => existing.has(candidate) || directories.has(candidate),
    isFile: (candidate) => existing.has(candidate),
  };
}

function providersConfig(entries: Record<string, unknown>): unknown {
  // Verified RPC surface: top-level `providers` record.
  return { providers: entries };
}

describe("programBasename", () => {
  test("strips directories and Windows executable extensions, case-insensitively", () => {
    expect(programBasename("C:\\Users\\x\\agy\\bin\\agy.exe")).toBe("agy");
    expect(programBasename("C:/Users/x/agy/bin/AGY.EXE")).toBe("agy");
    expect(programBasename("/home/x/.local/bin/agy")).toBe("agy");
    expect(programBasename("agy.cmd")).toBe("agy");
    expect(programBasename("codex.bat")).toBe("codex");
    expect(programBasename("agy-bridge.mjs")).toBe("agy-bridge.mjs");
    expect(programBasename("node.exe")).toBe("node");
  });
});

describe("replace mode: argv[0] is the target program", () => {
  test("absolute argv[0] is used directly; session launch args are dropped", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          antigravity: { command: ["C:/Users/x/agy/bin/agy.exe", "acp"] },
        }),
        existingPaths: ["C:/Users/x/agy/bin/agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:/Users/x/agy/bin/agy.exe"]);
    expect(launch.source).toBe("replace");
  });

  test("runtime {mode:'replace',argv} object shape is accepted", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          antigravity: { command: { mode: "replace", argv: ["C:/bin/agy.exe", "acp"] } },
        }),
        existingPaths: ["C:/bin/agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:/bin/agy.exe"]);
    expect(launch.source).toBe("replace");
  });

  test("bare argv[0] resolves through the provider env PATH", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ codex: { command: ["codex", "--flag"] } }),
        env: { PATH: "C:\\tools" },
        existingPaths: ["C:\\tools\\codex.cmd"],
      }),
    );
    const launch = await resolver.resolve(["codex"], "codex");
    expect(launch.argv).toEqual(["C:\\tools\\codex.cmd"]);
  });

  test("a configured absolute program path that does not exist fails closed", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ antigravity: { command: ["C:/missing/agy.exe", "acp"] } }),
        existingPaths: [],
      }),
    );
    await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(ProviderLaunchResolutionError);
    await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(/does not exist/);
  });

  // CL-F13: existence alone is not enough — a same-named directory must never
  // be returned as the executable.
  test("a configured absolute program path that is a directory fails closed", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ antigravity: { command: ["C:/tools/agy", "acp"] } }),
        directoryPaths: ["C:/tools/agy"],
      }),
    );
    await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(
      /is not a regular file.*fail-closed/,
    );
  });

  test("the PATH search skips a same-named directory and finds the real executable", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ codex: { command: ["codex", "--flag"] } }),
        env: { PATH: "C:\\tools" },
        directoryPaths: ["C:\\tools\\codex.cmd"],
        existingPaths: ["C:\\tools\\codex.exe"],
      }),
    );
    const launch = await resolver.resolve(["codex"], "codex");
    expect(launch.argv).toEqual(["C:\\tools\\codex.exe"]);
  });
});

describe("replace mode: wrapper (bridge) launch", () => {
  // The verified agy-bridge.mjs form on Windows hosts: node + bridge + account
  // dir + REAL agy path + acp flags. The bridge is ACP-only with a fixed helper
  // whitelist, so the real program element is extracted (never the prefix).
  const bridgeArgv = [
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\x\\.paseo\\plugin-data\\antigravity-accounts\\runtime\\agy-bridge.mjs",
    "C:\\Users\\x\\.paseo\\plugin-data\\antigravity-accounts",
    "C:/Users/x/AppData/Local/agy/bin/agy.exe",
    "acp",
    "--disable-telemetry",
  ];

  test("extracts the absolute real program element and drops the wrapper", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ antigravity: { command: bridgeArgv } }),
        existingPaths: ["C:/Users/x/AppData/Local/agy/bin/agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:/Users/x/AppData/Local/agy/bin/agy.exe"]);
    expect(launch.source).toBe("replace");
    expect(launch.detail).toContain("argv[3]");
  });

  test("cage form: bare program element resolves through the provider env PATH", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          antigravity: {
            command: {
              mode: "replace",
              argv: ["node", "/home/x/.paseo/plugin-data/antigravity-accounts/runtime/agy-bridge.mjs", "antigravity-accounts", "agy", "acp", "--disable-telemetry"],
            },
          },
        }),
        env: { PATH: "/home/x/.local/bin:/usr/bin" },
        platform: "linux",
        existingPaths: ["/home/x/.local/bin/agy"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["/home/x/.local/bin/agy"]);
  });

  test("a replace argv that never mentions the target program fails closed", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ antigravity: { command: ["node", "something-else.mjs"] } }),
      }),
    );
    await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(
      /does not contain program "agy"/,
    );
  });

  // CL-F13: an account directory whose basename happens to equal the program
  // name must never shadow the real executable element later in the argv.
  test("wrapper extraction prefers the executable-shaped token over a same-named account directory", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          antigravity: {
            command: [
              "C:\\Program Files\\nodejs\\node.exe",
              "C:\\runtime\\agy-bridge.mjs",
              "C:\\accounts\\agy", // account dir named like the program
              "C:/Users/x/AppData/Local/agy/bin/agy.exe",
              "acp",
            ],
          },
        }),
        directoryPaths: ["C:\\accounts\\agy"],
        existingPaths: ["C:/Users/x/AppData/Local/agy/bin/agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:/Users/x/AppData/Local/agy/bin/agy.exe"]);
    expect(launch.detail).toContain("argv[3]");
  });

  test("wrapper extraction prefers a path-shaped token over a bare same-named token", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          antigravity: {
            command: {
              mode: "replace",
              argv: ["node", "/runtime/agy-bridge.mjs", "agy", "/opt/agy/bin/agy", "acp"],
            },
          },
        }),
        env: { PATH: "/usr/bin" },
        platform: "linux",
        existingPaths: ["/opt/agy/bin/agy"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["/opt/agy/bin/agy"]);
    expect(launch.detail).toContain("argv[3]");
  });

  // Multi-id resolution uses the real dsh / dsh-managed alias pair: the id
  // whose argv mentions the program wins over an unrelated sibling override.
  test("prefers the provider id whose argv mentions the program", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          dsh: { command: ["node", "unrelated.mjs"] },
          "dsh-managed": { command: ["C:/bin/dsh.exe", "acp"] },
        }),
        existingPaths: ["C:/bin/dsh.exe"],
      }),
    );
    const launch = await resolver.resolve(["dsh", "dsh-managed"], "dsh");
    expect(launch.argv).toEqual(["C:/bin/dsh.exe"]);
    expect(launch.detail).toContain("dsh-managed");
  });
});

describe("append mode and no-config default", () => {
  test("append resolves the default program with the provider env; launch args are not prepended", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          codex: { command: { mode: "append", args: ["--profile", "acp"] }, env: { PATH: "C:\\custom" } },
        }),
        env: { PATH: "C:\\base" },
        existingPaths: ["C:\\custom\\codex.exe"],
      }),
    );
    const launch = await resolver.resolve(["codex"], "codex");
    expect(launch.argv).toEqual(["C:\\custom\\codex.exe"]);
    expect(launch.source).toBe("append");
    expect(launch.env.PATH).toBe("C:\\custom");
  });

  test("no config keeps the legacy PATH search (PATH + %APPDATA%\\npm)", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({}),
        env: { PATH: "C:\\base", APPDATA: "C:\\Users\\x\\AppData\\Roaming" },
        existingPaths: ["C:\\Users\\x\\AppData\\Roaming\\npm\\opencode.cmd"],
      }),
    );
    const launch = await resolver.resolve(["opencode"], "opencode");
    expect(launch.argv).toEqual(["C:\\Users\\x\\AppData\\Roaming\\npm\\opencode.cmd"]);
    expect(launch.source).toBe("default");
  });

  test("explicit {mode:'default'} behaves like no config", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ opencode: { command: { mode: "default" } } }),
        env: { PATH: "C:\\base" },
        existingPaths: ["C:\\base\\opencode.exe"],
      }),
    );
    const launch = await resolver.resolve(["opencode"], "opencode");
    expect(launch.argv).toEqual(["C:\\base\\opencode.exe"]);
    expect(launch.source).toBe("default");
  });

  test("no config but an env overlay still searches the overlaid PATH", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ antigravity: { env: { PATH: "C:\\agy-bin" } } }),
        env: { PATH: "C:\\base" },
        existingPaths: ["C:\\agy-bin\\agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:\\agy-bin\\agy.exe"]);
    expect(launch.source).toBe("default");
  });

  test("unresolvable bare name keeps the legacy bare-name return (spawn surfaces ENOENT)", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({ config: providersConfig({}), env: { PATH: "C:\\empty" } }),
    );
    const launch = await resolver.resolve(["agy"], "agy");
    expect(launch.argv).toEqual(["agy"]);
  });
});

describe("provider env overlay", () => {
  test("merges overlays of all listed ids in order and strips parent-session vars", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          dsh: { env: { PATH: "C:\\first", CUSTOM_A: "a" } },
          "dsh-managed": { env: { PATH: "C:\\second", CUSTOM_B: "b" } },
        }),
        env: { PATH: "C:\\base", CLAUDECODE: "1", KEEP: "yes" },
        existingPaths: ["C:\\second\\dsh.exe"],
      }),
    );
    const launch = await resolver.resolve(["dsh", "dsh-managed"], "dsh");
    expect(launch.env.PATH).toBe("C:\\second");
    expect(launch.env.CUSTOM_A).toBe("a");
    expect(launch.env.CUSTOM_B).toBe("b");
    expect(launch.env.KEEP).toBe("yes");
    expect(launch.env.CLAUDECODE).toBeUndefined();
    expect(launch.argv).toEqual(["C:\\second\\dsh.exe"]);
  });

  test("env values never appear in detail or error messages", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({
          antigravity: { command: ["C:/bin/agy.exe"], env: { API_KEY: SECRET_VALUE } },
        }),
        existingPaths: ["C:/bin/agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.env.API_KEY).toBe(SECRET_VALUE);
    expect(launch.detail).not.toContain(SECRET_VALUE);

    const failing = createProviderLaunchResolver(
      makeDeps({
        config: providersConfig({ antigravity: { command: ["C:/missing/agy.exe"], env: { API_KEY: SECRET_VALUE } } }),
      }),
    );
    try {
      await failing.resolve(["antigravity"], "agy");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect((error as Error).message).not.toContain(SECRET_VALUE);
    }
  });
});

describe("fail-closed branches", () => {
  test("config.get rejection fails closed with a clear reason (no guessed path)", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({ configError: new Error("RPC timeout") }),
    );
    await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(
      /Paseo config unavailable.*fail-closed.*RPC timeout/s,
    );
  });

  test("a failed config read can be retried by a later resolve (cache reset)", async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ requestId: "r", config: providersConfig({}) });
    const resolver = createProviderLaunchResolver(makeDeps({ getSpy: get, env: { PATH: "" } }));
    await expect(resolver.resolve(["agy"], "agy")).rejects.toThrow(ProviderLaunchResolutionError);
    const launch = await resolver.resolve(["agy"], "agy");
    expect(launch.source).toBe("default");
    expect(get).toHaveBeenCalledTimes(2);
  });

  test("malformed command overrides fail closed", async () => {
    for (const command of ["agy", 42, { mode: "replace" }, { mode: "replace", argv: [] }, { mode: "bogus" }, []]) {
      const resolver = createProviderLaunchResolver(
        makeDeps({ config: providersConfig({ antigravity: { command } }) }),
      );
      await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(ProviderLaunchResolutionError);
    }
  });

  test("malformed env overrides fail closed", async () => {
    for (const env of ["x", 42, [], { KEY: 42 }]) {
      const resolver = createProviderLaunchResolver(
        makeDeps({ config: providersConfig({ antigravity: { env } }) }),
      );
      await expect(resolver.resolve(["antigravity"], "agy")).rejects.toThrow(ProviderLaunchResolutionError);
    }
  });

  test("config is read once per resolver instance across resolves", async () => {
    const get = vi.fn(async () => ({ requestId: "r", config: providersConfig({}) }));
    const resolver = createProviderLaunchResolver(makeDeps({ getSpy: get, env: { PATH: "" } }));
    await resolver.resolve(["antigravity"], "agy");
    await resolver.resolve(["codex"], "codex");
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("agents.providers fallback shape is accepted when providers is absent", async () => {
    const resolver = createProviderLaunchResolver(
      makeDeps({
        config: { agents: { providers: { antigravity: { command: ["C:/bin/agy.exe"] } } } },
        existingPaths: ["C:/bin/agy.exe"],
      }),
    );
    const launch = await resolver.resolve(["antigravity"], "agy");
    expect(launch.argv).toEqual(["C:/bin/agy.exe"]);
  });
});
