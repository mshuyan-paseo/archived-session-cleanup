import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dshAdapter } from "./dsh";
import {
  isTerminalUnknown,
  lifecycleTarget,
  makeAsc232Temp,
  pathExists,
  removeTemp,
  residuesOf,
  writeSynthetic,
} from "./asc232-test-kit";
import type { AdapterDependencies, NativeInspection } from "./types";

const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

function depsFor(home: string): AdapterDependencies {
  return { home, env: {} };
}
function dshDir(home: string): string {
  return path.join(home, ".dsh");
}
function sessionsPath(home: string): string {
  return path.join(dshDir(home), "sessions");
}
function projcachePath(home: string): string {
  return path.join(dshDir(home), "storages", "session_projcache", "sessions");
}
function workspacePath(home: string): string {
  return path.join(dshDir(home), "storages", "workspace.json");
}
async function writeTranscript(home: string, slug: string, dirName: string): Promise<string> {
  const dir = path.join(sessionsPath(home), slug, dirName);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  await writeFile(file, Buffer.from("synthetic transcript bytes"), { flag: "w" });
  return dir;
}
async function writeProjcache(home: string, name: string): Promise<string> {
  const file = path.join(projcachePath(home), name);
  await writeSynthetic(file);
  return file;
}
async function linkDirectory(target: string, linkPath: string): Promise<void> {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

describe("232-A dsh lifecycle inspect/purge", () => {
  it("clean: existing DSH root with only other sessions/cache is clean; an existing empty DSH root is clean and nothing is written", async () => {
    const home = await temp("dsh-clean");
    const other = randomUUID();
    const sid = randomUUID();
    await writeTranscript(home, "project-a", other);
    await writeProjcache(home, `${other}.json`);
    const workspace = workspacePath(home);
    await writeSynthetic(workspace, "workspace-sentinel");
    const before = await readFile(workspace, "utf8");

    expect(await dshAdapter.inspect(lifecycleTarget("dsh", sid), depsFor(home))).toEqual({
      verdict: "clean",
    });
    expect(await readFile(workspace, "utf8")).toBe(before);

    const emptyHome = await temp("dsh-empty-root");
    await mkdir(dshDir(emptyHome), { recursive: true });
    expect(await dshAdapter.inspect(lifecycleTarget("dsh", randomUUID()), depsFor(emptyHome))).toEqual({
      verdict: "clean",
    });
  });

  it("present: enumerates every slug for both id spellings plus all projcache forms read-only; purge removes directories first and exact cache files (verifying on disk), leaves workspace.json bytes untouched, then inspect is clean", async () => {
    const home = await temp("dsh-present");
    const uuid = randomUUID();
    const sid = `session-${uuid}`;
    const dirPrefixed = await writeTranscript(home, "slug-a", sid);
    const dirBare = await writeTranscript(home, "slug-b", uuid);
    const otherDir = await writeTranscript(home, "slug-a", randomUUID());
    const caches = [
      await writeProjcache(home, `${sid}.json`),
      await writeProjcache(home, `.${uuid}.tmp`),
      await writeProjcache(home, `${uuid}.json.bak.20260101`),
      await writeProjcache(home, `${sid}.json.bak.stamp2`),
    ];
    const unrelatedCache = await writeProjcache(home, "unrelated.json");
    const workspace = workspacePath(home);
    await writeSynthetic(workspace, '{"global":{"archivedSessionIds":["session-x"]}}');
    const before = await readFile(workspace, "utf8");

    const inspected = await dshAdapter.inspect(lifecycleTarget("dsh", sid), depsFor(home));
    expect(inspected.verdict).toBe("present");
    const residues = residuesOf(inspected);
    expect(residues).toContainEqual({
      category: "dsh.session_dir",
      location: `sessions/slug-a/${sid}/`,
    });
    expect(residues).toContainEqual({
      category: "dsh.session_dir",
      location: `sessions/slug-b/${uuid}/`,
    });
    expect(residues.filter((r) => r.category === "dsh.projcache").map((r) => r.location).sort()).toEqual(
      [
        `storages/session_projcache/sessions/${sid}.json`,
        `storages/session_projcache/sessions/.${uuid}.tmp`,
        `storages/session_projcache/sessions/${uuid}.json.bak.20260101`,
        `storages/session_projcache/sessions/${sid}.json.bak.stamp2`,
      ].sort(),
    );
    // read-only
    for (const p of [dirPrefixed, dirBare, ...caches]) expect(await pathExists(p)).toBe(true);

    expect(await dshAdapter.purge(lifecycleTarget("dsh", sid), depsFor(home))).toEqual({});
    for (const p of [dirPrefixed, dirBare, ...caches]) expect(await pathExists(p)).toBe(false);
    expect(await pathExists(otherDir)).toBe(true);
    expect(await pathExists(unrelatedCache)).toBe(true);
    expect(await readFile(workspace, "utf8")).toBe(before);
    expect(await dshAdapter.inspect(lifecycleTarget("dsh", sid), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("only secondary data: projcache copies alone (no session dirs) are present and removable; workspace.json is never touched", async () => {
    const home = await temp("dsh-cache-only");
    const uuid = randomUUID();
    const backup = await writeProjcache(home, `${uuid}.json.bak.1750000000`);
    const tempFile = await writeProjcache(home, `.${uuid}.tmp`);
    const workspace = workspacePath(home);
    await writeSynthetic(workspace, "workspace-sentinel");
    const before = await readFile(workspace, "utf8");

    const inspected = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(residuesOf(inspected).map((r) => r.category)).toEqual(["dsh.projcache", "dsh.projcache"]);
    expect(residuesOf(inspected).map((r) => r.location).sort()).toEqual(
      [
        `storages/session_projcache/sessions/${uuid}.json.bak.1750000000`,
        `storages/session_projcache/sessions/.${uuid}.tmp`,
      ].sort(),
    );
    expect(await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(home))).toEqual({});
    expect(await pathExists(backup)).toBe(false);
    expect(await pathExists(tempFile)).toBe(false);
    expect(await readFile(workspace, "utf8")).toBe(before);
    expect(await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("wrong directory / missing root: missing ~/.dsh, DSH_HOME pointing nowhere, a file as root, and a file as sessions root are terminal unknown (never clean); purge refuses", async () => {
    const home = await temp("dsh-wrong");
    const uuid = randomUUID();
    expect(isTerminalUnknown(await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(home)))).toBe(true);
    expect(
      isTerminalUnknown(
        await dshAdapter.inspect(lifecycleTarget("dsh", uuid), {
          home,
          env: { DSH_HOME: path.join(home, "not-dsh") },
        }),
      ),
    ).toBe(true);

    const fileRootHome = await temp("dsh-fileroot");
    await writeFile(dshDir(fileRootHome), "not a directory", "utf8");
    expect(
      isTerminalUnknown(await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(fileRootHome))),
    ).toBe(true);

    const fileSessionsHome = await temp("dsh-filesessions");
    await mkdir(dshDir(fileSessionsHome), { recursive: true });
    await writeFile(sessionsPath(fileSessionsHome), "not a directory", "utf8");
    expect(
      isTerminalUnknown(
        await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(fileSessionsHome)),
      ),
    ).toBe(true);

    const refused = await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(home));
    expect(refused.refused?.reason).toMatch(/数据根目录不存在|目录缺失/);
  });

  it("invalid id: empty, traversal, separators, option-like, unknown prefixes/shapes and overlong ids are terminal unknown; purge refuses and deletes nothing", async () => {
    const home = await temp("dsh-badid");
    const uuid = randomUUID();
    const dir = await writeTranscript(home, "slug-a", uuid);
    const cache = await writeProjcache(home, `${uuid}.json`);
    const badIds: unknown[] = [
      "",
      "..",
      "../evil",
      "a/b",
      "..\\evil",
      "--force",
      "session-../x",
      "orchestrator-ZZZ",
      "not-a-uuid",
      "x".repeat(201),
      null,
      undefined,
      123,
    ];
    for (const bad of badIds) {
      const inspected = await dshAdapter.inspect(lifecycleTarget("dsh", bad), depsFor(home));
      expect(isTerminalUnknown(inspected), `inspect ${String(bad)}`).toBe(true);
      expect((inspected as Extract<NativeInspection, { verdict: "unknown" }>).locations?.[0]?.category).toBe(
        "dsh.invalid_id",
      );
      const report = await dshAdapter.purge(lifecycleTarget("dsh", bad), depsFor(home));
      expect(report.refused?.reason, `purge ${String(bad)}`).toMatch(/非法|拒绝/);
    }
    expect(await pathExists(dir)).toBe(true);
    expect(await pathExists(cache)).toBe(true);
  });

  it("read errors / unrecognised structures: SQLite backend, in-root-escaping slug symlink, dangling session symlink, and a non-regular projcache placeholder are terminal unknown with zero deletion", async () => {
    const backendHome = await temp("dsh-sqlite");
    const uuid = randomUUID();
    const dir = await writeTranscript(backendHome, "slug-a", uuid);
    const backend = path.join(sessionsPath(backendHome), ".segments", "sessions.sqlite");
    await writeSynthetic(backend, "sqlite-placeholder");
    const backendSeen = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(backendHome));
    expect(isTerminalUnknown(backendSeen)).toBe(true);
    expect((backendSeen as { reason: string }).reason).toMatch(/SQLite/);
    expect((await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(backendHome))).refused?.reason).toMatch(
      /SQLite/,
    );
    expect(await pathExists(dir)).toBe(true);
    expect(await pathExists(backend)).toBe(true);

    const escapeHome = await temp("dsh-escape");
    const outside = await temp("dsh-outside");
    const outsideDir = await writeTranscript(outside, "outside-slug", uuid);
    await linkDirectory(
      path.join(outside, ".dsh", "sessions", "outside-slug"),
      path.join(sessionsPath(escapeHome), "evil-slug"),
    );
    const escapeSeen = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(escapeHome));
    expect(isTerminalUnknown(escapeSeen)).toBe(true);
    expect((await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(escapeHome))).refused).toBeTruthy();
    expect(await pathExists(outsideDir)).toBe(true);

    const danglingHome = await temp("dsh-dangling");
    await linkDirectory(path.join(danglingHome, "missing-target"), path.join(sessionsPath(danglingHome), "slug-a", uuid));
    const danglingSeen = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(danglingHome));
    expect(isTerminalUnknown(danglingSeen)).toBe(true);
    expect((await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(danglingHome))).refused).toBeTruthy();

    const placeholderHome = await temp("dsh-cache-placeholder");
    await mkdir(path.join(projcachePath(placeholderHome), `${uuid}.json`), { recursive: true });
    const placeholderSeen = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(placeholderHome));
    expect(isTerminalUnknown(placeholderSeen)).toBe(true);
    expect(
      (placeholderSeen as Extract<NativeInspection, { verdict: "unknown" }>).locations?.[0]?.category,
    ).toBe("dsh.projcache_entry");
    expect((await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(placeholderHome))).refused).toBeTruthy();
    expect(await pathExists(path.join(projcachePath(placeholderHome), `${uuid}.json`))).toBe(true);
  });

  it("symlink protections: an in-root verified session symlink deletes its real target directory and the link itself and verifies both gone; slug symlink verified in-root is followed safely", async () => {
    const home = await temp("dsh-symlink");
    const uuid = randomUUID();
    const backing = path.join(sessionsPath(home), "slug-a", `backing-${uuid}`);
    await mkdir(backing, { recursive: true });
    await writeFile(path.join(backing, "session.v4.jsonl.zstd"), "synthetic bytes");
    const link = path.join(sessionsPath(home), "slug-a", uuid);
    await symlink(backing, link, process.platform === "win32" ? "junction" : "dir");
    const cache = await writeProjcache(home, `${uuid}.json`);

    const inspected = await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(home));
    expect(inspected.verdict).toBe("present");
    const symlinkResidue = residuesOf(inspected).find((r) => r.category === "dsh.session_symlink");
    expect(symlinkResidue?.location).toMatch(/与真实目录一并清理/);

    expect(await dshAdapter.purge(lifecycleTarget("dsh", uuid), depsFor(home))).toEqual({});
    expect(await pathExists(backing)).toBe(false);
    expect(await pathExists(link)).toBe(false);
    expect(await pathExists(cache)).toBe(false);
    expect(await dshAdapter.inspect(lifecycleTarget("dsh", uuid), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

  it("orchestrator-<32hex> ids are accepted and cleaned at both transcript and projcache locations", async () => {
    const home = await temp("dsh-orchestrator");
    const id = `orchestrator-${randomBytes(16).toString("hex")}`;
    const dir = await writeTranscript(home, "slug-o", id);
    const cache = await writeProjcache(home, `${id}.json`);
    const target = await writeProjcache(home, `.${id}.tmp`);
    const inspected = await dshAdapter.inspect(lifecycleTarget("dsh", id), depsFor(home));
    expect(inspected.verdict).toBe("present");
    expect(await dshAdapter.purge(lifecycleTarget("dsh", id), depsFor(home))).toEqual({});
    for (const p of [dir, cache, target]) expect(await pathExists(p)).toBe(false);
    expect(await dshAdapter.inspect(lifecycleTarget("dsh", id), depsFor(home))).toEqual({
      verdict: "clean",
    });
  });

});
