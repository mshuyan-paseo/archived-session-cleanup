/**
 * Dispatch 137-A S8 (audit-136-z1): brain root symlink/junction escape guard.
 *
 * Root cause: the realpath containment check was relative to realBrainDir
 * (realpath of <root>/brain). When <root>/brain ITSELF is a symlink/junction
 * pointing outside the data root, realBrainDir resolves to the external target,
 * so external UUID directories pass containment — the scan reports them as
 * brain orphans and the confirmed manual repair rm -rf's an external directory
 * (the UI only shows the UUID, so the escape is invisible).
 *
 * Fix contract: before scan/delete, lstat(<root>/brain) refuses any
 * symlink/junction, and realBrainDir must stay strictly inside realpath(baseDir).
 * These tests build REAL filesystem links in a mkdtemp sandbox (Windows
 * junctions need no admin; POSIX dir symlinks) with a stale orphan directory
 * outside the data root, and prove the old code escapes (red) while the fix
 * refuses fail-closed with the external data intact (green). A control proves
 * a regular brain root still scans and deletes normally.
 */
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { antigravityAdapter } from "./antigravity";
import type { NativeSessionOwnership, NativeTarget } from "./types";

let home: string;
let root: string;
let external: string;

const ownership: NativeSessionOwnership = {
  has: () => false,
  forFamily: () => new Set<string>(),
};

function uuid(n: number): string {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}`;
}

interface FixtureDb {
  exec(sql: string): void;
  close(): void;
}
async function openFixtureDb(dbPath: string): Promise<FixtureDb> {
  const specifier = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (p: string) => FixtureDb };
  return new DatabaseSync(dbPath);
}

async function makeStore(): Promise<void> {
  await mkdir(root, { recursive: true });
  const db = await openFixtureDb(path.join(root, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER)");
  db.close();
}

const STALE_DATE = () => new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);

/** A stale orphan-shaped UUID directory at an arbitrary parent (external or real brain). */
async function makeOrphanDir(parent: string, id: string): Promise<string> {
  const dir = path.join(parent, id);
  await mkdir(path.join(dir, ".user_uploaded"), { recursive: true });
  await writeFile(path.join(dir, ".user_uploaded", "upload.bin"), "user-data");
  await writeFile(path.join(dir, "scratch-note.txt"), "note");
  const old = STALE_DATE();
  await utimes(path.join(dir, ".user_uploaded", "upload.bin"), old, old);
  await utimes(path.join(dir, "scratch-note.txt"), old, old);
  await utimes(path.join(dir, ".user_uploaded"), old, old);
  await utimes(dir, old, old);
  return dir;
}

/** <root>/brain becomes a real junction (Windows) / dir symlink (POSIX) to target. */
async function linkBrain(target: string): Promise<void> {
  await mkdir(root, { recursive: true });
  await symlink(target, path.join(root, "brain"), process.platform === "win32" ? "junction" : "dir");
}

function scanContext() {
  return {
    home,
    env: { ANTIGRAVITY_HOME: root },
    platform: process.platform,
    activeNativeSessionIds: ownership,
  };
}

function orphanTarget(id: string): NativeTarget {
  return {
    record: {
      id: `ephemeral-${id}`,
      provider: "antigravity",
      cwd: home,
      archivedAt: null,
      persistence: { provider: "antigravity", sessionId: id },
      metadata: { cleanupOrphanReason: "brain_orphan" },
    },
    nativeSessionId: id,
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-agy-brain-escape-"));
  root = path.join(home, "antigravity-cli");
  external = path.join(home, "external-data");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("Dispatch 137-A S8: brain root symlink/junction must never escape the data root", () => {
  test("S8-U1: scan refuses a junction/symlink brain root pointing outside — no external orphan reported", async () => {
    const id = uuid(1);
    await makeStore();
    await makeOrphanDir(external, id);
    await linkBrain(external);

    const result = await antigravityAdapter.scanEphemeralOrphans!(scanContext());

    expect(result.items.filter((item) => item.reason === "brain_orphan")).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.includes("escape guard"))).toBe(true);
    // The external directory is untouched by the scan.
    await expect(stat(path.join(external, id))).resolves.toBeDefined();
  });

  test("S8-U2: confirmed manual repair refuses a junction/symlink brain root — external data intact", async () => {
    const id = uuid(1);
    await makeStore();
    const orphanDir = await makeOrphanDir(external, id);
    await linkBrain(external);

    await expect(
      antigravityAdapter.deleteNative(orphanTarget(id), { home, env: { ANTIGRAVITY_HOME: root } }),
    ).rejects.toThrow(/escape guard/);

    // The external user data survives (the old code rm -rf'd it here).
    await expect(stat(orphanDir)).resolves.toBeDefined();
    await expect(stat(path.join(orphanDir, ".user_uploaded", "upload.bin"))).resolves.toBeDefined();
  });

  test("S8-U3: even a junction pointing INSIDE the data root is refused fail-closed", async () => {
    const id = uuid(2);
    await makeStore();
    const realBrain = path.join(root, "real-brain");
    await makeOrphanDir(realBrain, id);
    await linkBrain(realBrain);

    const result = await antigravityAdapter.scanEphemeralOrphans!(scanContext());
    expect(result.items.filter((item) => item.reason === "brain_orphan")).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.includes("escape guard"))).toBe(true);
    await expect(
      antigravityAdapter.deleteNative(orphanTarget(id), { home, env: { ANTIGRAVITY_HOME: root } }),
    ).rejects.toThrow(/escape guard/);
    await expect(stat(path.join(realBrain, id))).resolves.toBeDefined();
  });

  test("S8 control: a regular brain root still scans and deletes its stale orphan", async () => {
    const id = uuid(3);
    await makeStore();
    const brainDir = path.join(root, "brain");
    const orphanDir = await makeOrphanDir(brainDir, id);

    const result = await antigravityAdapter.scanEphemeralOrphans!(scanContext());
    expect(result.items.some((item) => item.reason === "brain_orphan" && item.nativeSessionId === id)).toBe(true);

    const outcome = await antigravityAdapter.deleteNative(orphanTarget(id), { home, env: { ANTIGRAVITY_HOME: root } });
    expect(outcome).toBe("deleted");
    await expect(stat(orphanDir)).rejects.toThrow();
  });
});