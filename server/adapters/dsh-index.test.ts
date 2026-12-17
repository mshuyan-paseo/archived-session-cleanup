/**
 * Fix-ASC-Speedup §4: DSH per-batch read-only directory index.
 *
 * Deleting many DSH sessions must list the sessions slug level, each slug
 * directory and the projcache directory ONCE per batch when a shared
 * createDshSessionsIndex() is injected — not once per item. Without an index the
 * original dynamic per-item traversal is preserved. readdir is wrapped with a
 * counting spy delegating to the real implementation; all fixtures live in a
 * mkdtemp sandbox home (never the real ~/.dsh).
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createDshSessionsIndex, dshAdapter } from "./dsh";
import type { NativeTarget } from "./types";

const fsMocks = vi.hoisted(() => ({ readdir: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsMocks.readdir.mockImplementation(actual.readdir);
  return { ...actual, readdir: fsMocks.readdir };
});

let home: string;
let sessionsRoot: string;
let projcacheDir: string;
const SLUG = "opaque-project-slug";

function uuid(n: number): string {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}`;
}

function targetFor(id: string): NativeTarget {
  return {
    record: {
      id: `agent-${id}`,
      provider: "dsh",
      cwd: home,
      archivedAt: "2026-12-01T00:00:00.000Z",
      persistence: { provider: "dsh", sessionId: id },
    },
    nativeSessionId: id,
  };
}

async function seedSessions(ids: readonly string[]): Promise<void> {
  const slugDir = path.join(sessionsRoot, SLUG);
  await mkdir(slugDir, { recursive: true });
  await mkdir(projcacheDir, { recursive: true });
  for (const id of ids) {
    const sessionDir = path.join(slugDir, id);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.v1.jsonl"), "{\"compression\":\"none\"}\n");
    await writeFile(path.join(projcacheDir, `${id}.json`), "{}");
  }
}

function readdirCount(dir: string): number {
  return fsMocks.readdir.mock.calls.filter((call) => call[0] === dir).length;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-index-"));
  sessionsRoot = path.join(home, ".dsh", "sessions");
  projcacheDir = path.join(home, ".dsh", "storages", "session_projcache", "sessions");
  fsMocks.readdir.mockClear();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("createDshSessionsIndex shared across a batch", () => {
  test("multiple DSH deletes list the sessions root / slug / projcache ONCE each", async () => {
    const ids = Array.from({ length: 5 }, (_, index) => uuid(index + 1));
    await seedSessions(ids);
    fsMocks.readdir.mockClear();
    const index = createDshSessionsIndex();
    const slugDir = path.join(sessionsRoot, SLUG);

    for (const id of ids) {
      const result = await dshAdapter.deleteNative(targetFor(id), { home, env: {}, dshSessions: index });
      expect(result).toBe("deleted");
    }

    expect(readdirCount(sessionsRoot)).toBe(1);
    expect(readdirCount(slugDir)).toBe(1);
    expect(readdirCount(projcacheDir)).toBe(1);
    // Every session directory and projcache file is really gone.
    for (const id of ids) {
      await expect(stat(path.join(slugDir, id))).rejects.toThrow();
      await expect(stat(path.join(projcacheDir, `${id}.json`))).rejects.toThrow();
    }
  });

  test("the index caches each directory listing across repeated direct calls", async () => {
    const ids = [uuid(1)];
    await seedSessions(ids);
    fsMocks.readdir.mockClear();
    const index = createDshSessionsIndex();
    const slugDir = path.join(sessionsRoot, SLUG);

    await index.listSlugs(sessionsRoot);
    await index.listSlugs(sessionsRoot);
    await index.listSessionEntries(slugDir);
    await index.listSessionEntries(slugDir);
    await index.listProjcache(projcacheDir);
    await index.listProjcache(projcacheDir);

    expect(readdirCount(sessionsRoot)).toBe(1);
    expect(readdirCount(slugDir)).toBe(1);
    expect(readdirCount(projcacheDir)).toBe(1);
  });
});

describe("without an injected index (legacy dynamic traversal preserved)", () => {
  test("each delete re-lists the sessions root and projcache (N times for N items)", async () => {
    const ids = Array.from({ length: 4 }, (_, index) => uuid(index + 1));
    await seedSessions(ids);
    fsMocks.readdir.mockClear();

    for (const id of ids) {
      const result = await dshAdapter.deleteNative(targetFor(id), { home, env: {} });
      expect(result).toBe("deleted");
    }

    expect(readdirCount(sessionsRoot)).toBe(ids.length);
    expect(readdirCount(projcacheDir)).toBe(ids.length);
  });
});
