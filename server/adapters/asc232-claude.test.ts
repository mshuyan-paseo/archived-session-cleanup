import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { claudeAdapter } from "./claude";
import {
  ancillaryOf,
  isTerminalUnknown,
  lifecycleTarget,
  makeAsc232Temp,
  pathExists,
  removeTemp,
  residuesOf,
  writeSynthetic,
} from "./asc232-test-kit";
import type { AdapterDependencies, NativeInspection } from "./types";

const SID = "session-asc232-claude";
const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

function depsFor(configDir: string): AdapterDependencies {
  return { env: { CLAUDE_CONFIG_DIR: configDir } };
}

async function transcriptPath(configDir: string, project: string, sid = SID): Promise<string> {
  const target = path.join(configDir, "projects", project, `${sid}.jsonl`);
  await writeSynthetic(target, '{"type":"summary"}\n');
  return target;
}

async function linkDirectory(target: string, linkPath: string): Promise<void> {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

describe("232-A claude lifecycle inspect/purge", () => {
  it("clean: a valid Claude config whose projects dir exists without this session is clean", async () => {
    const configDir = await temp("claude-clean");
    await transcriptPath(configDir, "project-one", "session-other");
    const result = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(result).toEqual({ verdict: "clean" });
    expect(ancillaryOf(result)).toEqual([]);
  });

  it("present: enumerates all four residue classes read-only; purge removes sibling/byproducts first and the transcript last, then inspect is clean", async () => {
    const configDir = await temp("claude-present");
    const transcript = await transcriptPath(configDir, "project-one");
    const sibling = path.join(configDir, "projects", "project-one", SID);
    await writeSynthetic(path.join(sibling, "subagents", "agent-1.jsonl"), "{}\n");
    const history = path.join(configDir, "file-history", SID);
    await writeSynthetic(path.join(history, "snapshot.json"), "{}\n");
    const tasks = path.join(configDir, "tasks", SID);
    await writeSynthetic(path.join(tasks, "task-1.json"), "{}\n");
    const unrelated = await transcriptPath(configDir, "project-one", "session-other");

    const before = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(before.verdict).toBe("present");
    expect(residuesOf(before)).toEqual([
      { category: "claude.transcript", location: `projects/project-one/${SID}.jsonl` },
      { category: "claude.sibling", location: `projects/project-one/${SID}/` },
      { category: "claude.file_history", location: `file-history/${SID}/` },
      { category: "claude.tasks", location: `tasks/${SID}/` },
    ]);
    // inspect is read-only: nothing moved.
    for (const p of [transcript, sibling, history, tasks]) expect(await pathExists(p)).toBe(true);

    const report = await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(report).toEqual({});
    for (const p of [transcript, sibling, history, tasks]) expect(await pathExists(p)).toBe(false);
    expect(await pathExists(unrelated)).toBe(true);

    const after = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(after).toEqual({ verdict: "clean" });
  });

  it("only secondary data: sibling + byproducts without a transcript stay present, purge refuses with zero deletion, and a later manual clean lets inspect reach clean", async () => {
    const configDir = await temp("claude-noanchor");
    await transcriptPath(configDir, "project-two", "session-other");
    const orphanSibling = path.join(configDir, "projects", "project-two", SID);
    await writeSynthetic(path.join(orphanSibling, "subagents", "a.jsonl"), "{}\n");
    const history = path.join(configDir, "file-history", SID);
    await writeSynthetic(path.join(history, "snap.json"), "{}\n");
    const tasks = path.join(configDir, "tasks", SID);
    await writeSynthetic(path.join(tasks, "task.json"), "{}\n");

    const found = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(found.verdict).toBe("present");
    expect(residuesOf(found).map((r) => r.category)).toEqual([
      "claude.sibling",
      "claude.file_history",
      "claude.tasks",
    ]);

    const report = await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(report.refused?.reason).toMatch(/transcript|锚点/);
    for (const p of [orphanSibling, history, tasks]) expect(await pathExists(p)).toBe(true);
    expect((await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir))).verdict).toBe(
      "present",
    );

    // The user manually resolves the anchor-less residue; read-only inspect now proves clean.
    const { rm } = await import("node:fs/promises");
    for (const p of [orphanSibling, history, tasks]) await rm(p, { recursive: true, force: true });
    expect(await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir))).toEqual({
      verdict: "clean",
    });
  });

  it("wrong directory: missing config root, an existing unrelated directory, a file in place of projects, and a file as config root are all terminal unknown (never clean)", async () => {
    const base = await temp("claude-wrong");
    const missing = path.join(base, "does-not-exist");
    expect(isTerminalUnknown(await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(missing)))).toBe(true);

    const unrelated = path.join(base, "unrelated");
    await writeSynthetic(path.join(unrelated, "notes.txt"), "not claude");
    expect(isTerminalUnknown(await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(unrelated)))).toBe(true);

    const fileProjects = path.join(base, "file-projects");
    await mkdir(fileProjects, { recursive: true });
    await writeFile(path.join(fileProjects, "projects"), "not a directory", "utf8");
    expect(isTerminalUnknown(await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(fileProjects)))).toBe(true);

    const fileRoot = path.join(base, "root-file");
    await writeFile(fileRoot, "not a directory", "utf8");
    expect(isTerminalUnknown(await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(fileRoot)))).toBe(true);

    // purge against a wrong/missing root must refuse and never throw a false success.
    const refused = await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(missing));
    expect(refused.refused?.reason).toBeTruthy();
  });

  it("invalid id: empty, traversal, separators, '..' substring, option-like, spaces and overlong ids are terminal unknown; purge refuses without touching data", async () => {
    const configDir = await temp("claude-badid");
    const keeper = await transcriptPath(configDir, "project-one", "keep");
    await writeFile(path.join(configDir, "session-stray.jsonl"), "{}\n", "utf8");
    const badIds: unknown[] = [
      "",
      "..",
      "../keep",
      "a/b",
      "a\\b",
      "a..b",
      "--force",
      "ses 1 & x",
      "x".repeat(201),
      null,
      undefined,
      123,
      {},
    ];
    for (const bad of badIds) {
      const inspected = await claudeAdapter.inspect(lifecycleTarget("claude", bad), depsFor(configDir));
      expect(isTerminalUnknown(inspected), `inspect ${String(bad)}`).toBe(true);
      expect((inspected as Extract<NativeInspection, { verdict: "unknown" }>).locations?.[0]?.category).toBe(
        "claude.invalid_id",
      );
      const report = await claudeAdapter.purge(lifecycleTarget("claude", bad), depsFor(configDir));
      expect(report.refused?.reason, `purge ${String(bad)}`).toMatch(/非法|拒绝/);
      expect(report.refused).toBeTruthy();
    }
    expect(await pathExists(keeper)).toBe(true);
    expect(await pathExists(path.join(configDir, "session-stray.jsonl"))).toBe(true);
  });

  it("ambiguity and unverifiable project symlinks are terminal unknown; purge refuses and deletes neither copy", async () => {
    const configDir = await temp("claude-ambiguous");
    const first = await transcriptPath(configDir, "project-one");
    const second = await transcriptPath(configDir, "project-two");
    const inspected = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(isTerminalUnknown(inspected)).toBe(true);
    expect((inspected as { reason: string }).reason).toMatch(/多份 transcript/);
    const report = await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(report.refused?.reason).toMatch(/多份 transcript/);
    expect(await pathExists(first)).toBe(true);
    expect(await pathExists(second)).toBe(true);

    const linked = await temp("claude-unverified");
    await mkdir(path.join(linked, "projects"), { recursive: true });
    await linkDirectory(path.join(linked, "missing-target"), path.join(linked, "projects", "dangling"));
    const unverified = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(linked));
    expect(isTerminalUnknown(unverified)).toBe(true);
    expect((unverified as { reason: string }).reason).toMatch(/无法验证/);
    expect((await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(linked))).refused).toBeTruthy();
  });

  it("symlinked sibling / byproduct entries are present but refused (symlink target untouched); symlinked file-history root is terminal unknown", async () => {
    const configDir = await temp("claude-symlink");
    await transcriptPath(configDir, "project-one");
    const outside = await temp("claude-outside");
    const precious = path.join(outside, "precious.txt");
    await writeFile(precious, "precious synthetic payload", "utf8");
    await linkDirectory(outside, path.join(configDir, "file-history", SID));
    // file-history root itself is a real dir here, its session entry is a link.
    await mkdir(path.join(configDir, "file-history"), { recursive: true });
    // Re-create the intended shape: file-history/<sid> is the junction.
    const { rm } = await import("node:fs/promises");
    await rm(path.join(configDir, "file-history", SID), { recursive: true, force: true });
    await symlink(outside, path.join(configDir, "file-history", SID), process.platform === "win32" ? "junction" : "dir");

    const inspected = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(inspected.verdict).toBe("present");
    const historyResidue = residuesOf(inspected).find((r) => r.category === "claude.file_history");
    expect(historyResidue?.location).toMatch(/符号链接/);
    const report = await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(configDir));
    expect(report.refused?.reason).toMatch(/符号链接|常规目录/);
    expect(await pathExists(precious)).toBe(true);
    expect(await pathExists(path.join(configDir, "projects", "project-one", `${SID}.jsonl`))).toBe(true);

    // A symlinked byproduct ROOT escapes the config dir: terminal unknown, zero delete.
    const rootedConfig = await temp("claude-root-link");
    await transcriptPath(rootedConfig, "project-one");
    const outsideRoot = await temp("claude-outside-root");
    const outsideSession = path.join(outsideRoot, SID);
    await writeSynthetic(path.join(outsideSession, "precious.json"), "precious");
    await symlink(outsideRoot, path.join(rootedConfig, "tasks"), process.platform === "win32" ? "junction" : "dir");
    const rootLink = await claudeAdapter.inspect(lifecycleTarget("claude", SID), depsFor(rootedConfig));
    expect(isTerminalUnknown(rootLink)).toBe(true);
    expect((await claudeAdapter.purge(lifecycleTarget("claude", SID), depsFor(rootedConfig))).refused).toBeTruthy();
    expect(await pathExists(path.join(outsideSession, "precious.json"))).toBe(true);
  });

  it("ignores a same-named stray transcript outside projects/ and never deletes it", async () => {
    const configDir = await temp("claude-stray");
    await transcriptPath(configDir, "project-one", "session-other");
    const stray = path.join(configDir, "session-stray.jsonl");
    await writeFile(stray, "{}\n", "utf8");
    expect(await claudeAdapter.inspect(lifecycleTarget("claude", "session-stray"), depsFor(configDir))).toEqual({
      verdict: "clean",
    });
    expect(await claudeAdapter.purge(lifecycleTarget("claude", "session-stray"), depsFor(configDir))).toEqual({});
    expect(await pathExists(stray)).toBe(true);
  });
});
