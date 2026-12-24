import { rmSync } from "node:fs";
import { access, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "../cleanup";
import type { PaseoGateway } from "../paseo/gateway";
import { cleanupArchivedSessions } from "../service";
import { claudeAdapter, createClaudeProjectsIndex } from "./claude";

/**
 * P1-B regression: Claude deletion must locate the transcript by its globally
 * unique session id (enumerating opaque project directories, never computing the
 * encoded-cwd name), distinguish missing/deleted/ambiguous, and verify the real
 * on-disk effect before reporting success.
 *
 * Only `rm` is mocked so the "deletion did not take effect" path can be exercised
 * deterministically; readdir/stat and all fixture writes use the real filesystem.
 * `readdir`/`stat` are wrapped to COUNT calls (P2-3: scanning cost), never to
 * alter their behaviour.
 */
const rmMock = vi.hoisted(() => vi.fn());
const harness = vi.hoisted(() => ({ readdirs: [] as string[], stats: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const counted =
    <Args extends unknown[]>(name: "readdirs" | "stats", call: (...args: Args) => unknown) =>
    async (...args: Args) => {
      harness[name].push(String(args[0]));
      return call(...args);
    };
  return {
    ...actual,
    rm: rmMock,
    readdir: counted("readdirs", actual.readdir as (...args: unknown[]) => unknown) as typeof actual.readdir,
    stat: counted("stats", actual.stat as (...args: unknown[]) => unknown) as typeof actual.stat,
  };
});

let configDir: string;

function record(sessionId: string, cwd = "/tmp/paseo-plugin-project"): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider: "claude",
    cwd,
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: { provider: "claude", sessionId },
  };
}

async function deleteNative(sessionId: string, cwd?: string) {
  return claudeAdapter.deleteNative(
    { record: record(sessionId, cwd), nativeSessionId: sessionId },
    { env: { CLAUDE_CONFIG_DIR: configDir } },
  );
}

/** Create projects/<projectDir>/<sessionId>.jsonl (+ optional sibling dir). */
async function makeTranscript(
  projectDir: string,
  sessionId: string,
  withSibling = false,
): Promise<{ transcript: string; sibling: string }> {
  const dir = path.join(configDir, "projects", projectDir);
  await mkdir(dir, { recursive: true });
  const transcript = path.join(dir, `${sessionId}.jsonl`);
  await writeFile(transcript, '{"type":"summary"}\n', "utf8");
  const sibling = path.join(dir, sessionId);
  if (withSibling) {
    await mkdir(path.join(sibling, "subagents"), { recursive: true });
    await writeFile(path.join(sibling, "subagents", "agent-1.jsonl"), "{}\n", "utf8");
  }
  return { transcript, sibling };
}

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), "paseo-claude-adapter-"));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  rmMock.mockImplementation(actual.rm);
  rmMock.mockClear();
  harness.readdirs.length = 0;
  harness.stats.length = 0;
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe("claude deleteNative (P1-B)", () => {
  test("deletes a short-cwd transcript and its sibling directory, verifying both are gone", async () => {
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const { transcript, sibling } = await makeTranscript(encoded, "session-1", true);

    expect(await deleteNative("session-1", cwd)).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
  });

  test("finds the transcript by session id even when the cwd is >200 chars and the project dir name is opaque", async () => {
    // A long cwd whose Claude-encoded directory name this plugin cannot reproduce.
    const longCwd = `C:\\${"a".repeat(260)}`;
    // On-disk project dir is an opaque truncated+hashed name, NOT the simple encoding.
    const opaqueDir = `${"b".repeat(200)}-deadbeef`;
    const { transcript, sibling } = await makeTranscript(opaqueDir, "session-long", true);

    expect(await deleteNative("session-long", longCwd)).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
  });

  test("returns missing when no transcript exists for the session id", async () => {
    await mkdir(path.join(configDir, "projects", "some-project"), { recursive: true });
    expect(await deleteNative("session-absent")).toBe("missing");
  });

  test("returns missing when the projects root does not exist at all", async () => {
    expect(await deleteNative("session-absent")).toBe("missing");
  });

  test("returns missing when only the sibling directory exists (no transcript)", async () => {
    const dir = path.join(configDir, "projects", "some-project");
    await mkdir(path.join(dir, "session-only-dir", "subagents"), { recursive: true });
    expect(await deleteNative("session-only-dir")).toBe("missing");
    // The orphan sibling directory is left untouched (no transcript to anchor a delete).
    await expect(access(path.join(dir, "session-only-dir"))).resolves.toBeUndefined();
  });

  test("refuses to delete and throws when the session id matches multiple transcripts", async () => {
    const first = await makeTranscript("project-one", "session-dup");
    const second = await makeTranscript("project-two", "session-dup");

    await expect(deleteNative("session-dup")).rejects.toThrow(
      /Refusing to delete Claude session session-dup: multiple transcripts \(at least 2\) found/,
    );
    // Neither copy may be removed when the target is ambiguous.
    await expect(access(first.transcript)).resolves.toBeUndefined();
    await expect(access(second.transcript)).resolves.toBeUndefined();
  });

  test("throws (never reports deleted) when the transcript still exists after rm", async () => {
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const { transcript } = await makeTranscript(encoded, "session-stuck");
    // Simulate an rm that silently fails to remove the file.
    rmMock.mockImplementation(async () => {});

    await expect(deleteNative("session-stuck", cwd)).rejects.toThrow(
      /deletion did not take effect on disk/,
    );
    await expect(access(transcript)).resolves.toBeUndefined();
  });

  test("refuses an unsafe session id before touching the filesystem", async () => {
    const encoded = "/tmp/paseo-plugin-project".replace(/[^a-zA-Z0-9]/g, "-");
    const { transcript } = await makeTranscript(encoded, "keep");
    await expect(deleteNative("../keep")).rejects.toThrow(/Refusing unsafe Claude session ID/);
    await expect(access(transcript)).resolves.toBeUndefined();
    expect(rmMock).not.toHaveBeenCalled();
  });

  test("ASC-Z2-04 (218-A): sibling rm failure keeps the unique transcript anchor so the retry finds it and cleans sibling + byproducts + transcript", async () => {
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const sessionId = "session-retry-order";
    const { transcript, sibling } = await makeTranscript(encoded, sessionId, true);
    const byproductDirs: string[] = [];
    for (const rootName of ["file-history", "tasks"]) {
      const victim = path.join(configDir, rootName, sessionId);
      await mkdir(victim, { recursive: true });
      await writeFile(path.join(victim, "payload.bin"), "synthetic\n", "utf8");
      byproductDirs.push(victim);
    }
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let siblingFailedOnce = false;
    rmMock.mockImplementation(async (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (!siblingFailedOnce && path.resolve(String(target)) === path.resolve(sibling)) {
        siblingFailedOnce = true;
        throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir sibling"), { code: "EBUSY" });
      }
      return actual.rm(target, options);
    });

    // First attempt fails on the sibling step: the unique transcript MUST still be present.
    await expect(deleteNative(sessionId, cwd)).rejects.toThrow(/EBUSY/);
    expect(siblingFailedOnce).toBe(true);
    await expect(access(transcript)).resolves.toBeUndefined();
    await expect(access(path.join(sibling, "subagents", "agent-1.jsonl"))).resolves.toBeUndefined();

    // Retry (rm healthy again) still locates the transcript anchor and removes EVERYTHING.
    rmMock.mockImplementation(actual.rm);
    expect(await deleteNative(sessionId, cwd)).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
    for (const victim of byproductDirs) {
      await expect(access(victim)).rejects.toThrow();
    }
  });

  test("never deletes a same-named transcript outside the projects root", async () => {
    // A stray file directly under configDir (not under projects/) must be ignored.
    await writeFile(path.join(configDir, "session-stray.jsonl"), "{}\n", "utf8");
    expect(await deleteNative("session-stray")).toBe("missing");
    await expect(access(path.join(configDir, "session-stray.jsonl"))).resolves.toBeUndefined();
  });
});

/**
 * P2-3 (R2): locating a transcript by session id must not scale with
 * (batch size x project directories). Ambiguity is decided by the SECOND copy,
 * and a cleanup batch walks the projects tree once, sharing the resulting
 * session-id → location index across all of its items. Every located candidate
 * is still verified with a real stat before anything is deleted.
 */
describe("claude transcript lookup cost (P2-3)", () => {
  const PROJECT_DIRS = 40;
  const SESSIONS = 20;

  async function makeProjectDir(name: string): Promise<string> {
    const dir = path.join(configDir, "projects", name);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  function archivedRecord(agentId: string, sessionId: string): ArchivedAgentRecord {
    return {
      id: agentId,
      provider: "claude",
      cwd: "/tmp/paseo-plugin-project",
      archivedAt: "2026-10-22T00:00:00.000Z",
      persistence: { provider: "claude", sessionId },
    };
  }

  test("stops scanning as soon as a second transcript makes the target ambiguous", async () => {
    // Filler directories sort first and hold no match; three more each hold a copy.
    for (let i = 0; i < 20; i++) await makeProjectDir(`filler-${String(i).padStart(2, "0")}`);
    for (const name of ["zzz-one", "zzz-two", "zzz-three"]) await makeTranscript(name, "session-dup");

    await expect(deleteNative("session-dup")).rejects.toThrow(/multiple transcripts \(at least 2\)/);
    // Whichever copy is found last, its directory is never stat'ed: fewer stats
    // than project directories, instead of one stat per directory.
    expect(harness.stats.length).toBeLessThan(23);
    for (const name of ["zzz-one", "zzz-two", "zzz-three"]) {
      await expect(access(path.join(configDir, "projects", name, "session-dup.jsonl"))).resolves.toBeUndefined();
    }
  });

  test("a cleanup batch walks the projects tree once instead of once per session", async () => {
    for (let d = 0; d < PROJECT_DIRS; d++) await makeProjectDir(`project-${String(d).padStart(2, "0")}`);
    const records: ArchivedAgentRecord[] = [];
    for (let s = 0; s < SESSIONS; s++) {
      await makeTranscript(`project-${String(s).padStart(2, "0")}`, `session-${s}`);
      records.push(archivedRecord(`agent-${s}`, `session-${s}`));
    }
    const projectsRoot = path.join(configDir, "projects");
    harness.readdirs.length = 0;
    harness.stats.length = 0;

    // Real service → real registry → real adapter → real filesystem. The service
    // has no env injection point, so point the adapter at the FIXTURE directory
    // (never the real home) through the documented CLAUDE_CONFIG_DIR override.
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    let results: Awaited<ReturnType<typeof cleanupArchivedSessions>>;
    try {
      const gateway = {
        listAgents: async () => records,
        listLocalAgents: async () => records,
        deleteAgent: async () => {},
      } as unknown as PaseoGateway;
      results = await cleanupArchivedSessions(
        records.map((entry) => entry.id),
        { paseo: {} as PaseoApi, gateway },
      );
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }

    expect(results.results.map((result) => result.status)).toEqual(Array(SESSIONS).fill("deleted"));
    expect(results.truncated).toBe(false);
    expect(results.remainingIds).toEqual([]);
    // Every filesystem probe stayed inside the fixture.
    for (const probed of [...harness.readdirs, ...harness.stats]) {
      expect(probed.startsWith(configDir)).toBe(true);
    }
    expect(harness.readdirs.filter((dir) => dir === projectsRoot)).toHaveLength(1);
    // The root plus every project directory, each listed exactly once.
    expect(harness.readdirs).toHaveLength(PROJECT_DIRS + 1);
    // Per session: one stat on the located transcript + two deletion checks.
    // (One stat per project directory per session would be 20 x 40.)
    expect(harness.stats.length).toBeLessThanOrEqual(SESSIONS * 3);
  });

  test("an index entry is re-verified with stat before use: a transcript removed after indexing is missing, never deleted", async () => {
    const { transcript } = await makeTranscript("project-one", "session-gone");
    const projectsRoot = path.join(configDir, "projects");
    const index = createClaudeProjectsIndex();
    const deleteWithIndex = (sessionId: string) =>
      claudeAdapter.deleteNative(
        { record: archivedRecord(`agent-${sessionId}`, sessionId), nativeSessionId: sessionId },
        { env: { CLAUDE_CONFIG_DIR: configDir }, claudeProjects: index },
      );

    // Prime the index while the transcript still exists, then remove it externally.
    expect(await index.transcriptsFor(projectsRoot, "session-gone")).toEqual([transcript]);
    rmSync(transcript, { force: true });

    expect(await deleteWithIndex("session-gone")).toBe("missing");
    expect(rmMock).not.toHaveBeenCalled();
  });
});

/** Directory symlinks need no elevation on Windows when created as junctions. */
async function linkDirectory(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/**
 * CL-F2: Claude Code 2.1.348 keys `file-history/<sid>/` and `tasks/<sid>/`
 * by the session UUID. They are cleaned after the transcript + sibling
 * deletion is disk-verified; global/shared directories are never touched.
 */
describe("claude session-keyed byproducts (CL-F2)", () => {
  test("deletes file-history/<sid>/ and tasks/<sid>/ and verifies both are gone", async () => {
    const { transcript, sibling } = await makeTranscript("project-one", "session-by", true);
    const fileHistory = path.join(configDir, "file-history", "session-by");
    const tasks = path.join(configDir, "tasks", "session-by");
    await mkdir(path.join(fileHistory, "snapshots"), { recursive: true });
    await writeFile(path.join(fileHistory, "snapshots", "a.json"), "{}", "utf8");
    await mkdir(tasks, { recursive: true });
    await writeFile(path.join(tasks, "task-1.json"), "{}", "utf8");

    expect(await deleteNative("session-by")).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
    await expect(access(fileHistory)).rejects.toThrow();
    await expect(access(tasks)).rejects.toThrow();
  });

  test("absent byproducts do not block the deletion", async () => {
    await makeTranscript("project-one", "session-noby");
    expect(await deleteNative("session-noby")).toBe("deleted");
  });

  test("never touches global/shared directories or another session's byproducts", async () => {
    await makeTranscript("project-one", "session-keep");
    const shared = [
      path.join(configDir, "shell-snapshots", "session-keep"),
      path.join(configDir, "paste-cache", "session-keep"),
      path.join(configDir, "statsig", "session-keep"),
      path.join(configDir, "image-cache", "session-keep"),
      path.join(configDir, "daemon", "session-keep"),
      path.join(configDir, "backups", "session-keep"),
      path.join(configDir, "projects", "project-one", "memory"),
      path.join(configDir, "file-history", "session-other"),
      path.join(configDir, "tasks", "session-other"),
    ];
    for (const dir of shared) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "keep.txt"), "keep", "utf8");
    }

    expect(await deleteNative("session-keep")).toBe("deleted");
    for (const dir of shared) {
      await expect(access(path.join(dir, "keep.txt"))).resolves.toBeUndefined();
    }
  });

  test("a symlinked byproduct entry is refused; the link target is untouched", async () => {
    await makeTranscript("project-one", "session-link");
    const outside = path.join(configDir, "outside-history");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "user-data.txt"), "precious", "utf8");
    await mkdir(path.join(configDir, "file-history"), { recursive: true });
    await linkDirectory(outside, path.join(configDir, "file-history", "session-link"));

    await expect(deleteNative("session-link")).rejects.toThrow(/file-history\/session-link.*symlink/);
    await expect(access(path.join(outside, "user-data.txt"))).resolves.toBeUndefined();
  });

  test("throws when a byproduct deletion does not take effect (no false success)", async () => {
    await makeTranscript("project-one", "session-stuck-by");
    const fileHistory = path.join(configDir, "file-history", "session-stuck-by");
    await mkdir(fileHistory, { recursive: true });
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    rmMock.mockImplementation(async (target: string, options?: unknown) => {
      // The main transcript/sibling deletion works; the byproduct rm silently
      // does nothing — the adapter must detect it and throw.
      if (String(target).includes("file-history")) return;
      return actual.rm(target, options as never);
    });

    await expect(deleteNative("session-stuck-by")).rejects.toThrow(
      /file-history\/session-stuck-by deletion did not take effect on disk/,
    );
    await expect(access(fileHistory)).resolves.toBeUndefined();
  });
});

/**
 * CL-F10: symlinked project directories are followed only after realpath
 * proves an in-root directory target; an unverifiable link makes a
 * zero-match lookup fail closed (throw) instead of silently "missing".
 */
describe("claude symlinked project directories (CL-F10)", () => {
  test("a verified in-root project symlink is followed and the transcript deleted", async () => {
    // The link target is a NESTED directory inside the projects root, so the
    // transcript is indexed exactly once (no duplicate-copy ambiguity).
    const nested = path.join(configDir, "projects", "real-project", "nested");
    await mkdir(nested, { recursive: true });
    const transcript = path.join(nested, "session-linked.jsonl");
    await writeFile(transcript, '{"type":"summary"}\n', "utf8");
    await linkDirectory(nested, path.join(configDir, "projects", "linked-project"));

    expect(await deleteNative("session-linked")).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
  });

  test("a dangling project symlink makes a zero-match lookup fail closed", async () => {
    await mkdir(path.join(configDir, "projects"), { recursive: true });
    await linkDirectory(
      path.join(configDir, "missing-target"),
      path.join(configDir, "projects", "dangling"),
    );
    await expect(deleteNative("session-absent")).rejects.toThrow(/could not be verified/);
  });

  test("an outside-root project symlink never yields a silent missing verdict", async () => {
    const outside = path.join(configDir, "elsewhere");
    await mkdir(outside, { recursive: true });
    const outsideTranscript = path.join(outside, "session-out.jsonl");
    await writeFile(outsideTranscript, '{"type":"summary"}\n', "utf8");
    await mkdir(path.join(configDir, "projects"), { recursive: true });
    await linkDirectory(outside, path.join(configDir, "projects", "outlink"));

    await expect(deleteNative("session-out")).rejects.toThrow(/could not be verified/);
    // The out-of-root copy is never deleted through the link.
    await expect(access(outsideTranscript)).resolves.toBeUndefined();
  });

  test("the batch index surfaces unverified entries and fails closed on zero matches", async () => {
    await mkdir(path.join(configDir, "projects"), { recursive: true });
    const link = path.join(configDir, "projects", "dangling");
    await linkDirectory(path.join(configDir, "missing-target"), link);
    const projectsRoot = path.join(configDir, "projects");
    const index = createClaudeProjectsIndex();

    expect(await index.transcriptsFor(projectsRoot, "session-absent")).toEqual([]);
    expect(await index.unverifiedProjectEntries!(projectsRoot)).toEqual([link]);
    await expect(
      claudeAdapter.deleteNative(
        {
          record: {
            id: "agent-1",
            provider: "claude",
            cwd: "/tmp/paseo-plugin-project",
            archivedAt: "2026-10-22T00:00:00.000Z",
            persistence: { provider: "claude", sessionId: "session-absent" },
          },
          nativeSessionId: "session-absent",
        },
        { env: { CLAUDE_CONFIG_DIR: configDir }, claudeProjects: index },
      ),
    ).rejects.toThrow(/could not be verified/);
  });
});
