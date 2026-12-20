/**
 * Dispatch 100-A G1-03: ANTIGRAVITY_HOME parity with the other adapters.
 *
 * resolveAntigravityRoot mirrors resolveDshRoot's strict priority (injected
 * env authoritative → injected home sandbox never escapes to the real env →
 * real process.env → homedir default). Unlike DSH, upstream Antigravity uses
 * the override value AS-IS as the data root (builtin usage source:
 * `env.ANTIGRAVITY_HOME ?? path.join(env.HOME ?? homedir(), ".gemini",
 * "antigravity-cli")`) — no tilde expansion.
 *
 * Integration: scan / brain delete / jetbox delete / batch pre-probe must all
 * honor the override root; the default-root fixtures stay byte-identical.
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { antigravityAdapter, resolveAntigravityRoot } from "./antigravity";
import { createNativeSessionOwnership } from "./registry";
import type { AdapterDependencies, EphemeralScanContext } from "./types";

const cliMocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./util")>();
  return { ...actual, runProviderCommand: cliMocks.run };
});

function uuid(n: number): string {
  return `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, "0")}`;
}

interface FixtureDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}
async function openFixtureDb(dbPath: string): Promise<FixtureDb> {
  const specifier = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (p: string) => FixtureDb };
  return new DatabaseSync(dbPath);
}
/** Build a full antigravity data root (zero-step + brain + jetbox) at `base`. */
async function makeDataRoot(base: string, ids: { zero: string; brain: string; jetbox: string }): Promise<void> {
  await mkdir(base, { recursive: true });
  const db = await openFixtureDb(path.join(base, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
  db.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)").run(ids.zero, 0);
  db.close();
  await mkdir(path.join(base, "conversations"), { recursive: true });
  await writeFile(path.join(base, "conversations", `${ids.zero}.db`), "");
  const brainDir = path.join(base, "brain", ids.brain);
  await mkdir(brainDir, { recursive: true });
  await writeFile(path.join(brainDir, "note.txt"), "note");
  const jetboxFile = path.join(base, `jetbox_summaries_proto.pb.${ids.jetbox}.tmp`);
  await writeFile(jetboxFile, "proto");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(path.join(brainDir, "note.txt"), old, old);
  await utimes(brainDir, old, old);
  await utimes(jetboxFile, old, old);
}

describe("resolveAntigravityRoot (ANTIGRAVITY_HOME parity, sandbox red line)", () => {
  const custom = path.join(tmpdir(), "antigravity-custom-root-sentinel");
  const sandbox = path.join(tmpdir(), "antigravity-sandbox-sentinel");
  const defaultRel = path.join(".gemini", "antigravity-cli");

  it("returns the trimmed ANTIGRAVITY_HOME from an injected env (exact key on POSIX)", () => {
    expect(resolveAntigravityRoot({ env: { ANTIGRAVITY_HOME: custom }, platform: "linux" })).toBe(custom);
    expect(
      resolveAntigravityRoot({ env: { ANTIGRAVITY_HOME: `  ${custom}  ` }, platform: "linux" }),
    ).toBe(custom);
  });

  it("matches env keys case-insensitively on win32 and takes the first non-empty value", () => {
    expect(resolveAntigravityRoot({ env: { antigravity_home: custom }, platform: "win32" })).toBe(custom);
    expect(resolveAntigravityRoot({ env: { Antigravity_Home: custom }, platform: "win32" })).toBe(custom);
    expect(
      resolveAntigravityRoot({ env: { antigravity_home: "   ", ANTIGRAVITY_HOME: custom }, platform: "win32" }),
    ).toBe(custom);
  });

  it("does not match lowercase keys on POSIX", () => {
    expect(resolveAntigravityRoot({ env: { antigravity_home: custom }, platform: "linux" })).toBe(
      path.join(homedir(), defaultRel),
    );
  });

  it("falls back to <home>/.gemini/antigravity-cli when env has no usable override", () => {
    expect(resolveAntigravityRoot({ home: sandbox, env: {}, platform: "linux" })).toBe(
      path.join(sandbox, defaultRel),
    );
    expect(
      resolveAntigravityRoot({ home: sandbox, env: { ANTIGRAVITY_HOME: "   " }, platform: "win32" }),
    ).toBe(path.join(sandbox, defaultRel));
  });

  it("lets a non-empty env ANTIGRAVITY_HOME win over an explicit home", () => {
    expect(
      resolveAntigravityRoot({ home: sandbox, env: { ANTIGRAVITY_HOME: custom }, platform: "linux" }),
    ).toBe(custom);
  });

  it("RED LINE: an explicit home sandbox is never polluted by the host ANTIGRAVITY_HOME", () => {
    vi.stubEnv("ANTIGRAVITY_HOME", custom);
    try {
      expect(resolveAntigravityRoot({ home: sandbox })).toBe(path.join(sandbox, defaultRel));
      expect(resolveAntigravityRoot({ home: sandbox, env: {} })).toBe(path.join(sandbox, defaultRel));
      // An explicitly injected empty env is authoritative too: no host fallback.
      expect(resolveAntigravityRoot({ env: {} })).toBe(path.join(homedir(), defaultRel));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads process.env only when neither env nor home is provided", () => {
    vi.stubEnv("ANTIGRAVITY_HOME", custom);
    try {
      expect(resolveAntigravityRoot()).toBe(custom);
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("ANTIGRAVITY_HOME", "   ");
    try {
      expect(resolveAntigravityRoot()).toBe(path.join(homedir(), defaultRel));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the override value as-is (upstream agy does not tilde-expand)", () => {
    expect(resolveAntigravityRoot({ env: { ANTIGRAVITY_HOME: "~/agy" }, platform: "linux" })).toBe("~/agy");
  });
});

describe("ANTIGRAVITY_HOME override root drives scan / brain / jetbox / batch probe", () => {
  let overrideRoot: string;
  let sandboxHome: string;
  const ids = { zero: uuid(1), brain: uuid(2), jetbox: uuid(3) };
  let deps: AdapterDependencies;
  let scanContext: EphemeralScanContext;

  beforeEach(async () => {
    overrideRoot = await mkdtemp(path.join(tmpdir(), "agy-override-root-"));
    sandboxHome = await mkdtemp(path.join(tmpdir(), "agy-sandbox-home-"));
    await makeDataRoot(overrideRoot, ids);
    cliMocks.run.mockReset();
    deps = { home: sandboxHome, env: { ANTIGRAVITY_HOME: overrideRoot } };
    scanContext = {
      activeNativeSessionIds: createNativeSessionOwnership([]),
      home: sandboxHome,
      env: { ANTIGRAVITY_HOME: overrideRoot },
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(overrideRoot, { recursive: true, force: true });
    await rm(sandboxHome, { recursive: true, force: true });
  });

  it("scanEphemeralOrphans finds all three classes in the override root", async () => {
    const result = await antigravityAdapter.scanEphemeralOrphans!(scanContext);
    expect(result.warnings).toEqual([]);
    const found = new Map(result.items.map((item) => [item.nativeSessionId, item.reason]));
    expect(found.get(ids.zero)).toBe("zero_step_conversation");
    expect(found.get(ids.brain)).toBe("brain_orphan");
    expect(found.get(ids.jetbox)).toBe("jetbox_tmp_orphan");
  });

  it("deleteNative routes a brain_orphan to the override root (not the sandbox home)", async () => {
    const outcome = await antigravityAdapter.deleteNative(
      {
        record: {
          id: `ephemeral-${ids.brain}`,
          provider: "antigravity",
          cwd: sandboxHome,
          archivedAt: null,
          persistence: { provider: "antigravity", sessionId: ids.brain },
          metadata: { cleanupOrphanReason: "brain_orphan" },
        },
        nativeSessionId: ids.brain,
      },
      deps,
    );
    expect(outcome).toBe("deleted");
    await expect(stat(path.join(overrideRoot, "brain", ids.brain))).rejects.toThrow();
  });

  it("deleteNative routes a jetbox_tmp_orphan to the override root", async () => {
    const outcome = await antigravityAdapter.deleteNative(
      {
        record: {
          id: `ephemeral-${ids.jetbox}`,
          provider: "antigravity",
          cwd: sandboxHome,
          archivedAt: null,
          persistence: { provider: "antigravity", sessionId: ids.jetbox },
          metadata: { cleanupOrphanReason: "jetbox_tmp_orphan" },
        },
        nativeSessionId: ids.jetbox,
      },
      deps,
    );
    expect(outcome).toBe("deleted");
    await expect(
      stat(path.join(overrideRoot, `jetbox_summaries_proto.pb.${ids.jetbox}.tmp`)),
    ).rejects.toThrow();
  });

  it("deleteNativeBatch pre/post probes read the override root (deleted, never false missing)", async () => {
    cliMocks.run.mockImplementation(async (_deps: unknown, _ids: unknown, _program: unknown, args: string[]) => {
      // Simulate the CLI clean effect on the OVERRIDE store.
      const db = await openFixtureDb(path.join(overrideRoot, "conversation_summaries.db"));
      const del = db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?");
      for (const id of args.slice(3)) del.run(id);
      db.close();
      for (const id of args.slice(3)) {
        await rm(path.join(overrideRoot, "conversations", `${id}.db`), { force: true });
      }
      return { stdout: "Cleaned", stderr: "" };
    });
    const outcomes = await antigravityAdapter.deleteNativeBatch!(
      [
        {
          record: {
            id: `ephemeral-${ids.zero}`,
            provider: "antigravity",
            cwd: sandboxHome,
            archivedAt: null,
            persistence: { provider: "antigravity", sessionId: ids.zero },
          },
          nativeSessionId: ids.zero,
        },
      ],
      deps,
    );
    expect(outcomes.get(ids.zero)).toBe("deleted");
    expect(cliMocks.run).toHaveBeenCalledTimes(1);
  });

  it("default-root behavior is unchanged when env has no override (sandbox home fixture)", async () => {
    const defaultIds = { zero: uuid(4), brain: uuid(5), jetbox: uuid(6) };
    await makeDataRoot(path.join(sandboxHome, ".gemini", "antigravity-cli"), defaultIds);
    const result = await antigravityAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: createNativeSessionOwnership([]),
      home: sandboxHome,
      env: {},
    });
    const found = new Map(result.items.map((item) => [item.nativeSessionId, item.reason]));
    expect(found.get(defaultIds.zero)).toBe("zero_step_conversation");
    expect(found.get(defaultIds.brain)).toBe("brain_orphan");
    expect(found.get(defaultIds.jetbox)).toBe("jetbox_tmp_orphan");
  });
});
