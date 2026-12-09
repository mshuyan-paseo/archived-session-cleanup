import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import {
  createLedgerStore,
  defaultLedgerPath,
  type LedgerRecordInput,
} from "./store";

/** Build a valid on-disk agent record; optional fields are omitted unless given. */
function makeRecord(id: string, overrides: Partial<ArchivedAgentRecord> = {}): ArchivedAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "/workspace/project",
    archivedAt: null,
    ...overrides,
  };
}

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

describe("defaultLedgerPath", () => {
  test("joins plugin-data path under the injected paseoHome", () => {
    const home = path.join(tmpdir(), "fake-paseo-home");
    expect(defaultLedgerPath(home)).toBe(
      path.join(home, "plugin-data", "archived-session-cleanup", "ledger.json"),
    );
  });
});

describe("upsertFromRecord", () => {
  test("creates entry: unwraps plugin sessionId, extracts parents from labels", async () => {
    const dir = await makeTempDir("paseo-ledger-upsert-");
    try {
      const store = createLedgerStore({
        filePath: path.join(dir, "ledger.json"),
        paseoHome: dir,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      await store.load();

      const created = await store.upsertFromRecord(
        makeRecord("agent-1", {
          provider: "dsh",
          archivedAt: "2025-12-01T00:00:00.000Z",
          workspaceId: "ws-1",
          labels: {
            "paseo.parent-agent-id": "parent-a",
            "paseo.parent-server-id": "server-1",
          },
          persistence: {
            provider: "dsh",
            sessionId: 'plugin:{"version":1,"data":{"sessionId":"uuid"}}',
          },
        }),
      );

      expect(created.nativeSessionId).toBe("uuid");
      expect(created.parentAgentId).toBe("parent-a");
      expect(created.parentServerId).toBe("server-1");
      expect(created.workspaceId).toBe("ws-1");
      expect(created.archivedAt).toBe("2025-12-01T00:00:00.000Z");
      expect(created.nativeSyncState).toBe("active");
      expect(created.retryCount).toBe(0);
      expect(created.deletedAt).toBeNull();
      expect(created.lastError).toBeNull();
      expect(created.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("update preserves sync progress and overwrites record fields", async () => {
    const dir = await makeTempDir("paseo-ledger-update-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "ledger.json"), paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("agent-1", {
          provider: "dsh",
          labels: { "paseo.parent-agent-id": "parent-a", "paseo.parent-server-id": "server-1" },
          persistence: { provider: "dsh", sessionId: "native-1" },
        }),
      );
      await store.patch("agent-1", {
        nativeSyncState: "pending_retry",
        retryCount: 3,
        lastError: "boom",
      });

      const updated = await store.upsertFromRecord(
        makeRecord("agent-1", {
          provider: "dsh",
          cwd: "/new",
          archivedAt: "2025-12-02T00:00:00.000Z",
          persistence: { provider: "dsh", sessionId: "plain-id" },
          // labels present but parent-server-id key missing -> null.
          labels: { "paseo.parent-agent-id": "parent-b" },
        }),
      );

      expect(updated.nativeSyncState).toBe("pending_retry");
      expect(updated.retryCount).toBe(3);
      expect(updated.lastError).toBe("boom");
      expect(updated.deletedAt).toBeNull();
      expect(updated.cwd).toBe("/new");
      expect(updated.nativeSessionId).toBe("plain-id");
      expect(updated.archivedAt).toBe("2025-12-02T00:00:00.000Z");
      expect(updated.parentAgentId).toBe("parent-b");
      expect(updated.parentServerId).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("partial hook record preserves nativeSessionId and parent links", async () => {
    const dir = await makeTempDir("paseo-ledger-partial-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "ledger.json"), paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("agent-1", {
          provider: "dsh",
          archivedAt: "2025-12-01T00:00:00.000Z",
          workspaceId: "ws-1",
          labels: {
            "paseo.parent-agent-id": "parent-a",
            "paseo.parent-server-id": "server-1",
          },
          persistence: {
            provider: "dsh",
            sessionId: 'plugin:{"version":1,"data":{"sessionId":"native-1"}}',
          },
        }),
      );

      // Hook payload: no persistence / runtimeInfo / labels.
      const partial = makeRecord("agent-1", {
        provider: "dsh",
        cwd: "/workspace/project",
        archivedAt: "2025-12-01T00:00:00.000Z",
        workspaceId: "ws-1",
      });
      const updated = await store.upsertFromRecord(partial);
      expect(updated.nativeSessionId).toBe("native-1");
      expect(updated.parentAgentId).toBe("parent-a");
      expect(updated.parentServerId).toBe("server-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("direct parentAgentId string wins over labels", async () => {
    const dir = await makeTempDir("paseo-ledger-direct-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "ledger.json"), paseoHome: dir });
      await store.load();
      const input: LedgerRecordInput = {
        ...makeRecord("agent-1", {
          labels: { "paseo.parent-agent-id": "label-parent", "paseo.parent-server-id": "label-server" },
        }),
        parentAgentId: "direct-parent",
        parentServerId: "direct-server",
      };
      const entry = await store.upsertFromRecord(input);
      expect(entry.parentAgentId).toBe("direct-parent");
      expect(entry.parentServerId).toBe("direct-server");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("serial writes and atomic persistence", () => {
  test("10 concurrent upserts all survive reload; no temp residue", async () => {
    const dir = await makeTempDir("paseo-ledger-concurrent-");
    try {
      const filePath = path.join(dir, "ledger.json");
      const store = createLedgerStore({ filePath, paseoHome: dir });
      await store.load();

      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.upsertFromRecord(
            makeRecord(`agent-${i}`, {
              persistence: { provider: "codex", sessionId: `ses-${i}` },
            }),
          ),
        ),
      );

      const fresh = createLedgerStore({ filePath, paseoHome: dir });
      await fresh.load();
      expect(fresh.entries()).toHaveLength(10);
      for (let i = 0; i < 10; i += 1) {
        expect(fresh.get(`agent-${i}`)?.nativeSessionId).toBe(`ses-${i}`);
      }

      const files = await readdir(dir);
      expect(files).toContain("ledger.json");
      expect(files.filter((file) => file.endsWith(".tmp"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("patch", () => {
  test("updates allowed fields, persists, and returns undefined for missing entry", async () => {
    const dir = await makeTempDir("paseo-ledger-patch-");
    try {
      const filePath = path.join(dir, "ledger.json");
      const store = createLedgerStore({ filePath, paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(makeRecord("agent-1"));

      const patched = await store.patch("agent-1", {
        nativeSyncState: "hard_deleted",
        retryCount: 2,
        lastError: "err",
        deletedAt: "2026-01-02T00:00:00.000Z",
      });
      expect(patched?.nativeSyncState).toBe("hard_deleted");
      expect(patched?.retryCount).toBe(2);
      expect(patched?.lastError).toBe("err");
      expect(patched?.deletedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(patched?.updatedAt).toBeTruthy();

      expect(await store.patch("missing", { retryCount: 1 })).toBeUndefined();

      const fresh = createLedgerStore({ filePath, paseoHome: dir });
      await fresh.load();
      expect(fresh.get("agent-1")?.nativeSyncState).toBe("hard_deleted");
      expect(fresh.get("agent-1")?.retryCount).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("syncFromDisk", () => {
  test("reads disk fixtures, caches workspaces, and never marks vanished records deleted (P2)", async () => {
    const home = await makeTempDir("paseo-ledger-sync-");
    try {
      const agentsDir = path.join(home, "agents", "ws-1");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        path.join(agentsDir, "a.json"),
        JSON.stringify({
          id: "agent-a",
          provider: "dsh",
          cwd: "/w",
          archivedAt: "2025-12-01T00:00:00.000Z",
          workspaceId: "ws-1",
          labels: { "paseo.parent-agent-id": "p1" },
          persistence: {
            provider: "dsh",
            sessionId: 'plugin:{"version":1,"data":{"sessionId":"native-a"}}',
          },
        }),
        "utf8",
      );
      await mkdir(path.join(home, "projects"), { recursive: true });
      await writeFile(
        path.join(home, "projects", "workspaces.json"),
        JSON.stringify([
          { workspaceId: "ws-1", archivedAt: "2025-12-01T00:00:00.000Z", background: false, metadata: {} },
          { workspaceId: "ws-2", archivedAt: null, background: true, metadata: null },
        ]),
        "utf8",
      );

      const store = createLedgerStore({ filePath: path.join(home, "ledger.json"), paseoHome: home });
      await store.load();

      const first = await store.syncFromDisk();
      expect(first.added).toBe(1);
      expect(first.updated).toBe(0);
      expect(first.removed).toBe(0);
      expect(store.get("agent-a")?.nativeSessionId).toBe("native-a");
      expect(store.get("agent-a")?.parentAgentId).toBe("p1");
      expect(store.workspaces()).toHaveLength(2);
      expect(store.getWorkspace("ws-1")?.archivedAt).toBe("2025-12-01T00:00:00.000Z");
      expect(store.getWorkspace("ws-2")?.background).toBe(true);

      // Remove the agent record, then sync again: disk disappearance is NOT
      // deletion evidence; the entry must stay untouched (P2).
      await rm(path.join(agentsDir, "a.json"));
      const second = await store.syncFromDisk();
      expect(second.added).toBe(0);
      expect(second.updated).toBe(0);
      expect(second.removed).toBe(0);
      expect(store.get("agent-a")?.deletedAt).toBeNull();
      expect(store.get("agent-a")?.nativeSyncState).toBe("active");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a corrupt single file is skipped with a warning and never marks entries deleted (P2)", async () => {
    const home = await makeTempDir("paseo-ledger-corrupt-file-");
    try {
      const agentsDir = path.join(home, "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        path.join(agentsDir, "good.json"),
        JSON.stringify({ id: "agent-good", provider: "codex", cwd: "/w", archivedAt: null }),
        "utf8",
      );
      await writeFile(path.join(agentsDir, "bad.json"), "{corrupt json", "utf8");

      const store = createLedgerStore({ filePath: path.join(home, "ledger.json"), paseoHome: home });
      await store.load();
      // Pre-existing ledger knowledge about the agent whose file is corrupt.
      await store.upsertFromRecord(makeRecord("agent-bad", { persistence: { provider: "codex", sessionId: "s-bad" } }));

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const result = await store.syncFromDisk();
      expect(result.added).toBe(1);
      expect(result.removed).toBe(0);
      expect(store.get("agent-good")).toBeTruthy();
      expect(store.get("agent-bad")?.deletedAt).toBeNull();
      expect(store.get("agent-bad")?.nativeSessionId).toBe("s-bad");
      expect(warn.mock.calls.some((call) => String(call[0]).includes("unreadable agent record"))).toBe(true);
      warn.mockRestore();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a missing agents directory keeps every ledger entry and warns (P2)", async () => {
    const home = await makeTempDir("paseo-ledger-missing-dir-");
    try {
      const store = createLedgerStore({ filePath: path.join(home, "ledger.json"), paseoHome: home });
      await store.load();
      await store.upsertFromRecord(makeRecord("agent-1", { persistence: { provider: "codex", sessionId: "s1" } }));

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const result = await store.syncFromDisk();
      expect(result).toEqual({ added: 0, updated: 0, removed: 0 });
      expect(store.get("agent-1")?.deletedAt).toBeNull();
      expect(store.get("agent-1")?.nativeSessionId).toBe("s1");
      expect(warn.mock.calls.some((call) => String(call[0]).includes("agents directory missing"))).toBe(true);
      warn.mockRestore();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("an empty agents directory keeps every ledger entry (P2)", async () => {
    const home = await makeTempDir("paseo-ledger-empty-dir-");
    try {
      await mkdir(path.join(home, "agents"), { recursive: true });
      const store = createLedgerStore({ filePath: path.join(home, "ledger.json"), paseoHome: home });
      await store.load();
      await store.upsertFromRecord(makeRecord("agent-1"));
      const result = await store.syncFromDisk();
      expect(result.removed).toBe(0);
      expect(store.get("agent-1")?.deletedAt).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("diagnostics reader skip counts warn and preserve entries (P2)", async () => {
    const dir = await makeTempDir("paseo-ledger-diag-");
    try {
      const store = createLedgerStore({
        filePath: path.join(dir, "ledger.json"),
        paseoHome: dir,
        readAgentRecordsWithDiagnostics: async () => ({
          records: [],
          directoryMissing: false,
          unreadableFiles: [path.join(dir, "agents", "x.json")],
          skippedCount: 1,
        }),
      });
      await store.load();
      await store.upsertFromRecord(makeRecord("agent-1"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const result = await store.syncFromDisk();
      expect(result.removed).toBe(0);
      expect(store.get("agent-1")?.deletedAt).toBeNull();
      expect(warn.mock.calls.some((call) => String(call[0]).includes("Skipped 1 unreadable"))).toBe(true);
      warn.mockRestore();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("read failure rejects without corrupting the existing ledger", async () => {
    const dir = await makeTempDir("paseo-ledger-sync-fail-");
    try {
      const filePath = path.join(dir, "ledger.json");
      const store = createLedgerStore({
        filePath,
        paseoHome: dir,
        readAgentRecords: async () => {
          throw new Error("disk read failed");
        },
      });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("agent-1", { persistence: { provider: "codex", sessionId: "s1" } }),
      );
      const before = store.entries();

      await expect(store.syncFromDisk()).rejects.toThrow("disk read failed");
      expect(store.entries()).toEqual(before);

      const fresh = createLedgerStore({ filePath, paseoHome: dir });
      await fresh.load();
      expect(fresh.get("agent-1")?.nativeSessionId).toBe("s1");
      expect(fresh.get("agent-1")?.deletedAt).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deletedAt resurrection", () => {
  test("upsertFromRecord resurrects a record explicitly marked deleted", async () => {
    const home = await makeTempDir("paseo-ledger-resurrect-");
    try {
      const store = createLedgerStore({ filePath: path.join(home, "ledger.json"), paseoHome: home });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("agent-a", { persistence: { provider: "codex", sessionId: "native-a" } }),
      );
      // Only an explicit cleanup RPC / agent_deleted event writes deletedAt.
      await store.patch("agent-a", {
        deletedAt: "2026-01-02T00:00:00.000Z",
        nativeSyncState: "pending_retry",
      });
      expect(store.get("agent-a")?.deletedAt).not.toBeNull();

      // A live record for the same id arrives via upsert -> resurrection.
      const resurrected = await store.upsertFromRecord(
        makeRecord("agent-a", { persistence: { provider: "codex", sessionId: "native-a" } }),
      );
      expect(resurrected.deletedAt).toBeNull();
      expect(store.get("agent-a")?.deletedAt).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("syncFromDisk keeps entries through disappearance and reappearance (P2)", async () => {
    const home = await makeTempDir("paseo-ledger-resync-");
    try {
      const agentsDir = path.join(home, "agents", "ws-1");
      await mkdir(agentsDir, { recursive: true });
      const agentFile = path.join(agentsDir, "a.json");
      const recordJson = JSON.stringify({
        id: "agent-a",
        provider: "codex",
        cwd: "/w",
        archivedAt: null,
        persistence: { provider: "codex", sessionId: "native-a" },
      });
      await writeFile(agentFile, recordJson, "utf8");

      const store = createLedgerStore({ filePath: path.join(home, "ledger.json"), paseoHome: home });
      await store.load();
      await store.syncFromDisk();
      await rm(agentFile);
      await store.syncFromDisk();
      // Disappearance alone never sets deletedAt.
      expect(store.get("agent-a")?.deletedAt).toBeNull();

      // Record reappears on disk -> next sync keeps it live.
      await writeFile(agentFile, recordJson, "utf8");
      const third = await store.syncFromDisk();
      expect(third.removed).toBe(0);
      expect(store.get("agent-a")?.deletedAt).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("isNativeSessionShared", () => {
  test("respects provider, deletion, and self-exclusion", async () => {
    const dir = await makeTempDir("paseo-ledger-shared-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "ledger.json"), paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("a1", { provider: "codex", persistence: { provider: "codex", sessionId: "shared" } }),
      );
      await store.upsertFromRecord(
        makeRecord("a2", { provider: "codex", persistence: { provider: "codex", sessionId: "shared" } }),
      );

      expect(store.isNativeSessionShared("codex", "shared", "a1")).toBe(true);
      expect(store.isNativeSessionShared("codex", "shared", "a2")).toBe(true);

      // Deleted entries do not count as sharing.
      await store.patch("a2", { deletedAt: "2026-01-01T00:00:00.000Z" });
      expect(store.isNativeSessionShared("codex", "shared", "a1")).toBe(false);

      // A different provider with the same id is not shared.
      await store.upsertFromRecord(
        makeRecord("a3", { provider: "opencode", persistence: { provider: "opencode", sessionId: "shared" } }),
      );
      expect(store.isNativeSessionShared("codex", "shared", "a1")).toBe(false);
      expect(store.isNativeSessionShared("opencode", "shared", "a3")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("provider aliases share one native namespace (dsh/dsh-managed, antigravity/antigravity-forms)", async () => {
    const dir = await makeTempDir("paseo-ledger-family-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "ledger.json"), paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("d1", { provider: "dsh", persistence: { provider: "dsh", sessionId: "native-x" } }),
      );
      await store.upsertFromRecord(
        makeRecord("d2", { provider: "dsh-managed", persistence: { provider: "dsh-managed", sessionId: "native-x" } }),
      );
      await store.upsertFromRecord(
        makeRecord("g1", { provider: "antigravity", persistence: { provider: "antigravity", sessionId: "native-y" } }),
      );
      await store.upsertFromRecord(
        makeRecord("g2", { provider: "antigravity-forms", persistence: { provider: "antigravity-forms", sessionId: "native-y" } }),
      );

      expect(store.isNativeSessionShared("dsh", "native-x", "d1")).toBe(true);
      expect(store.isNativeSessionShared("dsh-managed", "native-x", "d2")).toBe(true);
      expect(store.isNativeSessionShared("antigravity", "native-y", "g1")).toBe(true);
      expect(store.isNativeSessionShared("antigravity-forms", "native-y", "g2")).toBe(true);
      // Cross-family ids never share.
      expect(store.isNativeSessionShared("dsh", "native-y", "d1")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("load", () => {
  test("missing file yields an empty snapshot without throwing", async () => {
    const dir = await makeTempDir("paseo-ledger-missing-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "absent.json"), paseoHome: dir });
      await expect(store.load()).resolves.toBeUndefined();
      expect(store.entries()).toHaveLength(0);
      expect(store.workspaces()).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("corrupt JSON warns and yields an empty snapshot without throwing", async () => {
    const dir = await makeTempDir("paseo-ledger-corrupt-");
    try {
      const filePath = path.join(dir, "ledger.json");
      await writeFile(filePath, "{not valid json", "utf8");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const store = createLedgerStore({ filePath, paseoHome: dir });
      await expect(store.load()).resolves.toBeUndefined();
      expect(store.entries()).toHaveLength(0);
      expect(store.workspaces()).toHaveLength(0);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("activeNativeSessionIds", () => {
  test("excludes deleted entries and entries without a native id", async () => {
    const dir = await makeTempDir("paseo-ledger-active-");
    try {
      const store = createLedgerStore({ filePath: path.join(dir, "ledger.json"), paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("a1", { persistence: { provider: "codex", sessionId: "s1" } }),
      );
      await store.upsertFromRecord(
        makeRecord("a2", { persistence: { provider: "codex", sessionId: "s2" } }),
      );
      await store.upsertFromRecord(makeRecord("a3")); // no native id
      await store.patch("a2", { deletedAt: "2026-01-01T00:00:00.000Z" });

      const ids = store.activeNativeSessionIds();
      expect(ids.has("s1")).toBe(true);
      expect(ids.has("s2")).toBe(false);
      expect(ids.size).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("persistence format", () => {
  test("writes a versioned snapshot that a fresh store can reload", async () => {
    const dir = await makeTempDir("paseo-ledger-format-");
    try {
      const filePath = path.join(dir, "ledger.json");
      const store = createLedgerStore({ filePath, paseoHome: dir });
      await store.load();
      await store.upsertFromRecord(
        makeRecord("agent-1", { persistence: { provider: "codex", sessionId: "s1" } }),
      );
      const raw = JSON.parse(await readFile(filePath, "utf8"));
      expect(raw.version).toBe(1);
      expect(Array.isArray(raw.entries)).toBe(true);
      expect(Array.isArray(raw.workspaces)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});