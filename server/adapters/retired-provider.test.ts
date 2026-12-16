import { describe, expect, test, vi } from "vitest";

/**
 * Explicit boundary for RETIRED / unknown providers (task 1B): the registry
 * must answer `deleteProviderSession` with "unsupported" — never throw, never
 * spawn a provider CLI and never touch the disk — so the caller keeps the
 * Paseo record. "windsurf" stands in for any retired provider id (one retired
 * provider adapter was removed in the 2026-12-16 hardening round; this test
 * deliberately uses a different retired name so the business-source
 * zero-residue grep stays clean). Every disk channel of `node:fs/promises` is
 * replaced by a throwing stub: ANY filesystem call on this path fails the test
 * outright.
 */
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const forbidden = (name: string) =>
    vi.fn(() => {
      throw new Error(`unexpected disk I/O for a retired provider: ${name}`);
    });
  return {
    ...actual,
    stat: forbidden("stat"),
    lstat: forbidden("lstat"),
    access: forbidden("access"),
    readdir: forbidden("readdir"),
    readFile: forbidden("readFile"),
    writeFile: forbidden("writeFile"),
    appendFile: forbidden("appendFile"),
    mkdir: forbidden("mkdir"),
    rm: forbidden("rm"),
    unlink: forbidden("unlink"),
    rename: forbidden("rename"),
    opendir: forbidden("opendir"),
  };
});

import * as fsp from "node:fs/promises";

import { deleteProviderSession, getAdapter } from "./registry";

describe("retired/unknown provider boundary", () => {
  test("deleteProviderSession returns unsupported without throwing, spawning or disk I/O", async () => {
    const runCommand = vi.fn(async () => {
      throw new Error("a retired provider must never spawn a CLI");
    });
    const result = await deleteProviderSession(
      {
        id: "agent-retired",
        provider: "windsurf",
        cwd: "C:\\project",
        archivedAt: "2026-12-16T00:00:00.000Z",
        persistence: { provider: "windsurf", sessionId: "retired-session-1" },
      },
      { runCommand, home: "C:\\nonexistent-boundary-home" },
    );

    expect(result).toBe("unsupported");
    expect(getAdapter("windsurf")).toBeNull();
    expect(runCommand).not.toHaveBeenCalled();
    const diskChannels = [
      fsp.stat,
      fsp.lstat,
      fsp.access,
      fsp.readdir,
      fsp.readFile,
      fsp.writeFile,
      fsp.appendFile,
      fsp.mkdir,
      fsp.rm,
      fsp.unlink,
      fsp.rename,
      fsp.opendir,
    ];
    for (const channel of diskChannels) {
      expect(channel).not.toHaveBeenCalled();
    }
  });
});
