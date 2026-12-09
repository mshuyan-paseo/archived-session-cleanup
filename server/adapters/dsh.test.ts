import { randomBytes, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeDshSessionId, dshAdapter } from "./dsh";
import type { AdapterDependencies, NativeTarget } from "./types";

/**
 * Every fixture lives in a fresh mkdtemp home passed through deps.home /
 * context.home; the real ~/.dsh is never read or written by these tests.
 *
 * Task G option A: the plugin no longer reads/writes/locks workspace.json.
 * Several tests below assert the file stays byte-for-byte untouched.
 */

const SLUG = "--C-Users-Administrator--";
const OTHER_SLUG = "--D-Projects-other--";

// The repo types against Node 20; zstd exists at runtime on Node >= 23.8.
const zstdCompressSync = (
  zlib as unknown as { zstdCompressSync?: (data: NodeJS.ArrayBufferView) => Buffer }
).zstdCompressSync;

function compress(text: string): Buffer {
  if (typeof zstdCompressSync !== "function") {
    throw new Error("These tests require a Node runtime with zstd support (>= 23.8)");
  }
  return zstdCompressSync(Buffer.from(text, "utf8"));
}

const tempHomes: string[] = [];

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "dsh-adapter-test-"));
  tempHomes.push(home);
  return home;
}

afterEach(async () => {
  while (tempHomes.length > 0) {
    const home = tempHomes.pop();
    if (home) await rm(home, { recursive: true, force: true });
  }
});

function deps(home: string): AdapterDependencies {
  return { home };
}

function target(nativeSessionId: string | null): NativeTarget {
  const record: ArchivedAgentRecord = {
    id: `agent-${randomUUID()}`,
    provider: "dsh",
    // Deliberately missing: DSH must never derive slugs or paths from cwd.
    cwd: "C:\\definitely-missing-project\\never-used-for-slugs",
    archivedAt: "2026-01-01T00:00:00.000Z",
    persistence: { provider: "dsh", sessionId: nativeSessionId ?? "" },
  };
  return { record, nativeSessionId };
}

const dshDir = (home: string) => path.join(home, ".dsh");
const storagesPath = (home: string) => path.join(dshDir(home), "storages");
const workspacePath = (home: string) => path.join(storagesPath(home), "workspace.json");
const sessionsPath = (home: string) => path.join(dshDir(home), "sessions");
const projcachePath = (home: string) =>
  path.join(storagesPath(home), "session_projcache", "sessions");

async function writeWorkspace(home: string, doc: unknown): Promise<void> {
  await mkdir(storagesPath(home), { recursive: true });
  await writeFile(workspacePath(home), JSON.stringify(doc, null, 2), "utf8");
}

async function readWorkspaceRaw(home: string): Promise<string> {
  return readFile(workspacePath(home), "utf8");
}

async function writeTranscript(
  home: string,
  slug: string,
  dirName: string,
  content: Buffer,
): Promise<string> {
  const dir = path.join(sessionsPath(home), slug, dirName);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  await writeFile(file, content);
  return file;
}

async function writeProjcache(home: string, fileName: string, content = "{}"): Promise<string> {
  await mkdir(projcachePath(home), { recursive: true });
  const file = path.join(projcachePath(home), fileName);
  await writeFile(file, content, "utf8");
  return file;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Sorted relative tree listing plus workspace bytes, for tamper checks. */
async function snapshotDsh(home: string): Promise<{ tree: string[]; workspace: string | null }> {
  const tree: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        tree.push(`dir:${childRel}`);
        await walk(path.join(dir, entry.name), childRel);
      } else {
        tree.push(`file:${childRel}`);
      }
    }
  }
  await walk(dshDir(home), "");
  const workspace = (await exists(workspacePath(home))) ? await readWorkspaceRaw(home) : null;
  return { tree, workspace };
}

function hex32(): string {
  return randomBytes(16).toString("hex");
}

describe("dshAdapter contract", () => {
  it("matches dsh and dsh-managed with converged capabilities", () => {
    expect(dshAdapter.id).toBe("dsh");
    expect(dshAdapter.matches("dsh")).toBe(true);
    expect(dshAdapter.matches("dsh-managed")).toBe(true);
    expect(dshAdapter.matches("codex")).toBe(false);
    expect(dshAdapter.matches("")).toBe(false);
    expect(dshAdapter.capabilities).toEqual({
      hardDelete: true,
      detectEphemeral: true,
    });
  });

  it("no longer exposes any native soft-archive surface", () => {
    expect("archiveNative" in dshAdapter).toBe(false);
    expect("unarchiveNative" in dshAdapter).toBe(false);
    expect("listNativeArchivedIds" in dshAdapter).toBe(false);
  });

  it("extracts native ids through plugin envelopes", () => {
    const sessionId = `session-${randomUUID()}`;
    const record: ArchivedAgentRecord = {
      ...target(null).record,
      persistence: {
        provider: "dsh-managed",
        sessionId: "paseo-side-id",
        nativeHandle: `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`,
      },
    };
    expect(dshAdapter.extractNativeSessionId(record)).toBe(sessionId);
  });
});

describe("deleteNative", () => {
  it("removes transcript dir and projcache pair, keeps siblings and workspace.json bytes", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    const sibling = randomUUID();
    const unrelated = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeTranscript(home, SLUG, sibling, compress('{"type":"session"}'));
    await writeTranscript(home, OTHER_SLUG, unrelated, compress('{"type":"session"}'));
    await writeProjcache(home, `${uuid}.json`);
    await writeProjcache(home, `.${uuid}.tmp`);
    await writeProjcache(home, `${sibling}.json`);
    await writeProjcache(home, `.${sibling}.tmp`);
    await writeProjcache(home, "unrelated.json");
    const doc = {
      unit: { keep: 1 },
      global: {
        pinnedSessionIds: ["session-pinned"],
        archivedSessionIds: [`session-${uuid}`, "session-other"],
      },
      tables: { keep: true },
    };
    await writeWorkspace(home, doc);
    const workspaceBefore = await readWorkspaceRaw(home);

    const result = await dshAdapter.deleteNative!(target(`session-${uuid}`), deps(home));
    expect(result).toBe("deleted");

    expect(await exists(path.join(sessionsPath(home), SLUG, uuid))).toBe(false);
    expect(await exists(path.join(sessionsPath(home), SLUG, sibling, "session.v4.jsonl.zstd"))).toBe(true);
    expect(await exists(path.join(sessionsPath(home), OTHER_SLUG, unrelated))).toBe(true);
    expect(await exists(path.join(projcachePath(home), `${uuid}.json`))).toBe(false);
    expect(await exists(path.join(projcachePath(home), `.${uuid}.tmp`))).toBe(false);
    expect(await exists(path.join(projcachePath(home), `${sibling}.json`))).toBe(true);
    expect(await exists(path.join(projcachePath(home), `.${sibling}.tmp`))).toBe(true);
    expect(await exists(path.join(projcachePath(home), "unrelated.json"))).toBe(true);
    // Option A: workspace.json is DSH-private and must remain untouched.
    expect(await readWorkspaceRaw(home)).toBe(workspaceBefore);
    expect(await exists(path.join(storagesPath(home), "workspace.json.lock"))).toBe(false);
  });

  it("accepts the bare UUID spelling and deduplicates candidates", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeProjcache(home, `${uuid}.json`);
    await writeProjcache(home, `.${uuid}.tmp`);

    expect(await dshAdapter.deleteNative!(target(uuid), deps(home))).toBe("deleted");
    expect(await exists(path.join(sessionsPath(home), SLUG, uuid))).toBe(false);
    expect(await readdir(projcachePath(home))).toEqual([]);
  });

  it("deletes orchestrator sessions", async () => {
    const home = await makeHome();
    const id = `orchestrator-${hex32()}`;
    await writeTranscript(home, SLUG, id, compress('{"type":"session"}'));
    await writeProjcache(home, `${id}.json`);
    await writeProjcache(home, `.${id}.tmp`);

    expect(await dshAdapter.deleteNative!(target(id), deps(home))).toBe("deleted");
    expect(await exists(path.join(sessionsPath(home), SLUG, id))).toBe(false);
    expect(await readdir(projcachePath(home))).toEqual([]);
  });

  it("returns missing when nothing matches and leaves unrelated data alone", async () => {
    const home = await makeHome();
    const other = randomUUID();
    await writeTranscript(home, SLUG, other, compress('{"type":"session"}'));
    await writeProjcache(home, `${other}.json`);
    await writeWorkspace(home, { global: { archivedSessionIds: ["session-other"] } });
    const before = await snapshotDsh(home);

    expect(await dshAdapter.deleteNative!(target(`session-${randomUUID()}`), deps(home))).toBe(
      "missing",
    );
    expect(await snapshotDsh(home)).toEqual(before);
  });

  it("returns missing on a completely empty home", async () => {
    const home = await makeHome();
    expect(await dshAdapter.deleteNative!(target(randomUUID()), deps(home))).toBe("missing");
  });

  it("an archive-flag-only match is missing now (workspace.json is never rewritten)", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeWorkspace(home, { global: { archivedSessionIds: [`session-${uuid}`] } });
    const before = await readWorkspaceRaw(home);
    expect(await dshAdapter.deleteNative!(target(`session-${uuid}`), deps(home))).toBe("missing");
    expect(await readWorkspaceRaw(home)).toBe(before);
  });

  it("does not create workspace.json when only transcripts exist", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    expect(await dshAdapter.deleteNative!(target(uuid), deps(home))).toBe("deleted");
    expect(await exists(workspacePath(home))).toBe(false);
  });
});

describe("assertSafeDshSessionId and unsafe deletion", () => {
  it("accepts the three valid shapes", () => {
    const uuid = randomUUID();
    expect(assertSafeDshSessionId(uuid)).toBe(uuid);
    expect(assertSafeDshSessionId(`session-${uuid}`)).toBe(`session-${uuid}`);
    const orchestrator = `orchestrator-${hex32()}`;
    expect(assertSafeDshSessionId(orchestrator)).toBe(orchestrator);
  });

  it("rejects traversal, separators, options and unknown prefixes without touching disk", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeProjcache(home, `${uuid}.json`);
    await writeProjcache(home, `.${uuid}.tmp`);
    await writeWorkspace(home, { global: { archivedSessionIds: [`session-${uuid}`] } });
    const before = await snapshotDsh(home);

    const unsafe = ["../evil", "a/b", "..\\evil", "--force", "session-../x", "orchestrator-ZZZ"];
    for (const bad of unsafe) {
      expect(() => assertSafeDshSessionId(bad)).toThrow();
      await expect(dshAdapter.deleteNative!(target(bad), deps(home))).rejects.toThrow();
      expect(await snapshotDsh(home)).toEqual(before);
    }
    await expect(dshAdapter.deleteNative!(target(null), deps(home))).rejects.toThrow();
    expect(await snapshotDsh(home)).toEqual(before);
  });
});

describe("scanEphemeralOrphans", () => {
  it("reports a header-only shell with its compressed size", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    const file = await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    const { size } = await stat(file);
    expect(size).toBeLessThan(500);

    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: new Set(),
      home,
    });
    expect(result).toEqual({
      items: [
        {
          provider: "dsh",
          nativeSessionId: uuid,
          reason: "header_only_session",
          detail: `${size} bytes compressed`,
        },
      ],
      warnings: [],
    });
  });

  it("excludes active ids, including the session- variant spelling", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));

    expect(
      (
        await dshAdapter.scanEphemeralOrphans!({
          activeNativeSessionIds: new Set([uuid]),
          home,
        })
      ).items,
    ).toEqual([]);
    expect(
      (
        await dshAdapter.scanEphemeralOrphans!({
          activeNativeSessionIds: new Set([`session-${uuid}`]),
          home,
        })
      ).items,
    ).toEqual([]);
  });

  it("skips multi-line transcripts, non-session headers and corrupt zstd", async () => {
    const home = await makeHome();
    await writeTranscript(
      home,
      SLUG,
      randomUUID(),
      compress('{"type":"session"}\n{"type":"message"}'),
    );
    await writeTranscript(home, SLUG, randomUUID(), compress('{"type":"message"}'));
    await writeTranscript(home, SLUG, randomUUID(), Buffer.from("definitely not zstd data"));

    expect(
      (await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: new Set(), home })).items,
    ).toEqual([]);
  });

  it("skips files whose compressed size is >= 500 bytes", async () => {
    const home = await makeHome();
    // Random base64 padding is incompressible, so the frame stays >= 500B.
    const pad = randomBytes(1024).toString("base64");
    const file = await writeTranscript(
      home,
      SLUG,
      randomUUID(),
      compress(`{"type":"session","pad":"${pad}"}`),
    );
    const { size } = await stat(file);
    expect(size).toBeGreaterThanOrEqual(500);

    expect(
      (await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: new Set(), home })).items,
    ).toEqual([]);
  });

  it("tolerates trailing newlines and blank lines around the single header", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}\n\n'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: new Set(),
      home,
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([uuid]);
  });

  it("returns an empty result when the sessions root is missing", async () => {
    const home = await makeHome();
    expect(
      await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: new Set(), home }),
    ).toEqual({ items: [], warnings: [] });
    await mkdir(dshDir(home), { recursive: true });
    expect(
      await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: new Set(), home }),
    ).toEqual({ items: [], warnings: [] });
  });

  it("is read-only and picks only the qualifying shell in a mixed tree", async () => {
    const home = await makeHome();
    const hit = randomUUID();
    const active = randomUUID();
    const multiLine = randomUUID();
    const big = randomUUID();
    const pad = randomBytes(1024).toString("base64");
    const hitFile = await writeTranscript(home, SLUG, hit, compress('{"type":"session"}'));
    await writeTranscript(home, SLUG, active, compress('{"type":"session"}'));
    await writeTranscript(
      home,
      OTHER_SLUG,
      multiLine,
      compress('{"type":"session"}\n{"type":"message"}'),
    );
    await writeTranscript(home, OTHER_SLUG, big, compress(`{"type":"session","pad":"${pad}"}`));
    // A session directory without the transcript file must be ignored.
    await mkdir(path.join(sessionsPath(home), OTHER_SLUG, randomUUID()), { recursive: true });

    const before = await snapshotDsh(home);
    const hitBytes = await readFile(hitFile);
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: new Set([`session-${active}`]),
      home,
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([hit]);
    expect(await readFile(hitFile)).toEqual(hitBytes);
    expect(await snapshotDsh(home)).toEqual(before);
  });

  it("skips directories that are not well-formed session ids", async () => {
    const home = await makeHome();
    const header = compress('{"type":"session"}\n');
    await writeTranscript(home, SLUG, "not-a-session-dir", header);
    await writeTranscript(home, SLUG, "random-folder", header);
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, header);
    const workerId = `worker-${randomBytes(16).toString("hex")}`;
    await writeTranscript(home, SLUG, workerId, header);

    const result = await dshAdapter.scanEphemeralOrphans!({
      home,
      activeNativeSessionIds: new Set(),
    });
    expect(result.items.map((item) => item.nativeSessionId).sort()).toEqual([uuid, workerId].sort());
  });

  it("warns instead of silently returning empty when zstd is unavailable but sessions exist", async () => {
    vi.resetModules();
    vi.doMock("node:zlib", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:zlib")>();
      return { ...actual, zstdDecompressSync: undefined };
    });
    try {
      const { dshAdapter: freshAdapter } = await import("./dsh");
      const home = await makeHome();
      await writeTranscript(home, SLUG, randomUUID(), Buffer.from("placeholder"));
      const result = await freshAdapter.scanEphemeralOrphans!({
        activeNativeSessionIds: new Set(),
        home,
      });
      expect(result.items).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("zstd");
    } finally {
      vi.doUnmock("node:zlib");
      vi.resetModules();
    }
  });
});

describe("full real-world id shapes", () => {
  it("accepts every observed DSH session id shape", () => {
    const uuid = randomUUID();
    const hex32 = randomBytes(16).toString("hex");
    const shapes = [
      uuid,
      `session-${uuid}`,
      `orchestrator-${hex32}`,
      `worker-${hex32}`,
      `capability-probe-backend-${uuid}`,
      `capability-probe-design-${uuid}`,
      `capability-probe-frontend-${uuid}`,
      `component-probe-backend-${uuid}`,
      `component-probe-design-${uuid}`,
      `component-probe-frontend-${uuid}`,
    ];
    for (const id of shapes) {
      expect(assertSafeDshSessionId(id)).toBe(id);
    }
  });

  it("rejects malformed shapes before any filesystem work", async () => {
    const home = await makeHome();
    for (const id of [
      "../evil",
      "a/b",
      `Worker-${"a".repeat(32)}`,
      "capability-probe-backend-not-a-uuid",
      "orchestrator-ZZZ",
      "",
    ]) {
      expect(() => assertSafeDshSessionId(id)).toThrow();
      await expect(dshAdapter.deleteNative!(target(id), deps(home))).rejects.toThrow();
    }
    // Nothing was created or written.
    await expect(stat(dshDir(home))).rejects.toThrow();
  });
});