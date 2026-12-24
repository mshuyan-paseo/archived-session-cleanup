import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { RunCommand } from "../run-command";
import {
  createOpenCodeVersionProbe,
  opencodeAdapter,
  resolveOpenCodeDataRoot,
  resolveOpenCodeDbCandidates,
} from "./opencode";

/**
 * OpenCode data-root / DB-candidate sandbox red lines (CL-F7) plus the
 * process-local `opencode --version` probe cache used by the frozen 229-5
 * lifecycle `purge` (migrated from the retired tri-state facade suite).
 *
 * RED LINE: every fixture lives in a fresh mkdtemp home; the real user data
 * root is never read or written.
 */

const SID = "ses_fix2test";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-adapter-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function dataRoot(): string {
  return path.join(home, ".local", "share", "opencode");
}

function storageRoot(): string {
  return path.join(dataRoot(), "storage");
}

describe("resolveOpenCodeDataRoot (CL-F7)", () => {
  test("defaults to <home>/.local/share/opencode inside the sandbox", () => {
    expect(resolveOpenCodeDataRoot({ home })).toBe(dataRoot());
    expect(resolveOpenCodeDataRoot({ home, env: {} })).toBe(dataRoot());
  });

  test("a non-empty XDG_DATA_HOME in the injected env wins", () => {
    const xdg = path.join(home, "xdg-data");
    expect(resolveOpenCodeDataRoot({ home, env: { XDG_DATA_HOME: xdg } })).toBe(
      path.join(xdg, "opencode"),
    );
    expect(resolveOpenCodeDataRoot({ env: { XDG_DATA_HOME: `  ${xdg}  ` } })).toBe(
      path.join(xdg, "opencode"),
    );
  });

  test("RED LINE: an explicit sandbox home + empty env never escapes to the host XDG", () => {
    vi.stubEnv("XDG_DATA_HOME", path.join(home, "host-xdg-sentinel"));
    expect(resolveOpenCodeDataRoot({ home, env: {} })).toBe(dataRoot());
  });
});

describe("resolveOpenCodeDbCandidates (CL-F7)", () => {
  test("collects the standard DB and every channel variant, ignoring unrelated files", async () => {
    await mkdir(dataRoot(), { recursive: true });
    await writeFile(path.join(dataRoot(), "opencode.db"), "");
    await writeFile(path.join(dataRoot(), "opencode-beta.db"), "");
    await writeFile(path.join(dataRoot(), "opencode-nightly.db"), "");
    await writeFile(path.join(dataRoot(), "unrelated.db"), "");
    const candidates = await resolveOpenCodeDbCandidates({ home, env: {} });
    expect(candidates.sort()).toEqual(
      [
        path.join(dataRoot(), "opencode-beta.db"),
        path.join(dataRoot(), "opencode-nightly.db"),
        path.join(dataRoot(), "opencode.db"),
      ].sort(),
    );
  });

  test("a non-empty OPENCODE_DB override joins the candidates; :memory: does not", async () => {
    const override = path.join(home, "custom", "my.db");
    const withOverride = await resolveOpenCodeDbCandidates({
      home,
      env: { OPENCODE_DB: override },
    });
    expect(withOverride).toContain(override);
    const memory = await resolveOpenCodeDbCandidates({ home, env: { OPENCODE_DB: ":memory:" } });
    expect(memory).not.toContain(":memory:");
    expect(memory).toEqual([path.join(dataRoot(), "opencode.db")]);
  });
});

describe("opencode --version probe cache through lifecycle purge (migrated v0.6.0 regression)", () => {
  const target = { provider: "opencode", nativeSessionId: "ses_123", cwd: "/workspace/project" };

  function versionCountingRunCommand(version: string | null) {
    let versionCalls = 0;
    const runCommand: RunCommand = async (_command, args) => {
      if (args[0] === "--version") {
        versionCalls += 1;
        if (version === null) throw new Error("spawn opencode ENOENT");
        return { stdout: version, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    return { runCommand, versionCalls: () => versionCalls };
  }

  test("one successful probe serves a whole batch: two purges, one --version", async () => {
    const { runCommand, versionCalls } = versionCountingRunCommand("opencode v2.0.32");
    const probe = createOpenCodeVersionProbe();
    const dependencies = { home, env: {}, runCommand, openCodeVersion: probe };
    await expect(opencodeAdapter.purge(target, dependencies)).resolves.toEqual({});
    await expect(opencodeAdapter.purge({ ...target, nativeSessionId: "ses_456" }, dependencies)).resolves.toEqual({});
    expect(versionCalls()).toBe(1);
  });

  test("a failed probe is never cached: the next purge retries --version", async () => {
    const { runCommand, versionCalls } = versionCountingRunCommand(null);
    const probe = createOpenCodeVersionProbe();
    const dependencies = { home, env: {}, runCommand, openCodeVersion: probe };
    await expect(opencodeAdapter.purge(target, dependencies)).resolves.toEqual({});
    await expect(opencodeAdapter.purge({ ...target, nativeSessionId: "ses_456" }, dependencies)).resolves.toEqual({});
    expect(versionCalls()).toBe(2);
  });

  test("a cached answer expires after the TTL so a CLI upgrade is picked up", async () => {
    let clock = 1_000_000;
    const { runCommand, versionCalls } = versionCountingRunCommand("1.19.3");
    const probe = createOpenCodeVersionProbe({ ttlMs: 1_000, now: () => clock });
    const dependencies = { home, env: {}, runCommand, openCodeVersion: probe };
    await opencodeAdapter.purge(target, dependencies);
    clock += 500;
    await opencodeAdapter.purge(target, dependencies);
    expect(versionCalls()).toBe(1);
    clock += 1_000;
    await opencodeAdapter.purge(target, dependencies);
    expect(versionCalls()).toBe(2);
  });
});
