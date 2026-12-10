import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createPendingNativeCleanupStore,
  defaultPendingNativeCleanupPath,
  legacyLedgerPaths,
  migrateLegacyLedgerEntries,
  type PendingNativeCleanupItem,
} from "./pending-native-cleanup-store";

/** Task G module 3: bounded residual queue with dirty-checked atomic writes. */

const harness = vi.hoisted(() => ({
  writes: 0,
  renames: 0,
  reads: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      harness.writes += 1;
      return actual.writeFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      harness.renames += 1;
      return actual.rename(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (typeof args[0] === "string") harness.reads.push(args[0]);
      return actual.readFile(...args);
    },
  };
});

let home: string;

function item(agentId: string, overrides: Partial<PendingNativeCleanupItem> = {}): PendingNativeCleanupItem {
  return {
    agentId,
    provider: "dsh",
    nativeSessionId: `native-${agentId}`,
    cwd: "C:\\project",
    detectedAt: "2026-11-06T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

async function writeLegacyLedger(location: "plugins" | "plugin-data", entries: unknown[]): Promise<string> {
  const dir = path.join(home, location, "archived-session-cleanup");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "ledger.json");
  await writeFile(file, JSON.stringify({ version: 1, entries, workspaces: [] }), "utf8");
  return file;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-pending-store-"));
  harness.writes = 0;
  harness.renames = 0;
  harness.reads = [];
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("paths", () => {
  test("the queue lives under plugin-data/archived-session-cleanup (never plugins/)", () => {
    expect(defaultPendingNativeCleanupPath(home)).toBe(
      path.join(home, "plugin-data", "archived-session-cleanup", "pending-native-cleanups.json"),
    );
    expect(createPendingNativeCleanupStore({ paseoHome: home }).filePath).toBe(
      defaultPendingNativeCleanupPath(home),
    );
  });

  test("legacy migration checks plugin-data first, plugins/ as fallback", () => {
    expect(legacyLedgerPaths(home)).toEqual([
      path.join(home, "plugin-data", "archived-session-cleanup", "ledger.json"),
      path.join(home, "plugins", "archived-session-cleanup", "ledger.json"),
    ]);
  });
});

describe("add / remove / setError with dirty check", () => {
  test("add persists version 1 atomically and leaves no tmp residue", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await store.add(item("a1"));

    const parsed = JSON.parse(await readFile(store.filePath, "utf8"));
    expect(parsed).toEqual({ version: 1, items: [item("a1")] });
    const dir = await readdir(path.dirname(store.filePath));
    expect(dir.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("an identical re-add never writes the disk again", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await store.add(item("a1"));
    expect(harness.renames).toBe(1);
    await store.add(item("a1"));
    await store.add({ ...item("a1") });
    expect(harness.renames).toBe(1);
  });

  test("remove of an unknown id is a no-op; a real remove writes once", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await store.add(item("a1"));
    expect(await store.remove("ghost")).toBe(false);
    expect(harness.renames).toBe(1);
    expect(await store.remove("a1")).toBe(true);
    expect(harness.renames).toBe(2);
    expect(store.list()).toEqual([]);
    expect(JSON.parse(await readFile(store.filePath, "utf8")).items).toEqual([]);
  });

  test("setError with the same value never writes; a new error persists", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await store.add(item("a1"));
    await store.setError("a1", null);
    expect(harness.renames).toBe(1);
    await store.setError("ghost", "boom");
    expect(harness.renames).toBe(1);
    await store.setError("a1", "locked");
    expect(harness.renames).toBe(2);
    expect(store.get("a1")).toMatchObject({ lastError: "locked" });
    expect(JSON.parse(await readFile(store.filePath, "utf8")).items[0].lastError).toBe("locked");
  });

  test("concurrent adds are serialized without lost updates", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await Promise.all(["a", "b", "c", "d", "e"].map((id) => store.add(item(id))));
    expect(store.list().map((entry) => entry.agentId).sort()).toEqual(["a", "b", "c", "d", "e"]);
    const parsed = JSON.parse(await readFile(store.filePath, "utf8"));
    expect(parsed.items).toHaveLength(5);
  });

  test("list/get return copies, never live references", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await store.add(item("a1"));
    const listed = store.list()[0]!;
    listed.lastError = "tampered";
    expect(store.get("a1")!.lastError).toBeNull();
  });
});

describe("idempotent load", () => {
  test("repeated load() calls read the disk once and never re-migrate", async () => {
    await writeLegacyLedger("plugin-data", [
      {
        agentId: "legacy-pending",
        provider: "dsh",
        nativeSessionId: "native-legacy",
        cwd: "C:\\project",
        nativeSyncState: "pending_retry",
        deletedAt: "2026-11-06T00:00:00.000Z",
        lastError: null,
      },
    ]);
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    await store.load();
    await store.load();
    expect(store.list().map((entry) => entry.agentId)).toEqual(["legacy-pending"]);
    expect(harness.reads.filter((file) => file === store.filePath)).toHaveLength(1);

    // Dequeue, then load again: migration must NOT resurrect the item.
    await store.remove("legacy-pending");
    await store.load();
    expect(store.list()).toEqual([]);
  });
});

describe("startup race: mutations before load()", () => {
  test("add() without a prior load() preserves the existing on-disk queue", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    await writeFile(
      path.join(queueDir, "pending-native-cleanups.json"),
      JSON.stringify({ version: 1, items: [item("already-on-disk")] }),
      "utf8",
    );
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    // NO load() call first — the mutation must auto-load inside the queue.
    await store.add(item("newcomer"));
    expect(store.list().map((entry) => entry.agentId).sort()).toEqual([
      "already-on-disk",
      "newcomer",
    ]);
    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    expect(persisted.items.map((entry: { agentId: string }) => entry.agentId).sort()).toEqual([
      "already-on-disk",
      "newcomer",
    ]);
  });

  test("add() without a prior load() still runs the one-time legacy migration", async () => {
    await writeLegacyLedger("plugin-data", [
      {
        agentId: "legacy-pending",
        provider: "dsh",
        nativeSessionId: "native-legacy",
        cwd: "C:\\project",
        nativeSyncState: "pending_retry",
        deletedAt: "2026-11-06T00:00:00.000Z",
      },
    ]);
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.add(item("newcomer"));
    expect(store.list().map((entry) => entry.agentId).sort()).toEqual([
      "legacy-pending",
      "newcomer",
    ]);
  });

  test("remove()/setError() without a prior load() operate on the loaded disk state", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    await writeFile(
      path.join(queueDir, "pending-native-cleanups.json"),
      JSON.stringify({ version: 1, items: [item("a1"), item("a2")] }),
      "utf8",
    );
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    expect(await store.remove("a1")).toBe(true);
    await store.setError("a2", "locked");
    expect(store.list()).toEqual([{ ...item("a2"), lastError: "locked" }]);
    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    expect(persisted.items).toEqual([{ ...item("a2"), lastError: "locked" }]);
  });

  test("a mutation-triggered auto-load is shared with a later load() (no re-read, no clobber)", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.add(item("a1"));
    const readsAfterAdd = harness.reads.filter((file) => file === store.filePath).length;
    expect(readsAfterAdd).toBe(1);
    await store.load();
    await store.load();
    expect(harness.reads.filter((file) => file === store.filePath)).toHaveLength(1);
    expect(store.list().map((entry) => entry.agentId)).toEqual(["a1"]);
  });

  test("load() enqueued before a mutation still loads exactly once", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    await writeFile(
      path.join(queueDir, "pending-native-cleanups.json"),
      JSON.stringify({ version: 1, items: [item("on-disk")] }),
      "utf8",
    );
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    const loading = store.load();
    const adding = store.add(item("newcomer"));
    await Promise.all([loading, adding]);
    expect(harness.reads.filter((file) => file === store.filePath)).toHaveLength(1);
    expect(store.list().map((entry) => entry.agentId).sort()).toEqual(["newcomer", "on-disk"]);
  });
});

describe("one-time legacy migration", () => {
  test("migrates pending_retry entries and preserves the legacy file", async () => {
    const legacyFile = await writeLegacyLedger("plugin-data", [
      {
        agentId: "with-deleted-at",
        provider: "dsh",
        nativeSessionId: "native-1",
        cwd: "C:\\one",
        nativeSyncState: "pending_retry",
        deletedAt: "2026-11-06T00:00:00.000Z",
        lastError: "locked",
      },
      {
        agentId: "without-deleted-at",
        provider: "devin",
        nativeSessionId: "native-2",
        cwd: "C:\\two",
        nativeSyncState: "pending_retry",
        updatedAt: "2026-11-05T00:00:00.000Z",
      },
      { agentId: "active", nativeSyncState: "active", nativeSessionId: "native-3" },
      { agentId: "soft", nativeSyncState: "soft_archived", nativeSessionId: "native-4" },
      { agentId: "hard", nativeSyncState: "hard_deleted", nativeSessionId: "native-5", deletedAt: "x" },
      { agentId: "no-native", nativeSyncState: "pending_retry", nativeSessionId: null },
    ]);
    const before = await readFile(legacyFile, "utf8");

    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();

    expect(store.list()).toEqual([
      {
        agentId: "with-deleted-at",
        provider: "dsh",
        nativeSessionId: "native-1",
        cwd: "C:\\one",
        detectedAt: "2026-11-06T00:00:00.000Z",
        lastError: "locked",
      },
      {
        agentId: "without-deleted-at",
        provider: "devin",
        nativeSessionId: "native-2",
        cwd: "C:\\two",
        detectedAt: "2026-11-05T00:00:00.000Z",
        lastError: null,
      },
    ]);
    // The migration persisted the new queue...
    expect(JSON.parse(await readFile(store.filePath, "utf8")).items).toHaveLength(2);
    // ...and kept the legacy file byte-for-byte for rollback.
    expect(await readFile(legacyFile, "utf8")).toBe(before);
  });

  test("also migrates from the plugins/ legacy location", async () => {
    await writeLegacyLedger("plugins", [
      {
        agentId: "plugins-pending",
        provider: "codex",
        nativeSessionId: "thread-1",
        cwd: "C:\\project",
        nativeSyncState: "pending_retry",
        deletedAt: "2026-11-06T00:00:00.000Z",
      },
    ]);
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    expect(store.list().map((entry) => entry.agentId)).toEqual(["plugins-pending"]);
  });

  test("an existing queue file wins: no migration runs", async () => {
    await writeLegacyLedger("plugin-data", [
      { agentId: "legacy", nativeSyncState: "pending_retry", nativeSessionId: "native-x" },
    ]);
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    await writeFile(
      path.join(queueDir, "pending-native-cleanups.json"),
      JSON.stringify({ version: 1, items: [item("already-queued")] }),
      "utf8",
    );
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    expect(store.list().map((entry) => entry.agentId)).toEqual(["already-queued"]);
  });

  test("a corrupt legacy ledger is skipped with a warning, not a crash", async () => {
    const dir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "ledger.json"), "{corrupt", "utf8");
    const warn = vi.fn();
    const store = createPendingNativeCleanupStore({ paseoHome: home, logger: { warn } });
    await store.load();
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  test("no legacy file means an empty queue and no queue file write", async () => {
    const store = createPendingNativeCleanupStore({ paseoHome: home });
    await store.load();
    expect(store.list()).toEqual([]);
    expect(harness.renames).toBe(0);
  });

  test("migrateLegacyLedgerEntries tolerates malformed documents", () => {
    expect(migrateLegacyLedgerEntries(null, "now")).toEqual([]);
    expect(migrateLegacyLedgerEntries({}, "now")).toEqual([]);
    expect(migrateLegacyLedgerEntries({ entries: "nope" }, "now")).toEqual([]);
    expect(
      migrateLegacyLedgerEntries(
        { entries: [{ agentId: "x", nativeSyncState: "pending_retry", nativeSessionId: "n" }] },
        "2026-11-07T00:00:00.000Z",
      ),
    ).toEqual([
      {
        agentId: "x",
        provider: "",
        nativeSessionId: "n",
        cwd: "",
        detectedAt: "2026-11-07T00:00:00.000Z",
        lastError: null,
      },
    ]);
  });
});

describe("corrupt queue file", () => {
  test("a corrupt queue is isolated to a timestamped backup, then starts empty (P2-B)", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    const original = path.join(queueDir, "pending-native-cleanups.json");
    await writeFile(original, "{corrupt", "utf8");
    const warn = vi.fn();
    const store = createPendingNativeCleanupStore({ paseoHome: home, logger: { warn } });
    await store.load();
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalled();

    // The corrupt original is preserved as a timestamped backup, never overwritten.
    const backups = (await readdir(queueDir)).filter((name) => /\.corrupt-.*\.json$/.test(name));
    expect(backups).toHaveLength(1);
    expect(await readFile(path.join(queueDir, backups[0]!), "utf8")).toBe("{corrupt");
    await expect(access(original)).rejects.toThrow();

    // A later mutation writes a fresh queue; the isolated backup stays intact.
    await store.add(item("newcomer"));
    const persisted = JSON.parse(await readFile(original, "utf8"));
    expect(persisted.items.map((entry: { agentId: string }) => entry.agentId)).toEqual(["newcomer"]);
    expect(await readFile(path.join(queueDir, backups[0]!), "utf8")).toBe("{corrupt");
  });

  test("an invalid-shape queue is isolated to a backup before starting empty", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    const original = path.join(queueDir, "pending-native-cleanups.json");
    await writeFile(original, JSON.stringify({ version: 1, items: "not-an-array" }), "utf8");
    const warn = vi.fn();
    const store = createPendingNativeCleanupStore({ paseoHome: home, logger: { warn } });
    await store.load();
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalled();
    const backups = (await readdir(queueDir)).filter((name) => /\.corrupt-.*\.json$/.test(name));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(queueDir, backups[0]!), "utf8")).items).toBe("not-an-array");
    await expect(access(original)).rejects.toThrow();
  });

  test("when isolation fails the corrupt original is never overwritten", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    const original = path.join(queueDir, "pending-native-cleanups.json");
    await writeFile(original, "{corrupt", "utf8");
    // Block the rename target: a directory at the exact backup path makes rename fail.
    const fixedNow = new Date("2026-12-10T00:00:00.000Z");
    const ts = fixedNow.toISOString().replace(/[:.]/g, "-");
    await mkdir(path.join(queueDir, `pending-native-cleanups.corrupt-${ts}.json`), { recursive: true });
    const warn = vi.fn();
    const store = createPendingNativeCleanupStore({
      paseoHome: home,
      logger: { warn },
      now: () => fixedNow,
    });
    await store.load();
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalled();
    // A mutation must NOT clobber the corrupt original that could not be isolated.
    await store.add(item("newcomer"));
    expect(await readFile(original, "utf8")).toBe("{corrupt");
  });

  test("invalid items are skipped while valid ones survive", async () => {
    const queueDir = path.join(home, "plugin-data", "archived-session-cleanup");
    await mkdir(queueDir, { recursive: true });
    await writeFile(
      path.join(queueDir, "pending-native-cleanups.json"),
      JSON.stringify({ version: 1, items: [item("good"), { agentId: "bad" }, null] }),
      "utf8",
    );
    const warn = vi.fn();
    const store = createPendingNativeCleanupStore({ paseoHome: home, logger: { warn } });
    await store.load();
    expect(store.list().map((entry) => entry.agentId)).toEqual(["good"]);
    expect(warn).toHaveBeenCalled();
  });
});