/**
 * R137 r3 (red-first end-to-end reproduction of the last production bug):
 *
 * Real `cleanupArchivedSessions` → real `archived-cleanup-intent.json` →
 * restart `loadRecovery()` → real `reconcileArchivedCleanupIntent()`.
 *
 * DSH / Antigravity records with `persistence:null` but a runtime-only
 * `runtimeInfo.sessionId` never reach native purge in the engine
 * (`toEngineArchivedRecord` normalizes persistence to null). The journal must
 * therefore use the same persistence authority as the engine:
 * `hasNativePersistence:false`, `nativeSessionId:null`. A restarted read-only
 * reconciliation must classify `no_native_persistence`, call zero adapter
 * inspections and never claim the native data was permanently deleted.
 *
 * Legacy r1 intents without `hasNativePersistence` are also covered: when the
 * live Paseo record exists with `persistence:null`, the legacy runtime-only
 * journal id is not trusted either (zero inspect, no partial_deletion).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { cleanupArchivedSessions } from "../service";
import {
  createArchivedCleanupIntentJournal,
  defaultArchivedCleanupIntentPath,
  type ArchivedCleanupIntent,
} from "./archived-intent";
import { reconcileArchivedCleanupIntent, toEngineArchivedRecord } from "./runtime";
import type { NativeInspection, ProviderLifecycleAdapter } from "./types";

const RUNTIME_ONLY_ID = "runtime-only-session-id";
const temps: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc-r137-r3-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function runtimeOnlyRecord(
  id: string,
  provider: "dsh" | "antigravity",
): PaseoAgentRecord {
  return {
    id,
    provider,
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: "2026-12-20T00:00:00.000Z",
    // The engine's only native-persistence authority sees null here.
    persistence: null,
    // DSH/Antigravity's generic extractor falls back to this runtime-only id;
    // it must never be recorded as persisted native data.
    runtimeInfo: { provider, sessionId: RUNTIME_ONLY_ID },
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

function adapterDouble(inspection: NativeInspection = { verdict: "clean" }) {
  const inspect = vi.fn(async (_target: unknown) => inspection);
  const purge = vi.fn(async () => {
    throw new Error("r3 reconciliation must never purge");
  });
  const adapter = {
    id: "double",
    matches: () => true,
    hardDelete: true,
    inspect,
    purge,
  } as unknown as ProviderLifecycleAdapter & {
    inspect: ReturnType<typeof vi.fn>;
    purge: ReturnType<typeof vi.fn>;
  };
  const getAdapter = vi.fn((_provider: string) => adapter);
  return { adapter, inspect, purge, getAdapter };
}

async function waitForPurgingIntent(
  filePath: string,
  agentId: string,
): Promise<ArchivedCleanupIntent> {
  let last: unknown;
  for (let i = 0; i < 300; i += 1) {
    try {
      const doc = JSON.parse(await readFile(filePath, "utf8")) as ArchivedCleanupIntent;
      if (doc.targets.some((target) => target.agentId === agentId && target.state === "purging")) return doc;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw last ?? new Error("archived cleanup intent did not reach purging");
}

async function runRealChain(provider: "dsh" | "antigravity", agentId: string) {
  const dir = await tempDir(`${provider}-chain`);
  const filePath = defaultArchivedCleanupIntentPath(dir);
  const journal = createArchivedCleanupIntentJournal({ filePath, logger: { warn: () => {} } });
  const record = runtimeOnlyRecord(agentId, provider);
  // Sanity: this is the real engine conversion. It drops the runtime-only id.
  const engineRecord = toEngineArchivedRecord(record);
  expect(engineRecord.persistence).toBeNull();

  const engine = {
    cleanupArchived: vi.fn(async () => {
      // Simulate the process dying while the target is in-flight (the service
      // marked it purging immediately before invoking the engine).
      return await new Promise<never>(() => {});
    }),
  };
  const gateway = { listLocalAgents: vi.fn(async () => [record]) };
  // Intentionally do not await: the operation never settles in this process.
  void cleanupArchivedSessions([agentId], {
    gateway: gateway as unknown as PaseoGateway,
    engine: engine as never,
    intentJournal: journal,
    operationId: `op-r3-${provider}`,
  });

  const onDisk = await waitForPurgingIntent(filePath, agentId);
  const rawBeforeRestart = await readFile(filePath, "utf8");
  expect(onDisk.targets).toHaveLength(1);
  // Restart: brand-new journal instance reads the same durable file.
  const restarted = createArchivedCleanupIntentJournal({ filePath, logger: { warn: () => {} } });
  const recovery = await restarted.loadRecovery();
  expect(recovery.interrupted).toBe(true);
  expect(recovery.intent).not.toBeNull();
  expect(await readFile(filePath, "utf8")).toBe(rawBeforeRestart);

  const { adapter, inspect, purge, getAdapter } = adapterDouble({ verdict: "clean" });
  const report = await reconcileArchivedCleanupIntent({
    intent: recovery.intent!,
    listAgents: vi.fn(async () => [record]),
    getAdapter,
    now: () => new Date("2026-12-28T08:00:00.000Z"),
    logger: { warn: () => {} },
  });
  // Read-only: valid intent bytes remain untouched after reconciliation.
  expect(await readFile(filePath, "utf8")).toBe(rawBeforeRestart);
  return { onDisk, recovery, report, view: report.targets[0]!, inspect, purge, getAdapter, adapter };
}

describe("R137 r3 / R137-2 real production chain: persistence:null + runtimeInfo.sessionId", () => {
  it("DSH runtime-only session: journal records hasNativePersistence:false/nativeSessionId:null; restart reconciles no_native_persistence with zero inspect", async () => {
    const { onDisk, view, inspect, purge, getAdapter } = await runRealChain("dsh", "dsh-runtime-only");
    const journalTarget = onDisk.targets[0]!;
    // Real journal facts: the new schema explicitly records the engine-aligned authority.
    expect.soft(journalTarget).toMatchObject({
      agentId: "dsh-runtime-only",
      provider: "dsh",
      hasNativePersistence: false,
      nativeSessionId: null,
    });
    // Restart reconciliation: honest no-native-persistence, never a partial deletion.
    expect.soft(view.assessment).toBe("no_native_persistence");
    expect.soft(view.nativeInspection).toBeNull();
    expect.soft(view.nativeSessionId).toBeNull();
    expect.soft(view.detail).toContain("无原生持久化数据");
    expect.soft(view.detail).toContain("未发生原生删除");
    expect.soft(view.detail).toContain("不属于部分删除");
    expect.soft(view.detail).not.toContain("已永久删除");
    expect.soft(inspect).toHaveBeenCalledTimes(0);
    expect.soft(getAdapter).not.toHaveBeenCalled();
    expect.soft(purge).not.toHaveBeenCalled();
  });

  it("Antigravity runtime-only session: same real chain records no native persistence and reconciles with zero inspect", async () => {
    const { onDisk, view, inspect, purge, getAdapter } = await runRealChain("antigravity", "ag-runtime-only");
    const journalTarget = onDisk.targets[0]!;
    expect.soft(journalTarget).toMatchObject({
      agentId: "ag-runtime-only",
      provider: "antigravity",
      hasNativePersistence: false,
      nativeSessionId: null,
    });
    expect.soft(view.assessment).toBe("no_native_persistence");
    expect.soft(view.nativeInspection).toBeNull();
    expect.soft(view.nativeSessionId).toBeNull();
    expect.soft(view.detail).toContain("未发生原生删除");
    expect.soft(view.detail).not.toContain("已永久删除");
    expect.soft(inspect).toHaveBeenCalledTimes(0);
    expect.soft(getAdapter).not.toHaveBeenCalled();
    expect.soft(purge).not.toHaveBeenCalled();
  });

  it("positive control: a record with real persistence keeps hasNativePersistence:true and only the persisted id in the journal", async () => {
    const dir = await tempDir("persisted-chain");
    const filePath = defaultArchivedCleanupIntentPath(dir);
    const journal = createArchivedCleanupIntentJournal({ filePath, logger: { warn: () => {} } });
    const record: PaseoAgentRecord = {
      ...runtimeOnlyRecord("dsh-persisted", "dsh"),
      persistence: { provider: "dsh", sessionId: "persisted-session-id" },
      runtimeInfo: { provider: "dsh", sessionId: "runtime-decoy-id" },
    };
    const engine = {
      cleanupArchived: vi.fn(async () => await new Promise<never>(() => {})),
    };
    void cleanupArchivedSessions(["dsh-persisted"], {
      gateway: { listLocalAgents: vi.fn(async () => [record]) } as unknown as PaseoGateway,
      engine: engine as never,
      intentJournal: journal,
      operationId: "op-r3-persisted",
    });
    const onDisk = await waitForPurgingIntent(filePath, "dsh-persisted");
    expect(onDisk.targets[0]).toMatchObject({
      agentId: "dsh-persisted",
      provider: "dsh",
      hasNativePersistence: true,
      nativeSessionId: "persisted-session-id",
    });
    expect(onDisk.targets[0]!.nativeSessionId).not.toBe("runtime-decoy-id");
    // Engine and journal agree on the same persisted native identity.
    expect(toEngineArchivedRecord(record).persistence).toEqual({
      provider: "dsh",
      sessionId: "persisted-session-id",
    });
    const recovery = await createArchivedCleanupIntentJournal({ filePath }).loadRecovery();
    expect(recovery.intent?.targets[0]).toMatchObject({ hasNativePersistence: true, nativeSessionId: "persisted-session-id" });
    const { inspect } = adapterDouble({ verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<UUID>/" }] });
    const report = await reconcileArchivedCleanupIntent({
      intent: recovery.intent!,
      listAgents: vi.fn(async () => [record]),
      getAdapter: () => ({ inspect, purge: vi.fn(async () => ({})) } as unknown as ProviderLifecycleAdapter),
      logger: { warn: () => {} },
    });
    expect(report.targets[0]!.assessment).toBe("native_present");
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0]?.[0]).toMatchObject({ nativeSessionId: "persisted-session-id" });
  });

  it.each(["dsh", "antigravity"] as const)(
    "legacy r1 intent without hasNativePersistence: %s online record persistence:null is no_native_persistence with zero inspect even though old journal wrote the runtime-only id",
    async (provider) => {
      const dir = await tempDir(`legacy-${provider}`);
      const filePath = defaultArchivedCleanupIntentPath(dir);
      await mkdir(path.dirname(filePath), { recursive: true });
      const t = "2026-12-27T00:00:00.000Z";
      // Byte-shape of an r1/r2 intent file: no hasNativePersistence field.
      const legacyDoc = {
        version: 1,
        operationId: `op-legacy-r1-${provider}`,
        state: "purging",
        startedAt: t,
        updatedAt: t,
        finishedAt: null,
        total: 1,
        progress: { processed: 0, succeeded: 0, skipped: 0, failed: 0 },
        targets: [
          {
            agentId: `${provider}-runtime-only`,
            provider,
            nativeSessionId: RUNTIME_ONLY_ID,
            state: "purging",
            outcome: null,
            providerDeleted: false,
            paseoDeleted: false,
            partialDeletion: false,
            error: null,
            updatedAt: t,
          },
        ],
      };
      expect("hasNativePersistence" in legacyDoc.targets[0]!).toBe(false);
      await writeFile(filePath, `${JSON.stringify(legacyDoc, null, 2)}\n`, "utf8");
      const rawBefore = await readFile(filePath, "utf8");
      const recovery = await createArchivedCleanupIntentJournal({ filePath, logger: { warn: () => {} } }).loadRecovery();
      expect(recovery.interrupted).toBe(true);
      expect(recovery.intent?.targets[0]?.hasNativePersistence).toBeUndefined();
      expect(await readFile(filePath, "utf8")).toBe(rawBefore);

      const record = runtimeOnlyRecord(`${provider}-runtime-only`, provider);
      const { inspect, purge, getAdapter } = adapterDouble({ verdict: "clean" });
      const report = await reconcileArchivedCleanupIntent({
        intent: recovery.intent!,
        listAgents: vi.fn(async () => [record]),
        getAdapter,
        now: () => new Date("2026-12-28T09:00:00.000Z"),
        logger: { warn: () => {} },
      });
      const view = report.targets[0]!;
      expect(view.assessment).toBe("no_native_persistence");
      expect(view.detail).toContain("无原生持久化数据");
      expect(view.detail).toContain("未发生原生删除");
      expect(view.detail).not.toContain("已永久删除");
      expect(view.nativeInspection).toBeNull();
      expect(view.nativeSessionId).toBeNull();
      expect(inspect).toHaveBeenCalledTimes(0);
      expect(getAdapter).not.toHaveBeenCalled();
      expect(purge).not.toHaveBeenCalled();
      expect(await readFile(filePath, "utf8")).toBe(rawBefore);
    },
  );
});
