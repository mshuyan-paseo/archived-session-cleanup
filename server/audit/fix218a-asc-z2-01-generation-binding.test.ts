/**
 * Dispatch 218-A / ASC-Z2-01 adversarial regressions.
 *
 * The hard-delete of an uncleaned native residual must stay bound to the exact queue
 * generation (provider + nativeSessionId + detectedAt, plus the store's opaque token) that the
 * audit snapshot / dry-run preview / user confirmation described. A same-id newer generation B
 * must never be deleted, dequeued or have its lastError overwritten by work belonging to A.
 */
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { claudeAdapter } from "../adapters/claude";
import type { PaseoAgentRecord, PaseoGateway, WorkspaceMembershipStatus } from "../paseo/gateway";
import {
  createPendingNativeCleanupStore,
  type PendingNativeCleanupItem,
  type PendingNativeCleanupStore,
} from "../state/pending-native-cleanup-store";
import {
  runConsistencyRepair,
  type AuditDependencies,
} from "./reconciler";

const RESIDUAL_GENERATION_CHANGED_ERROR = "残留条目已换代，请重新预览后再确认删除";
const VICTIM = "reuse-id-agent";
const T1 = "2026-12-24T01:00:00.000Z";
const T2 = "2026-12-24T02:00:00.000Z";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

let home: string;
let configDir: string;
let store: PendingNativeCleanupStore;

function residual(agentId: string, nativeSessionId: string, detectedAt: string): PendingNativeCleanupItem {
  return {
    agentId,
    provider: "claude",
    nativeSessionId,
    cwd: "/tmp/generation-project",
    detectedAt,
    lastError: null,
  };
}

async function writeClaudeSession(sessionId: string): Promise<{ transcript: string; sibling: string }> {
  const projectDir = path.join(configDir, "projects", "generation-project");
  await mkdir(path.join(projectDir, sessionId, "subagents"), { recursive: true });
  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  const sibling = path.join(projectDir, sessionId);
  await writeFile(transcript, '{"type":"summary"}\n', "utf8");
  await writeFile(path.join(sibling, "subagents", "agent.jsonl"), "{}\n", "utf8");
  return { transcript, sibling };
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function wrapStore(
  real: PendingNativeCleanupStore,
  overrides: Partial<PendingNativeCleanupStore> = {},
): PendingNativeCleanupStore {
  return {
    filePath: real.filePath,
    load: () => real.load(),
    list: () => real.list(),
    get: (agentId) => real.get(agentId),
    add: (item) => real.add(item),
    remove: (agentId, expected) => real.remove(agentId, expected),
    setError: (agentId, lastError, expected) => real.setError(agentId, lastError, expected),
    ...overrides,
  };
}

function makeDeps(options: {
  pendingStore: PendingNativeCleanupStore;
  listLocalAgents?: () => Promise<PaseoAgentRecord[]>;
  getAdapter?: AuditDependencies["getAdapter"];
}): AuditDependencies {
  const listAgents = vi.fn(options.listLocalAgents ?? (async () => []));
  const listLocal = vi.fn(options.listLocalAgents ?? (async () => []));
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
    paseo: {
      hosts: {
        list: vi.fn(async () => ({ self: { serverId: "srv_local", label: "local" }, hosts: [] })),
        client: vi.fn(async () => {
          throw new Error("no remote hosts in this fixture");
        }),
      },
    } as unknown as PaseoApi,
    gateway,
    pendingStore: options.pendingStore,
    adapters: [claudeAdapter],
    getAdapter: options.getAdapter ?? ((provider) => (provider === "claude" ? claudeAdapter : null)),
    paseoHome: home,
    home,
    env: { CLAUDE_CONFIG_DIR: configDir },
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-asc-218a-home-"));
  configDir = await mkdtemp(path.join(tmpdir(), "paseo-asc-218a-claude-"));
  store = createPendingNativeCleanupStore({
    filePath: path.join(home, "pending-native-cleanups.json"),
    paseoHome: home,
    logger: { warn: vi.fn() },
  });
  await store.load();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
});

describe("ASC-Z2-01: residual hard delete is bound to the confirmed generation", () => {
  test("audit snapshot A vs current queue entry B: deletion is refused with re-preview prompt and B stays queued intact", async () => {
    const B = residual(VICTIM, S2, T2);
    const A: PendingNativeCleanupItem = { ...residual(VICTIM, S1, T1) };
    await store.add(B);
    const filesB = await writeClaudeSession(S2);
    const deleteNative = vi.fn(async (...args: Parameters<typeof claudeAdapter.deleteNative>) => {
      return claudeAdapter.deleteNative(...args);
    });
    const adapter = { ...claudeAdapter, deleteNative };
    // Adversarial store: the snapshot list() still describes generation A (what the preview /
    // audit saw), while get() returns the newer generation B that is really queued now.
    const snapshotStore = wrapStore(store, { list: () => [{ ...A }] });
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      makeDeps({ pendingStore: snapshotStore, getAdapter: (provider) => (provider === "claude" ? adapter : null) }),
    );
    expect(report.results).toEqual([
      expect.objectContaining({
        targetId: VICTIM,
        status: "skipped",
        error: RESIDUAL_GENERATION_CHANGED_ERROR,
      }),
    ]);
    expect(RESIDUAL_GENERATION_CHANGED_ERROR).toContain("重新预览");
    expect(deleteNative).not.toHaveBeenCalled();
    expect(await exists(filesB.transcript)).toBe(true);
    expect(await exists(path.join(filesB.sibling, "subagents", "agent.jsonl"))).toBe(true);
    expect(store.get(VICTIM)).toEqual(B);
  });

  test("preview fingerprint A vs current generation B: confirmation is refused, B is untouched; confirming B's own fingerprint succeeds", async () => {
    const B = residual(VICTIM, S2, T2);
    await store.add(B);
    const filesB = await writeClaudeSession(S2);
    const deleteNative = vi.fn(async (...args: Parameters<typeof claudeAdapter.deleteNative>) => {
      return claudeAdapter.deleteNative(...args);
    });
    const adapter = { ...claudeAdapter, deleteNative };
    const deps = makeDeps({ pendingStore: store, getAdapter: (provider) => (provider === "claude" ? adapter : null) });
    const previewFingerprintA = { agentId: VICTIM, provider: "claude", nativeSessionId: S1, detectedAt: T1 };
    const refused = await runConsistencyRepair(
      {
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: [VICTIM],
        confirmResidualGenerations: [previewFingerprintA],
      },
      deps,
    );
    expect(refused.results).toEqual([
      expect.objectContaining({ targetId: VICTIM, status: "skipped", error: RESIDUAL_GENERATION_CHANGED_ERROR }),
    ]);
    expect(deleteNative).not.toHaveBeenCalled();
    expect(await exists(filesB.transcript)).toBe(true);
    expect(store.get(VICTIM)).toEqual(B);

    // The dry-run preview exposes the live fingerprints so the client can send B's own one.
    const preview = await runConsistencyRepair({ categories: ["uncleanedNativeResiduals"], dryRun: true }, deps);
    expect(preview.results).toEqual([
      expect.objectContaining({ targetId: VICTIM, status: "planned" }),
    ]);
    expect(preview.residualGenerations).toEqual([
      { agentId: VICTIM, provider: "claude", nativeSessionId: S2, detectedAt: T2 },
    ]);

    const accepted = await runConsistencyRepair(
      {
        categories: ["uncleanedNativeResiduals"],
        dryRun: false,
        confirmTargetIds: [VICTIM],
        confirmResidualGenerations: preview.residualGenerations!,
      },
      deps,
    );
    expect(accepted.results).toEqual([expect.objectContaining({ targetId: VICTIM, status: "repaired" })]);
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(await exists(filesB.transcript)).toBe(false);
    expect(store.get(VICTIM)).toBeUndefined();
  });

  test("generation changes while the pre-delete live guard awaits: post-await recheck refuses before deleteNative", async () => {
    const A = residual(VICTIM, S1, T1);
    const B = residual(VICTIM, S2, T2);
    await store.add(A);
    const filesA = await writeClaudeSession(S1);
    const filesB = await writeClaudeSession(S2);
    let reads = 0;
    let swapped = false;
    const listLocalAgents = async (): Promise<PaseoAgentRecord[]> => {
      reads += 1;
      if (reads >= 2 && !swapped) {
        swapped = true;
        await store.add(B);
      }
      return [];
    };
    const deleteNative = vi.fn(async (...args: Parameters<typeof claudeAdapter.deleteNative>) => {
      return claudeAdapter.deleteNative(...args);
    });
    const adapter = { ...claudeAdapter, deleteNative };
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      makeDeps({ pendingStore: store, listLocalAgents, getAdapter: (provider) => (provider === "claude" ? adapter : null) }),
    );
    expect(swapped).toBe(true);
    expect(report.results).toEqual([
      expect.objectContaining({ targetId: VICTIM, status: "skipped", error: RESIDUAL_GENERATION_CHANGED_ERROR }),
    ]);
    expect(deleteNative).not.toHaveBeenCalled();
    expect(await exists(filesA.transcript)).toBe(true);
    expect(await exists(filesB.transcript)).toBe(true);
    expect(store.get(VICTIM)).toEqual(B);
  });

  test("setError is generation-conditional: a delayed failure of A never overwrites newer generation B's lastError", async () => {
    const A = residual(VICTIM, S1, T1);
    const B: PendingNativeCleanupItem = { ...residual(VICTIM, S2, T2), lastError: "B has its own error" };
    await store.add(A);
    const deleteNative = vi.fn(async (..._args: Parameters<typeof claudeAdapter.deleteNative>) => {
      // A's delete fails, but meanwhile a newer same-id generation replaced the queue entry.
      await store.add(B);
      throw new Error("EPERM: locked native transcript");
    });
    const adapter = { ...claudeAdapter, deleteNative };
    const report = await runConsistencyRepair(
      { categories: ["uncleanedNativeResiduals"], dryRun: false, confirmTargetIds: [VICTIM] },
      makeDeps({ pendingStore: store, getAdapter: (provider) => (provider === "claude" ? adapter : null) }),
    );
    expect(deleteNative).toHaveBeenCalledTimes(1);
    expect(report.results).toEqual([expect.objectContaining({ targetId: VICTIM, status: "failed" })]);
    expect(store.get(VICTIM)).toEqual(B);
    expect(store.get(VICTIM)?.lastError).toBe("B has its own error");

    // Direct store contract: expected=old generation is a no-op; expected=current updates.
    const capturedB = store.get(VICTIM)!;
    const staleA = { ...A };
    await store.setError(VICTIM, "stale A error", staleA);
    expect(store.get(VICTIM)?.lastError).toBe("B has its own error");
    await store.setError(VICTIM, "fresh B error", capturedB);
    expect(store.get(VICTIM)?.lastError).toBe("fresh B error");
  });
});
