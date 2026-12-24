import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { claudeAdapter } from "../adapters/claude";
import type { PaseoAgentRecord, PaseoGateway, WorkspaceMembershipStatus } from "../paseo/gateway";
import {
  createPendingNativeCleanupStore,
  defaultPendingNativeCleanupPath,
  type PendingNativeCleanupItem,
  type PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import { createSessionObserver } from "../state/session-observer";
import { runConsistencyAudit, runConsistencyRepair, type AuditDependencies } from "./reconciler";

/**
 * ASC-01 (dispatch 207-D) adversarial worst-case regressions.
 *
 * A real pending queue on a temp directory, the real session observer, the real
 * reconciler audit/repair paths and the real Claude provider adapter (transcript
 * + sibling directory on disk) are driven through the exact resurrection race:
 *   1. an archived agent is externally deleted and enters the pending queue;
 *   2. the same agentId is revived as a live Paseo record;
 *   3. resurrection dequeue is still waiting behind an earlier delayed persist
 *      on the store's serial queue (or a persist failed and the stale on-disk
 *      item is restored by a store restart / recovery merge);
 *   4. layer 2 must hide the residual from cleanable/planned rows and layer 3
 *      must refuse the irreversible delete with a queued revocation + audit,
 *      leaving the revived record and its native transcript files untouched.
 */

const disk = vi.hoisted(() => ({
  holdPendingWrites: false,
  failPendingWrites: false,
  failPendingReads: false,
  gate: null as Promise<void> | null,
  signalEntered: null as (() => void) | null,
}));

const PENDING_TMP_RE = /pending-native-cleanups\.json\.[^.]+\.\d+\.tmp$/;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const isPendingTmp = (target: unknown): boolean =>
    typeof target === "string" && PENDING_TMP_RE.test(path.basename(target));
  const isPendingQueueFile = (target: unknown): boolean =>
    typeof target === "string" && path.basename(target) === "pending-native-cleanups.json";
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (isPendingTmp(args[0])) {
        if (disk.holdPendingWrites && disk.gate) {
          disk.signalEntered?.();
          await disk.gate;
        }
        if (disk.failPendingWrites) {
          throw Object.assign(new Error("EACCES: pending cleanup queue write denied"), {
            code: "EACCES",
          });
        }
      }
      return actual.writeFile(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (disk.failPendingReads && isPendingQueueFile(args[0])) {
        throw Object.assign(new Error("EBUSY: pending cleanup queue is locked"), { code: "EBUSY" });
      }
      return actual.readFile(...args);
    },
  };
});

const SESSION_ID = "5f0e7d3a-1111-4222-8333-944455556666";
const VICTIM = "revived-agent";
const ARCHIVED_AT = "2026-12-23T01:02:03.000Z";

interface Hold {
  entered: Promise<void>;
  release: () => void;
}

function holdPendingWrites(): Hold {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let signalEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  disk.holdPendingWrites = true;
  disk.gate = gate;
  disk.signalEntered = signalEntered;
  return {
    entered,
    release: () => {
      disk.holdPendingWrites = false;
      disk.gate = null;
      disk.signalEntered = null;
      releaseGate();
    },
  };
}

function record(agentId: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id: agentId,
    provider: "claude",
    cwd: "/tmp/resurrection-project",
    workspaceId: "ws-live",
    title: null,
    archivedAt: null,
    persistence: { provider: "claude", sessionId: SESSION_ID },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function residual(agentId: string, nativeSessionId = SESSION_ID): PendingNativeCleanupItem {
  return {
    agentId,
    provider: "claude",
    nativeSessionId,
    cwd: "/tmp/resurrection-project",
    detectedAt: "2026-12-23T00:00:00.000Z",
    lastError: null,
  };
}

let home: string;
let configDir: string;
let transcript: string;
let siblingDir: string;
let siblingFile: string;
let queuePath: string;
let store: PendingNativeCleanupStore;
let observerWarnings: unknown[][];
let observer: ReturnType<typeof createSessionObserver>;

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function nativeFilesIntact(): Promise<boolean> {
  try {
    await access(transcript);
    await access(siblingFile);
    return true;
  } catch {
    return false;
  }
}

async function readQueueIds(): Promise<string[]> {
  const raw = await readFile(queuePath, "utf8");
  return (JSON.parse(raw) as { items: Array<{ agentId: string }> }).items.map((entry) => entry.agentId);
}

function makeDeps(options: {
  pendingStore: PendingNativeCleanupStore;
  listLocalAgents: () => Promise<PaseoAgentRecord[]>;
  listAgents?: () => Promise<PaseoAgentRecord[]>;
}): AuditDependencies {
  const listAgents = vi.fn(options.listAgents ?? options.listLocalAgents);
  const listLocal = vi.fn(options.listLocalAgents);
  const gateway = {
    listAgents,
    listLocalAgents: listLocal,
    resolveWorkspaceStatuses: vi.fn(async (_paseo: PaseoApi, ids: readonly string[]) => {
      const statuses = new Map<string, WorkspaceMembershipStatus>();
      for (const id of ids) statuses.set(id, "active");
      return { statuses, warnings: [] as string[] };
    }),
    deleteAgent: vi.fn(),
    startObservation: vi.fn(() => () => Promise.resolve()),
    dispose: vi.fn(async () => {}),
  } as unknown as PaseoGateway;
  return {
    // Only the cross-host classifier touch is needed by the snapshot collector.
    paseo: {
      hosts: {
        list: vi.fn(async () => ({
          self: { serverId: "srv_local", label: "local" },
          hosts: [],
        })),
        client: vi.fn(async () => {
          throw new Error("no remote hosts in this fixture");
        }),
      },
    } as unknown as PaseoApi,
    gateway,
    pendingStore: options.pendingStore,
    adapters: [claudeAdapter],
    getAdapter: (provider) => (provider === "claude" ? claudeAdapter : null),
    paseoHome: home,
    home,
    env: { CLAUDE_CONFIG_DIR: configDir },
  };
}

beforeEach(async () => {
  disk.holdPendingWrites = false;
  disk.failPendingWrites = false;
  disk.failPendingReads = false;
  disk.gate = null;
  disk.signalEntered = null;
  home = await mkdtemp(path.join(tmpdir(), "paseo-asc01-resurrection-"));
  configDir = await mkdtemp(path.join(tmpdir(), "paseo-asc01-claude-"));
  transcript = path.join(configDir, "projects", "resurrection-project", `${SESSION_ID}.jsonl`);
  siblingDir = path.join(configDir, "projects", "resurrection-project", SESSION_ID);
  siblingFile = path.join(siblingDir, "subagents", "agent-1.jsonl");
  await mkdir(path.dirname(siblingFile), { recursive: true });
  await writeFile(transcript, '{"type":"summary"}\n', "utf8");
  await writeFile(siblingFile, "{}\n", "utf8");
  queuePath = defaultPendingNativeCleanupPath(home);
  observerWarnings = [];
  store = createPendingNativeCleanupStore({
    filePath: queuePath,
    paseoHome: home,
    logger: { warn: vi.fn() },
  });
  observer = createSessionObserver({
    pendingStore: store,
    logger: { warn: (...args: unknown[]) => observerWarnings.push(args) },
  });
  await store.load();
  // The archived historical record is observed as live-archived, then deleted
  // externally: the real observer enqueues its native residual (layer 1).
  observer.applySnapshot([record(VICTIM, { archivedAt: ARCHIVED_AT, status: "closed" })]);
  await observer.handleDeletion(VICTIM);
  expect(store.get(VICTIM)).toBeDefined();
  expect(await readQueueIds()).toEqual([VICTIM]);
  // A second residual lets an earlier persist stay in flight on the serial queue.
  await store.add(residual("other-agent", "another-native-session"));
});

afterEach(async () => {
  disk.holdPendingWrites = false;
  disk.failPendingWrites = false;
  disk.failPendingReads = false;
  disk.gate = null;
  disk.signalEntered = null;
  await rm(home, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
});

describe("ASC-01: native residual resurrection race (real queue + observer + reconciler + Claude adapter)", () => {
  test("layer 2 hides a revived same-agentId residual from audit and dry-run preview while dequeue is still queued", async () => {
    const hold = holdPendingWrites();
    const earlierPersist = store.setError("other-agent", "delayed persist ahead in the serial queue");
    await hold.entered;
    // Revival via a reconnect snapshot: same agentId is active again.
    const revived = record(VICTIM);
    observer.applySnapshot([revived]);
    // Dequeue is enqueued behind the delayed persist; the old entry is still visible.
    expect(store.get(VICTIM)).toBeDefined();

    try {
      const deps = makeDeps({ pendingStore: store, listLocalAgents: async () => [revived] });
      const audit = await runConsistencyAudit(deps);
      expect(audit.uncleanedNativeResiduals.map((item) => item.agentId)).not.toContain(VICTIM);
      // The genuinely dead "other-agent" residual is still reported normally.
      expect(audit.uncleanedNativeResiduals.map((item) => item.agentId)).toContain("other-agent");

      const preview = await runConsistencyRepair(
        { categories: ["uncleanedNativeResiduals"], dryRun: true },
        makeDeps({ pendingStore: store, listLocalAgents: async () => [revived] }),
      );
      expect(preview.results.some((result) => result.targetId === VICTIM)).toBe(false);
      expect(await nativeFilesIntact()).toBe(true);
    } finally {
      hold.release();
    }
    await earlierPersist;
    // reconcileResurrected is the awaitable settlement of the queued dequeue.
    await observer.reconcileResurrected();
    expect(store.get(VICTIM)).toBeUndefined();
    expect(await nativeFilesIntact()).toBe(true);
    expect(await readQueueIds()).not.toContain(VICTIM);
  });

  test("layer 3 refuses the irreversible delete when the same agentId revives mid-repair, revokes the queued entry and audits the refusal", async () => {
    const hold = holdPendingWrites();
    const earlierPersist = store.setError("other-agent", "delayed persist ahead in the serial queue");
    await hold.entered;

    const revived = record(VICTIM);
    const liveAgents: PaseoAgentRecord[] = [];
    let listReads = 0;
    const listLocalAgents = async (): Promise<PaseoAgentRecord[]> => {
      listReads += 1;
      if (listReads === 1) {
        // Entry snapshot: the historical archived record is gone and the
        // revival event has not been observed yet.
        return [];
      }
      // Revive between the entry snapshot and the pre-delete fresh full-list read.
      if (liveAgents.length === 0) {
        liveAgents.push(revived);
        observer.applySnapshot([revived]);
      }
      return [...liveAgents];
    };

    // Observe the real queue's remove calls: the first is the observer's
    // fire-and-forget resurrection dequeue (queued behind the delayed persist);
    // the second must be the reconciler's awaited revocation.
    const removeCalls: Array<{ agentId: string; pendingInMemory: boolean; transcriptExists: boolean }> = [];
    const realRemove = store.remove.bind(store);
    store.remove = async (agentId: string, expected?: PendingNativeCleanupItem): Promise<boolean> => {
      removeCalls.push({
        agentId,
        pendingInMemory: store.get(agentId) !== undefined,
        transcriptExists: existsSync(transcript),
      });
      return realRemove(agentId, expected);
    };

    const deps = makeDeps({
      pendingStore: store,
      listLocalAgents,
      listAgents: async () => [...liveAgents],
    });
    let repairPromise: ReturnType<typeof runConsistencyRepair>;
    try {
      repairPromise = runConsistencyRepair(
        {
          categories: ["uncleanedNativeResiduals"],
          dryRun: false,
          confirmTargetIds: [VICTIM],
        },
        deps,
      );
      // Both the vulnerable old flow and the fixed flow reach their second
      // queue operation while the delayed earlier persist still holds the queue.
      await waitFor(() => removeCalls.filter((call) => call.agentId === VICTIM).length >= 2);
    } finally {
      hold.release();
    }
    const report = await repairPromise!;
    await earlierPersist;

    const victimResults = report.results.filter((result) => result.targetId === VICTIM);
    expect(victimResults).toEqual([
      expect.objectContaining({
        status: "skipped",
        error: "Residual session was resurrected; refusing native delete",
      }),
    ]);
    // The native transcript + sibling directory are untouched and the revived
    // Paseo record is still present in the live list.
    expect(await nativeFilesIntact()).toBe(true);
    expect(existsSync(transcript)).toBe(true);
    expect(existsSync(siblingDir)).toBe(true);
    expect(liveAgents.map((agent) => agent.id)).toContain(VICTIM);

    // Audit records the refusal, never a deleted/repaired outcome.
    const entries = (await readFile(path.join(home, "plugin-data", "archived-session-cleanup", "audit-log.jsonl"), "utf8")
      .catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const victimAudit = entries.filter((entry) => entry.targetId === VICTIM);
    expect(victimAudit).toEqual([
      expect.objectContaining({
        category: "uncleanedNativeResiduals",
        status: "skipped",
        error: "Residual session was resurrected; refusing native delete",
        nativeSessionId: SESSION_ID,
      }),
    ]);
    // The revoked entry is removed from memory AND the on-disk queue.
    expect(store.get(VICTIM)).toBeUndefined();
    expect(await readQueueIds()).not.toContain(VICTIM);
    // At the moment the revocation was requested the entry was still queued in
    // memory (the slow dequeue had not run yet) and the native files existed.
    const victimRemoveCalls = removeCalls.filter((call) => call.agentId === VICTIM);
    expect(victimRemoveCalls.length).toBeGreaterThanOrEqual(2);
    expect(victimRemoveCalls[1]).toMatchObject({ pendingInMemory: true, transcriptExists: true });
  });

  test("a persist failure warns, rolls back the queued removal, and a restarted store that restores the stale on-disk item is still refused at layer 3", async () => {
    // Revival is already known to the observer; its dequeue hits a disk failure.
    const revived = record(VICTIM);
    observer.applySnapshot([revived]);
    disk.failPendingWrites = true;
    await observer.reconcileResurrected();
    disk.failPendingWrites = false;

    expect(observerWarnings.length).toBeGreaterThan(0);
    for (const args of observerWarnings) {
      expect(args.every((arg) => typeof arg === "string")).toBe(true);
    }
    expect(observerWarnings.map((args) => args.join(" ")).join("\n")).not.toContain(configDir);
    // The failed removal is retryable: memory still holds the item because disk does.
    expect(store.get(VICTIM)).toBeDefined();
    expect(await readQueueIds()).toContain(VICTIM);

    // Simulated restart: a fresh store on the same file reloads the stale item.
    const restarted = createPendingNativeCleanupStore({
      filePath: queuePath,
      paseoHome: home,
      logger: { warn: vi.fn() },
    });
    await restarted.load();
    expect(restarted.get(VICTIM)).toBeDefined();

    // Layer 2 with the revived record in the live list hides it from the audit.
    const audit = await runConsistencyAudit(
      makeDeps({ pendingStore: restarted, listLocalAgents: async () => [revived] }),
    );
    expect(audit.uncleanedNativeResiduals.map((item) => item.agentId)).not.toContain(VICTIM);

    // Layer 3 worst case: entry snapshot predates the revival, then the fresh
    // pre-delete read sees the revived same-agentId record. Even though the
    // stale entry was restored from disk, deleteNative is never called.
    let reads = 0;
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      makeDeps({
        pendingStore: restarted,
        listLocalAgents: async () => {
          reads += 1;
          return reads === 1 ? [] : [revived];
        },
      }),
    );

    expect(report.results.filter((result) => result.targetId === VICTIM)).toEqual([
      expect.objectContaining({
        status: "skipped",
        error: "Residual session was resurrected; refusing native delete",
      }),
    ]);
    expect(await nativeFilesIntact()).toBe(true);
    expect(restarted.get(VICTIM)).toBeUndefined();
    expect(await readQueueIds()).not.toContain(VICTIM);

    // A retry after the disk recovers is possible: no permanent tombstone is needed.
    await observer.reconcileResurrected();
    expect(store.get(VICTIM)).toBeUndefined();
  });

  test("a recovery merge after an unreadable queue restores the stale item, yet layer 3 still refuses and the revocation persists once readable", async () => {
    // Fresh store B over the already-persisted queue file, with reads blocked.
    disk.failPendingReads = true;
    const blocked = createPendingNativeCleanupStore({
      filePath: queuePath,
      paseoHome: home,
      logger: { warn: vi.fn() },
    });
    await blocked.load();
    expect(blocked.list()).toEqual([]); // nothing adopted while unreadable
    // The observer learns about the residual in memory while persistence is blocked.
    await blocked.add(residual(VICTIM));
    expect(blocked.get(VICTIM)).toBeDefined();
    const warnings: unknown[][] = [];
    const blockedObserver = createSessionObserver({
      pendingStore: blocked,
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });
    blockedObserver.applySnapshot([record(VICTIM)]);
    await blockedObserver.reconcileResurrected();
    // Removal could not be persisted: warn + rollback, still queued for retry.
    expect(warnings.length).toBeGreaterThan(0);
    expect(blocked.get(VICTIM)).toBeDefined();
    disk.failPendingReads = false;

    // Recovery merge: disk copy is read again and merged back into memory.
    await blocked.load();
    expect(blocked.get(VICTIM)).toBeDefined();
    expect(await readQueueIds()).toContain(VICTIM);

    const revived = record(VICTIM);
    let reads = 0;
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      makeDeps({
        pendingStore: blocked,
        listLocalAgents: async () => {
          reads += 1;
          return reads === 1 ? [] : [revived];
        },
      }),
    );
    expect(report.results.filter((result) => result.targetId === VICTIM)).toEqual([
      expect.objectContaining({
        status: "skipped",
        error: "Residual session was resurrected; refusing native delete",
      }),
    ]);
    expect(await nativeFilesIntact()).toBe(true);
    expect(blocked.get(VICTIM)).toBeUndefined();
    expect(await readQueueIds()).not.toContain(VICTIM);
  });

  test("Z2-211-03 observer adversarial: a delayed resurrection dequeue cannot swallow the newer generation written by a second external deletion", async () => {
    const oldDetectedAt = store.get(VICTIM)!.detectedAt;
    const hold = holdPendingWrites();
    const earlierPersist = store.setError("other-agent", "delayed persist ahead in the serial queue");
    await hold.entered;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const revived = record(VICTIM);
    // Resurrection of the old generation schedules its dequeue on the observer chain.
    observer.applySnapshot([revived]);
    // Before that stale dequeue can settle, the same agent id is externally deleted
    // again: handleDeletion writes a brand-new pending generation.
    const secondDeletion = observer.handleDeletion(VICTIM);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      hold.release();
    }
    await secondDeletion;
    await earlierPersist;
    await observer.flushResurrectionDequeues();

    const current = store.get(VICTIM);
    expect(current).toBeDefined();
    expect(current!.detectedAt).not.toBe(oldDetectedAt);
    expect(current!.nativeSessionId).toBe(SESSION_ID);
    expect(current!.lastError).toBeNull();
    expect(await readQueueIds()).toContain(VICTIM);
  });

  test("Z2-211-03 reconciler revocation: a stale resurrected verdict cannot revoke a newer generation queued while the guard was reading", async () => {
    const revived = record(VICTIM);
    const newGeneration: PendingNativeCleanupItem = {
      ...residual(VICTIM),
      detectedAt: "2026-12-23T00:00:05.000Z",
      lastError: null,
    };
    let reads = 0;
    let injected = false;
    const listLocalAgents = async (): Promise<PaseoAgentRecord[]> => {
      reads += 1;
      if (reads === 1) return [];
      if (!injected) {
        injected = true;
        await store.add(newGeneration);
      }
      return [revived];
    };
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      makeDeps({ pendingStore: store, listLocalAgents }),
    );
    expect(injected).toBe(true);
    expect(report.results.filter((result) => result.targetId === VICTIM)).toEqual([
      expect.objectContaining({
        status: "skipped",
        error: "Residual session was resurrected; refusing native delete",
      }),
    ]);
    expect(await nativeFilesIntact()).toBe(true);
    // The late revocation carried the old generation token and left the new residual queued.
    expect(store.get(VICTIM)).toEqual(newGeneration);
    expect(await readQueueIds()).toContain(VICTIM);
  });

  test("Z2-211-03 reconciler dequeue: a successful native cleanup cannot dequeue a newer same-id generation queued while deleteNative was in flight", async () => {
    const newGeneration: PendingNativeCleanupItem = {
      ...residual(VICTIM, "native-new-generation"),
      detectedAt: "2026-12-23T00:00:06.000Z",
      lastError: null,
    };
    const deps = makeDeps({ pendingStore: store, listLocalAgents: async () => [] });
    const baseGetAdapter = deps.getAdapter!;
    let injected = false;
    deps.getAdapter = (provider: string) => {
      const adapter = baseGetAdapter(provider);
      if (!adapter) return null;
      return {
        ...adapter,
        deleteNative: async (...args: Parameters<typeof adapter.deleteNative>) => {
          const result = await adapter.deleteNative(...args);
          if (!injected) {
            injected = true;
            await store.add(newGeneration);
          }
          return result;
        },
      };
    };
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      deps,
    );
    expect(injected).toBe(true);
    expect(report.results.filter((result) => result.targetId === VICTIM)).toEqual([
      expect.objectContaining({ status: "repaired" }),
    ]);
    // Old-generation cleanup succeeded for its own native session; the freshly queued
    // second generation stays in memory and on disk for its own cleanup pass.
    expect(store.get(VICTIM)).toEqual(newGeneration);
    expect(await readQueueIds()).toContain(VICTIM);
  });
});
