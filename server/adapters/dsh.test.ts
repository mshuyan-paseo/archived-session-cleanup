import { randomBytes, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeDshSessionId, dshAdapter, normalizeDshSessionId, resolveDshRoot } from "./dsh";
import { deleteProviderSession, ownershipOfIds } from "./registry";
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
  vi.unstubAllEnvs();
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
      activeNativeSessionIds: ownershipOfIds([]),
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
          activeNativeSessionIds: ownershipOfIds([uuid]),
          home,
        })
      ).items,
    ).toEqual([]);
    expect(
      (
        await dshAdapter.scanEphemeralOrphans!({
          activeNativeSessionIds: ownershipOfIds([`session-${uuid}`]),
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
      (await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: ownershipOfIds([]), home })).items,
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
      (await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: ownershipOfIds([]), home })).items,
    ).toEqual([]);
  });

  it("tolerates trailing newlines and blank lines around the single header", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}\n\n'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([uuid]);
  });

  it("returns an empty result when the sessions root is missing", async () => {
    const home = await makeHome();
    expect(
      await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: ownershipOfIds([]), home }),
    ).toEqual({ items: [], warnings: [] });
    await mkdir(dshDir(home), { recursive: true });
    expect(
      await dshAdapter.scanEphemeralOrphans!({ activeNativeSessionIds: ownershipOfIds([]), home }),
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
      activeNativeSessionIds: ownershipOfIds([`session-${active}`]),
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
      activeNativeSessionIds: ownershipOfIds([]),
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
        activeNativeSessionIds: ownershipOfIds([]),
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

/**
 * F2 (fix-r5): single authoritative native-id normalization + DSH_HOME parity.
 * On-disk directories may be spelled `session-<uuid>` while live Paseo records
 * hold the bare `<uuid>` (and vice versa); both spellings must be excluded
 * symmetrically. The DSH root must follow DSH_HOME exactly like the
 * dsh-orchestrator's resolveDshHome, and an explicit test sandbox must never
 * be polluted by the host environment.
 */

async function makeCustomRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "dsh-custom-root-"));
  tempHomes.push(root);
  return root;
}

async function writeTranscriptAtRoot(
  root: string,
  slug: string,
  dirName: string,
  content: Buffer,
): Promise<string> {
  const dir = path.join(root, "sessions", slug, dirName);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  await writeFile(file, content);
  return file;
}

async function writeProjcacheAtRoot(root: string, fileName: string, content = "{}"): Promise<string> {
  const dir = path.join(root, "storages", "session_projcache", "sessions");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName);
  await writeFile(file, content, "utf8");
  return file;
}

describe("normalizeDshSessionId", () => {
  it("strips exactly one leading session- prefix and keeps every other shape", () => {
    const uuid = randomUUID();
    expect(normalizeDshSessionId(`session-${uuid}`)).toBe(uuid);
    expect(normalizeDshSessionId(uuid)).toBe(uuid);
    expect(normalizeDshSessionId(`session-session-${uuid}`)).toBe(`session-${uuid}`);
    const orchestrator = `orchestrator-${hex32()}`;
    expect(normalizeDshSessionId(orchestrator)).toBe(orchestrator);
    expect(normalizeDshSessionId("")).toBe("");
  });

  it("is the dshAdapter's authoritative normalizer", () => {
    const uuid = randomUUID();
    expect(typeof dshAdapter.normalizeNativeSessionId).toBe("function");
    expect(dshAdapter.normalizeNativeSessionId).toBe(normalizeDshSessionId);
    expect(dshAdapter.normalizeNativeSessionId!(`session-${uuid}`)).toBe(uuid);
  });
});

describe("resolveDshRoot (DSH_HOME parity with dsh-orchestrator)", () => {
  const custom = path.join(tmpdir(), "dsh-custom-home-sentinel");
  const sandbox = path.join(tmpdir(), "dsh-sandbox-sentinel");

  it("returns the trimmed DSH_HOME from an injected env (exact key on POSIX)", () => {
    expect(resolveDshRoot({ env: { DSH_HOME: custom }, platform: "linux" })).toBe(custom);
    expect(resolveDshRoot({ env: { DSH_HOME: `  ${custom}  ` }, platform: "linux" })).toBe(custom);
  });

  it("matches env keys case-insensitively on win32 and takes the first non-empty value", () => {
    expect(resolveDshRoot({ env: { dsh_home: custom }, platform: "win32" })).toBe(custom);
    expect(resolveDshRoot({ env: { Dsh_Home: custom }, platform: "win32" })).toBe(custom);
    expect(resolveDshRoot({ env: { dsh_home: "   ", DSH_HOME: custom }, platform: "win32" })).toBe(
      custom,
    );
    expect(
      resolveDshRoot({
        env: { DSH_HOME: custom, dsh_home: path.join(tmpdir(), "other") },
        platform: "win32",
      }),
    ).toBe(custom);
  });

  it("does not match lowercase keys on POSIX", () => {
    expect(resolveDshRoot({ env: { dsh_home: custom }, platform: "linux" })).toBe(
      path.join(homedir(), ".dsh"),
    );
  });

  it("falls back to <home>/.dsh when env has no usable DSH_HOME", () => {
    expect(resolveDshRoot({ home: sandbox, env: {}, platform: "linux" })).toBe(
      path.join(sandbox, ".dsh"),
    );
    expect(resolveDshRoot({ home: sandbox, env: { DSH_HOME: "   " }, platform: "win32" })).toBe(
      path.join(sandbox, ".dsh"),
    );
  });

  it("lets a non-empty env DSH_HOME win over an explicit home", () => {
    expect(resolveDshRoot({ home: sandbox, env: { DSH_HOME: custom }, platform: "linux" })).toBe(
      custom,
    );
  });

  it("RED LINE: an explicit home sandbox is never polluted by the host DSH_HOME", () => {
    vi.stubEnv("DSH_HOME", custom);
    try {
      expect(resolveDshRoot({ home: sandbox })).toBe(path.join(sandbox, ".dsh"));
      expect(resolveDshRoot({ home: sandbox, env: {} })).toBe(path.join(sandbox, ".dsh"));
      // An explicitly injected empty env is authoritative too: no host fallback.
      expect(resolveDshRoot({ env: {} })).toBe(path.join(homedir(), ".dsh"));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads process.env only when neither env nor home is provided", () => {
    vi.stubEnv("DSH_HOME", custom);
    try {
      expect(resolveDshRoot()).toBe(custom);
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("DSH_HOME", "   ");
    try {
      expect(resolveDshRoot()).toBe(path.join(homedir(), ".dsh"));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("scanEphemeralOrphans: symmetric session- exclusion (G2-B)", () => {
  it("excludes a session-<uuid> disk directory when the active set holds the bare uuid", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, `session-${uuid}`, compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([uuid]),
      home,
    });
    expect(result.items).toEqual([]);
  });

  it("excludes a bare uuid disk directory when the active set holds session-<uuid>", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([`session-${uuid}`]),
      home,
    });
    expect(result.items).toEqual([]);
  });

  it("excludes the same-form session- spelling and reports unowned prefixed shells verbatim", async () => {
    const home = await makeHome();
    const owned = randomUUID();
    const unowned = randomUUID();
    await writeTranscript(home, SLUG, `session-${owned}`, compress('{"type":"session"}'));
    await writeTranscript(home, SLUG, `session-${unowned}`, compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([`session-${owned}`]),
      home,
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([`session-${unowned}`]);
  });
});

describe("DSH_HOME custom root: scan and delete follow the same resolution", () => {
  it("scanEphemeralOrphans reads the env DSH_HOME root instead of <home>/.dsh", async () => {
    const home = await makeHome();
    const root = await makeCustomRoot();
    const uuid = randomUUID();
    const decoy = randomUUID();
    await writeTranscriptAtRoot(root, SLUG, uuid, compress('{"type":"session"}'));
    await writeTranscript(home, SLUG, decoy, compress('{"type":"session"}'));

    const viaEnv = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      env: { DSH_HOME: root },
    });
    expect(viaEnv.items.map((item) => item.nativeSessionId)).toEqual([uuid]);

    // env wins over an explicit home.
    const viaBoth = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
      env: { DSH_HOME: root },
    });
    expect(viaBoth.items.map((item) => item.nativeSessionId)).toEqual([uuid]);

    // home-only still reads the sandbox (never the host env).
    const viaHome = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(viaHome.items.map((item) => item.nativeSessionId)).toEqual([decoy]);
  });

  it("scanEphemeralOrphans matches lowercase dsh_home on win32", async () => {
    const root = await makeCustomRoot();
    const uuid = randomUUID();
    await writeTranscriptAtRoot(root, SLUG, uuid, compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      env: { dsh_home: root },
      platform: "win32",
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([uuid]);
  });

  it("deleteNative removes transcript and projcache under the env DSH_HOME root", async () => {
    const root = await makeCustomRoot();
    const uuid = randomUUID();
    await writeTranscriptAtRoot(root, SLUG, `session-${uuid}`, compress('{"type":"session"}'));
    await writeProjcacheAtRoot(root, `${uuid}.json`);
    await writeProjcacheAtRoot(root, `.${uuid}.tmp`);

    const result = await dshAdapter.deleteNative!(target(`session-${uuid}`), {
      env: { DSH_HOME: root },
    });
    expect(result).toBe("deleted");
    expect(await exists(path.join(root, "sessions", SLUG, `session-${uuid}`))).toBe(false);
    expect(
      await exists(path.join(root, "storages", "session_projcache", "sessions", `${uuid}.json`)),
    ).toBe(false);
    expect(
      await exists(path.join(root, "storages", "session_projcache", "sessions", `.${uuid}.tmp`)),
    ).toBe(false);
  });

  it("deleteNative matches lowercase dsh_home on win32", async () => {
    const root = await makeCustomRoot();
    const uuid = randomUUID();
    await writeTranscriptAtRoot(root, SLUG, uuid, compress('{"type":"session"}'));
    const result = await dshAdapter.deleteNative!(target(uuid), {
      env: { dsh_home: root },
      platform: "win32",
    });
    expect(result).toBe("deleted");
    expect(await exists(path.join(root, "sessions", SLUG, uuid))).toBe(false);
  });

  it("deleteNative lets env DSH_HOME win over home and leaves the sandbox untouched", async () => {
    const home = await makeHome();
    const root = await makeCustomRoot();
    const uuid = randomUUID();
    await writeTranscriptAtRoot(root, SLUG, uuid, compress('{"type":"session"}'));
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));

    const result = await dshAdapter.deleteNative!(target(uuid), {
      home,
      env: { DSH_HOME: root },
    });
    expect(result).toBe("deleted");
    expect(await exists(path.join(root, "sessions", SLUG, uuid))).toBe(false);
    expect(await exists(path.join(sessionsPath(home), SLUG, uuid))).toBe(true);
  });

  it("RED LINE: deleteNative with an explicit home never touches the host DSH_HOME root", async () => {
    const home = await makeHome();
    const root = await makeCustomRoot();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeTranscriptAtRoot(root, SLUG, uuid, compress('{"type":"session"}'));
    vi.stubEnv("DSH_HOME", root);
    try {
      const result = await dshAdapter.deleteNative!(target(uuid), deps(home));
      expect(result).toBe("deleted");
      expect(await exists(path.join(sessionsPath(home), SLUG, uuid))).toBe(false);
      expect(await exists(path.join(root, "sessions", SLUG, uuid))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/** Directory symlinks need no elevation on Windows when created as junctions. */
async function linkDirectory(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

async function writeTranscriptNamed(
  home: string,
  slug: string,
  dirName: string,
  fileName: string,
  content: Buffer,
): Promise<string> {
  const dir = path.join(sessionsPath(home), slug, dirName);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName);
  await writeFile(file, content);
  return file;
}

describe("resolveDshRoot tilde expansion (CL-F9)", () => {
  it("expands a bare ~ and a ~/ or ~\\ prefix like upstream home-paths", () => {
    expect(resolveDshRoot({ env: { DSH_HOME: "~" }, platform: "linux" })).toBe(homedir());
    expect(resolveDshRoot({ env: { DSH_HOME: "~/custom-dsh" }, platform: "linux" })).toBe(
      path.join(homedir(), "custom-dsh"),
    );
    expect(resolveDshRoot({ env: { DSH_HOME: "~\\custom-dsh" }, platform: "win32" })).toBe(
      path.join(homedir(), "custom-dsh"),
    );
    expect(resolveDshRoot({ env: { dsh_home: "  ~/x  " }, platform: "win32" })).toBe(
      path.join(homedir(), "x"),
    );
  });

  it("leaves absolute paths and non-home tilde forms unchanged", () => {
    const custom = path.join(tmpdir(), "dsh-abs-sentinel");
    expect(resolveDshRoot({ env: { DSH_HOME: custom }, platform: "linux" })).toBe(custom);
    expect(resolveDshRoot({ env: { DSH_HOME: "~other/x" }, platform: "linux" })).toBe("~other/x");
  });
});

describe("projcache backup copies (CL-F9)", () => {
  it("deletes <id>.json.bak.* for both spellings and keeps unrelated files", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    const sibling = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeProjcache(home, `${uuid}.json`);
    await writeProjcache(home, `${uuid}.json.bak.20261201`);
    await writeProjcache(home, `${uuid}.json.bak.20261202T010203`);
    await writeProjcache(home, `${sibling}.json.bak.20261201`);
    await writeProjcache(home, "unrelated.json.bak.20261201");

    expect(await dshAdapter.deleteNative!(target(`session-${uuid}`), deps(home))).toBe("deleted");
    expect(await exists(path.join(projcachePath(home), `${uuid}.json.bak.20261201`))).toBe(false);
    expect(await exists(path.join(projcachePath(home), `${uuid}.json.bak.20261202T010203`))).toBe(false);
    expect(await exists(path.join(projcachePath(home), `${sibling}.json.bak.20261201`))).toBe(true);
    expect(await exists(path.join(projcachePath(home), "unrelated.json.bak.20261201"))).toBe(true);
  });
});

describe("ephemeral scan generations and compression (CL-F9)", () => {
  it("reports a plaintext header-only shell (compression: none)", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    const file = await writeTranscriptNamed(
      home, SLUG, uuid, "session.v4.jsonl", Buffer.from('{"type":"session"}\n', "utf8"),
    );
    const { size } = await stat(file);
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items).toEqual([
      {
        provider: "dsh",
        nativeSessionId: uuid,
        reason: "header_only_session",
        detail: `${size} bytes plaintext`,
      },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("reports a future v5 generation shell", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscriptNamed(home, SLUG, uuid, "session.v5.jsonl.zstd", compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([uuid]);
  });

  it("a content-bearing older generation disqualifies the shell", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    const pad = randomBytes(1024).toString("base64");
    await writeTranscriptNamed(
      home, SLUG, uuid, "session.v3.jsonl.zstd", compress(`{"type":"session","pad":"${pad}"}`),
    );
    await writeTranscriptNamed(home, SLUG, uuid, "session.v4.jsonl.zstd", compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items).toEqual([]);
  });

  it("multiple header-only generations are reported once", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscriptNamed(home, SLUG, uuid, "session.v3.jsonl.zstd", compress('{"type":"session"}'));
    await writeTranscriptNamed(home, SLUG, uuid, "session.v4.jsonl.zstd", compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.nativeSessionId).toBe(uuid);
    expect(result.items[0]!.detail).toMatch(/^2 transcripts, max \d+ bytes$/);
  });

  it("ignores unrelated file names in the session directory", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscriptNamed(home, SLUG, uuid, "session.jsonl", Buffer.from('{"type":"session"}'));
    await writeTranscriptNamed(home, SLUG, uuid, "session.v4.jsonl.bak", compress('{"type":"session"}'));
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items).toEqual([]);
  });
});

describe("DSH SQLite session backend fail-closed (CL-F5)", () => {
  async function writeBackend(home: string): Promise<void> {
    const segments = path.join(sessionsPath(home), ".segments");
    await mkdir(segments, { recursive: true });
    await writeFile(path.join(segments, "sessions.sqlite"), "placeholder-backend", "utf8");
  }

  it("deleteNative refuses while the backend exists and touches nothing", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeProjcache(home, `${uuid}.json`);
    await writeBackend(home);
    const before = await snapshotDsh(home);

    await expect(dshAdapter.deleteNative!(target(uuid), deps(home))).rejects.toThrow(
      /SQLite session backend detected/,
    );
    expect(await snapshotDsh(home)).toEqual(before);
  });

  it("the refusal is never classified as missing by the registry facade", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await writeBackend(home);
    await expect(
      deleteProviderSession(target(uuid).record, { home }),
    ).rejects.toThrow(/SQLite session backend detected/);
  });

  it("the scan withholds items and warns while the backend exists", async () => {
    const home = await makeHome();
    await writeTranscript(home, SLUG, randomUUID(), compress('{"type":"session"}'));
    await writeBackend(home);
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("SQLite session backend");
  });
});

describe("DSH symlinked directories (CL-F10)", () => {
  it("deleteNative follows a verified in-root slug symlink", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, "real-slug", uuid, compress('{"type":"session"}'));
    await linkDirectory(
      path.join(sessionsPath(home), "real-slug"),
      path.join(sessionsPath(home), "linked-slug"),
    );

    expect(await dshAdapter.deleteNative!(target(uuid), deps(home))).toBe("deleted");
    expect(await exists(path.join(sessionsPath(home), "real-slug", uuid))).toBe(false);
  });

  it("deleteNative removes a symlinked session directory's real target and the link", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, OTHER_SLUG, uuid, compress('{"type":"session"}'));
    const link = path.join(sessionsPath(home), SLUG, uuid);
    await mkdir(path.join(sessionsPath(home), SLUG), { recursive: true });
    await linkDirectory(path.join(sessionsPath(home), OTHER_SLUG, uuid), link);

    expect(await dshAdapter.deleteNative!(target(uuid), deps(home))).toBe("deleted");
    expect(await exists(path.join(sessionsPath(home), OTHER_SLUG, uuid))).toBe(false);
    expect(await exists(link)).toBe(false);
  });

  it("an unresolvable slug symlink throws instead of reporting missing", async () => {
    const home = await makeHome();
    await mkdir(sessionsPath(home), { recursive: true });
    await linkDirectory(
      path.join(home, "missing-slug-target"),
      path.join(sessionsPath(home), "dangling-slug"),
    );
    await expect(dshAdapter.deleteNative!(target(randomUUID()), deps(home))).rejects.toThrow(
      /fail-closed/,
    );
  });

  it("an outside-root slug symlink throws and never deletes the outside data", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    const outside = path.join(home, "outside-slug");
    await mkdir(path.join(outside, uuid), { recursive: true });
    await writeFile(path.join(outside, uuid, "session.v4.jsonl.zstd"), compress('{"type":"session"}'));
    await mkdir(sessionsPath(home), { recursive: true });
    await linkDirectory(outside, path.join(sessionsPath(home), "outlink"));

    await expect(dshAdapter.deleteNative!(target(uuid), deps(home))).rejects.toThrow(/fail-closed/);
    expect(await exists(path.join(outside, uuid, "session.v4.jsonl.zstd"))).toBe(true);
  });

  it("the scan warns about an unverifiable slug symlink and still scans the rest", async () => {
    const home = await makeHome();
    const uuid = randomUUID();
    await writeTranscript(home, SLUG, uuid, compress('{"type":"session"}'));
    await linkDirectory(
      path.join(home, "missing-slug-target"),
      path.join(sessionsPath(home), "dangling-slug"),
    );
    const result = await dshAdapter.scanEphemeralOrphans!({
      activeNativeSessionIds: ownershipOfIds([]),
      home,
    });
    expect(result.items.map((item) => item.nativeSessionId)).toEqual([uuid]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("dangling-slug");
  });
});
