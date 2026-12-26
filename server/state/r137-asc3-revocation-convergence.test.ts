/**
 * R137 / ASC-3 (red-first regression):
 * `deferredRevocations` used to be written by production code but never
 * drained because `flushResurrectionDequeues()` had no production caller. The
 * tests below pin (1) retention while a residual is still purging, (2) real
 * convergence after the gate withdraws the row, (3) the production helper
 * wired to observation events, batch settlement and a periodic timer, and
 * (4) the service/index.server wiring itself.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createResidualLedger, type ResidualLedger } from "../cleanup/ledger";
import type { RecordReceipt } from "../cleanup/types";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { cleanupArchivedSessions } from "../service";
import { createSessionObserver, type SessionObserver } from "./session-observer";

const NOW = () => new Date("2026-12-26T09:00:00.000Z");
const temps: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc-r137-asc3-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (temps.length > 0) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function liveRecord(id: string): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "dsh", sessionId: `native-${id}` },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, attempts = 100): Promise<boolean> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return true;
    await sleep(10);
  }
  return predicate();
}

/**
 * Deterministically reaches the production race state:
 *   live agent observed while the residual record is still pending →
 *   revokeForAgent is queued behind beginAttempts (which persists purging) →
 *   revoke returns applied:false while purging → deferredRevocations contains id.
 * Then flushes ONCE while the row is still purging (old code drops deferred).
 * Finally withdraws purging → pending without any new observer event.
 */
async function setupDeferredThenWithdraw(): Promise<{
  ledger: ResidualLedger;
  observer: SessionObserver;
  filePath: string;
  withdraw: () => Promise<void>;
}> {
  const dir = await tempDir("deferred");
  const filePath = path.join(dir, "residual-ledger.v2.json");
  const ledger = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
  await ledger.load();
  const observer = createSessionObserver({
    ledger,
    getAdapter: () => ({ hardDelete: true }),
    now: NOW,
    logger: { warn: () => {} },
  });
  observer.applySnapshot([]);
  const enqueued = await ledger.transact({
    type: "enqueue",
    item: {
      agentId: "a1",
      provider: "dsh",
      nativeSessionId: "native-a1",
      cwd: "C:\\fixture",
      detectedAt: NOW().toISOString(),
      lastError: null,
    },
  });
  const ref = { recordId: enqueued.recordId!, generation: enqueued.generation! };
  let releasePersist!: () => void;
  let enteredPersist!: () => void;
  const releasePromise = new Promise<void>((resolve) => {
    releasePersist = resolve;
  });
  const enteredPromise = new Promise<void>((resolve) => {
    enteredPersist = resolve;
  });
  let armed = true;
  ledger.hooks.beforePersist = async (_next, command) => {
    if (armed && command !== "migration" && command.type === "beginAttempts") {
      armed = false;
      // Live upsert during the purging-intent write window.
      observer.applySnapshot([liveRecord("a1")]);
      enteredPersist();
      await releasePromise;
    }
  };
  const beginPromise = ledger.transact({ type: "beginAttempts", attemptId: "att-r137", refs: [ref] });
  await enteredPromise;
  releasePersist();
  expect((await beginPromise).applied).toBe(true);
  expect(ledger.committed().records[0]).toMatchObject({ state: "purging", activeAttemptId: "att-r137" });
  // Await the queued revoke task; while purging it cannot revoke and must be deferred.
  // One flush while still purging: old code mistakenly drops the deferred id here.
  await observer.flushResurrectionDequeues();
  expect(ledger.committed().records[0]).toMatchObject({ state: "purging", activeAttemptId: "att-r137" });
  return {
    ledger,
    observer,
    filePath,
    withdraw: async () => {
      const withdrawn = await ledger.transact({ type: "abortAttempts", attemptId: "att-r137" });
      expect(withdrawn.applied).toBe(true);
      expect(ledger.committed().records[0]).toMatchObject({ state: "pending", activeAttemptId: null });
    },
  };
}

async function diskAgentIds(filePath: string): Promise<string[]> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as { records: Array<{ agentId: string }> };
  return parsed.records.map((record) => record.agentId);
}

type Convergence = {
  notifyObservation: () => void;
  notifyBatchSettled: () => void;
  flushNow: () => Promise<void>;
  whenIdle: () => Promise<void>;
  dispose: () => Promise<void>;
};

type ConvergenceModule = {
  createResurrectionConvergence: (options: {
    observer: SessionObserver;
    intervalMs?: number;
    logger?: { warn: (...args: unknown[]) => void };
  }) => Convergence;
};

async function loadConvergence(): Promise<ConvergenceModule> {
  const mod = (await import("./revocation-convergence")) as unknown as ConvergenceModule;
  expect(typeof mod.createResurrectionConvergence).toBe("function");
  return mod;
}

describe("R137 ASC-3 deferred resurrection revocations really converge", () => {
  it("keeps a deferred id while the ledger row is still purging, then revokes it once after withdrawal with no new event", async () => {
    const { ledger, observer, filePath, withdraw } = await setupDeferredThenWithdraw();
    await withdraw();
    // No new observation event is emitted. Only the deferred set can converge it.
    await observer.flushResurrectionDequeues();
    expect(ledger.committed().records).toEqual([]);
    expect(await diskAgentIds(filePath)).toEqual([]);
  });

  it("notifyBatchSettled triggers a real non-blocking flush after a cleanup batch settles", async () => {
    const { createResurrectionConvergence } = await loadConvergence();
    const { ledger, observer, filePath, withdraw } = await setupDeferredThenWithdraw();
    const warnings: string[] = [];
    const convergence = createResurrectionConvergence({
      observer,
      intervalMs: 60_000,
      logger: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")) },
    });
    try {
      await withdraw();
      const returned = convergence.notifyBatchSettled();
      expect(returned).toBeUndefined();
      await convergence.whenIdle();
      expect(ledger.committed().records).toEqual([]);
      expect(await diskAgentIds(filePath)).toEqual([]);
      expect(warnings).toEqual([]);
    } finally {
      await convergence.dispose();
    }
  });

  it("observation notifications schedule a coalesced asynchronous flush without blocking the caller", async () => {
    const { createResurrectionConvergence } = await loadConvergence();
    const { ledger, observer, withdraw } = await setupDeferredThenWithdraw();
    const convergence = createResurrectionConvergence({
      observer,
      intervalMs: 60_000,
      logger: { warn: () => {} },
    });
    try {
      await withdraw();
      expect(convergence.notifyObservation()).toBeUndefined();
      // The write is async; whenIdle awaits the scheduled pass.
      await convergence.whenIdle();
      expect(ledger.committed().records).toEqual([]);
    } finally {
      await convergence.dispose();
    }
  });

  it("periodic convergence drains deferred revocations even when no further observation event arrives", async () => {
    const { createResurrectionConvergence } = await loadConvergence();
    const { ledger, observer, filePath, withdraw } = await setupDeferredThenWithdraw();
    const convergence = createResurrectionConvergence({
      observer,
      intervalMs: 10,
      logger: { warn: () => {} },
    });
    try {
      await withdraw();
      const drained = await waitUntil(() => ledger.committed().records.length === 0, 150);
      expect(drained).toBe(true);
      expect(await diskAgentIds(filePath)).toEqual([]);
    } finally {
      await convergence.dispose();
    }
  });

  it("cleanupArchivedSessions awaits its onBatchSettled hook exactly once and isolates hook failures", async () => {
    const gateway = {
      listLocalAgents: vi.fn(async () => [{ ...liveRecord("a1"), archivedAt: "2026-12-20T00:00:00.000Z" }]),
    };
    const receipt: RecordReceipt = {
      targetId: "a1",
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      nativeClean: true,
      partialDeletion: false,
      error: null,
    };
    const engine = { cleanupArchived: vi.fn(async () => receipt) };
    const onBatchSettled = vi.fn();
    const outcome = await cleanupArchivedSessions(["a1"], {
      gateway: gateway as unknown as PaseoGateway,
      engine: engine as never,
      onBatchSettled,
    });
    expect(outcome.results).toHaveLength(1);
    expect(onBatchSettled).toHaveBeenCalledTimes(1);

    // A rejecting convergence hook must never flip a settled cleanup into a
    // failure or leak raw error text into logs.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const leaky = "hook exploded Bearer top-secret-token token=raw-secret-42";
    const stillSettled = await cleanupArchivedSessions(["a1"], {
      gateway: gateway as unknown as PaseoGateway,
      engine: engine as never,
      onBatchSettled: async () => {
        throw new Error(leaky);
      },
    });
    expect(stillSettled.results[0]).toMatchObject({ agentId: "a1", status: "deleted" });
    const warned = warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(warned).toContain("onBatchSettled");
    expect(warned).not.toContain("top-secret-token");
    expect(warned).not.toContain("raw-secret-42");
  });

  it("index.server.ts production wiring installs the convergence helper for observation, batch settlement and dispose", async () => {
    const source = await readFile(new URL("../../index.server.ts", import.meta.url), "utf8");
    expect(source).toContain("createResurrectionConvergence");
    expect(source).toMatch(/notifyObservation\s*\(/);
    expect(source).toMatch(/onBatchSettled\s*:\s*\(\)\s*=>\s*convergence\.notifyBatchSettled\(\)/);
    expect(source).toMatch(/dispose\s*\(\s*\)/);
  });
});
