/**
 * Dispatch 232-B: real composition-root proof after adapters-ready. Uses the
 * REAL registry adapters (bound through getLifecycleAdapter with a temp
 * sandbox home/env), the REAL ResidualLedger, RecordEngine, session observer
 * and cleanup service. Every fixture is synthetic under os.tmpdir().
 */
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { cleanupArchivedSessions } from "../service";
import { createSessionObserver } from "../state/session-observer";
import { createResidualLedger, type ResidualLedger } from "./ledger";
import { createEphemeralExecutor, createSessionEngine } from "./runtime";

const NOW = () => new Date("2026-12-24T12:00:00.000Z");
const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc232-runtime-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function newLedger(dir: string): Promise<ResidualLedger> {
  const ledger = createResidualLedger({ filePath: path.join(dir, "residual-ledger.v2.json"), now: NOW, logger: { warn: () => {} } });
  await ledger.load();
  return ledger;
}

function agentRecord(id: string, provider: string, sessionId: string): PaseoAgentRecord {
  return {
    id,
    provider,
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: "2026-12-20T00:00:00.000Z",
    persistence: { provider, sessionId },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  };
}

function fakeGateway(records: PaseoAgentRecord[]): PaseoGateway & { deleteAgent: ReturnType<typeof vi.fn> } {
  return {
    listLocalAgents: vi.fn(async () => records),
    refreshAgent: vi.fn(async (_paseo: unknown, id: string) => records.find((record) => record.id === id) ?? null),
    deleteAgent: vi.fn(async (id: string) => {
      const index = records.findIndex((record) => record.id === id);
      if (index >= 0) records.splice(index, 1);
    }),
  } as unknown as PaseoGateway & { deleteAgent: ReturnType<typeof vi.fn> };
}

describe("232-B runtime with REAL registry adapters", () => {
  it("archived cleanup: real DSH adapter bound to temp home purges the synthetic session, fresh inspect completes, then Paseo delete", async () => {
    const home = await temp("archived-dsh");
    const uuid = randomUUID();
    const sessionDir = path.join(home, ".dsh", "sessions", "project-a", uuid);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.v4.jsonl"), "synthetic transcript", "utf8");
    const otherDir = path.join(home, ".dsh", "sessions", "project-a", randomUUID());
    await mkdir(otherDir, { recursive: true });
    await writeFile(path.join(otherDir, "session.v4.jsonl"), "other session", "utf8");
    const dir = await temp("archived-dsh-state");
    const ledger = await newLedger(dir);
    const records = [agentRecord("agent-dsh", "dsh", uuid)];
    const gateway = fakeGateway(records);
    const engines: string[] = [];
    const engine = createSessionEngine({
      ledger,
      paseo: { agents: { ref: () => ({ refresh: vi.fn() }) } } as never,
      gateway,
      adapterDependencies: { home, env: {} },
      persistentAudit: false,
      onAudit: (entry) => {
        engines.push(`${entry.action}:${entry.status}`);
      },
    });
    const outcome = await cleanupArchivedSessions(["agent-dsh"], { gateway, engine, budgetMs: 20_000, now: () => 0 });
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({
      agentId: "agent-dsh",
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: true,
      provider: "dsh",
      nativeSessionId: uuid,
      receipt: { status: "deleted", providerDeleted: true, paseoDeleted: true, nativeClean: true, error: null },
    });
    expect(await exists(sessionDir)).toBe(false);
    expect(await exists(otherDir)).toBe(true);
    expect(gateway.deleteAgent).toHaveBeenCalledWith("agent-dsh");
    expect(engines).toEqual(["archived_cleanup:deleted"]);
  });

  it("observer enqueue → real DSH engine purge → ledger removed; unknown DSH root fails closed to U without purge", async () => {
    const home = await temp("residual-dsh");
    const uuid = randomUUID();
    const sessionDir = path.join(home, ".dsh", "sessions", "project-a", uuid);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.v4.jsonl"), "synthetic transcript", "utf8");
    const dir = await temp("residual-dsh-state");
    const ledger = await newLedger(dir);
    const observer = createSessionObserver({ ledger, now: NOW, logger: { warn: () => {} } });
    observer.applySnapshot([agentRecord("gone-agent", "dsh", uuid)]);
    await observer.handleDeletion("gone-agent");
    const record = ledger.committed().records[0]!;
    expect(record).toMatchObject({ agentId: "gone-agent", provider: "dsh", nativeSessionId: uuid, state: "pending" });
    const gateway = fakeGateway([]);
    const engine = createSessionEngine({
      ledger,
      gateway,
      observer,
      adapterDependencies: { home, env: {} },
      persistentAudit: false,
    });
    const receipt = await engine.cleanupResidual(record.recordId, record.generation);
    expect(receipt).toMatchObject({
      status: "deleted",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      error: null,
    });
    expect(receipt.ref).toEqual({ recordId: record.recordId, generation: record.generation });
    expect(await exists(sessionDir)).toBe(false);
    expect(ledger.committed().records).toEqual([]);

    // Wrong/unreadable DSH root: terminal unknown → needs_attention, no purge.
    const wrongDir = await temp("residual-dsh-wrong");
    const wrongLedger = await newLedger(wrongDir);
    const enq = await wrongLedger.transact({
      type: "enqueue",
      item: { agentId: "ghost", provider: "dsh", nativeSessionId: randomUUID(), cwd: "C:\\fixture", detectedAt: NOW().toISOString(), lastError: null },
    });
    const wrongEngine = createSessionEngine({
      ledger: wrongLedger,
      gateway: fakeGateway([]),
      adapterDependencies: { home: path.join(wrongDir, "absent-home"), env: {} },
      persistentAudit: false,
    });
    const unknownReceipt = await wrongEngine.cleanupResidual(enq.recordId!, enq.generation!);
    expect(unknownReceipt).toMatchObject({ status: "needs_attention", providerDeleted: false, paseoDeleted: false, nativeClean: false });
    expect(wrongLedger.committed().records).toMatchObject([
      { recordId: enq.recordId, state: "needs_attention", reason: expect.any(String), residueLocations: expect.any(Array) },
    ]);
  });

  it("derived ephemeral DSH shell + Antigravity brain/jetbox orphans: real executor purges only through engine gate and fresh inspect", async () => {
    // DSH header-only shell directory (the executor delegates to the real DSH lifecycle adapter).
    const dshHome = await temp("eph-dsh");
    const shellId = randomUUID();
    const shellDir = path.join(dshHome, ".dsh", "sessions", "slug-a", shellId);
    await mkdir(shellDir, { recursive: true });
    await writeFile(path.join(shellDir, "session.v4.jsonl"), "{}", "utf8");
    const dshState = await temp("eph-dsh-state");
    const dshLedger = await newLedger(dshState);
    const dshDeps = { home: dshHome, env: {} };
    const dshEngine = createSessionEngine({
      ledger: dshLedger,
      gateway: fakeGateway([]),
      adapterDependencies: dshDeps,
      ephemeral: createEphemeralExecutor(dshDeps),
      persistentAudit: false,
    });
    const dshReceipt = await dshEngine.cleanupEphemeral({
      provider: "dsh",
      nativeSessionId: shellId,
      reason: "header_only_session",
      detail: null,
    });
    expect(dshReceipt).toMatchObject({ status: "deleted", providerDeleted: true, nativeClean: true, paseoDeleted: false });
    expect(await exists(shellDir)).toBe(false);
    expect(dshLedger.committed().records).toEqual([]);

    // Antigravity manual-only orphans: stale brain dir and stale jetbox tmp under a temp data root.
    const agHome = await temp("eph-ag");
    const root = path.join(agHome, ".gemini", "antigravity-cli");
    await mkdir(path.join(root, "conversations"), { recursive: true });
    const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)");
    } finally {
      db.close();
    }
    const brainId = randomUUID();
    const brainDir = path.join(root, "brain", brainId);
    await mkdir(brainDir, { recursive: true });
    await writeFile(path.join(brainDir, "state.json"), "{}", "utf8");
    const old = new Date("2020-01-01T00:00:00.000Z");
    await utimes(path.join(brainDir, "state.json"), old, old);
    await utimes(brainDir, old, old);
    const jetboxId = randomUUID();
    const jetboxFile = path.join(root, `jetbox_summaries_proto.pb.${jetboxId}.tmp`);
    await writeFile(jetboxFile, "stale jetbox", "utf8");
    await utimes(jetboxFile, old, old);
    const agState = await temp("eph-ag-state");
    const agLedger = await newLedger(agState);
    const agDeps = { home: agHome, env: {} };
    const agEngine = createSessionEngine({
      ledger: agLedger,
      gateway: fakeGateway([]),
      adapterDependencies: agDeps,
      ephemeral: createEphemeralExecutor(agDeps),
      persistentAudit: false,
    });
    const brainReceipt = await agEngine.cleanupEphemeral({
      provider: "antigravity",
      nativeSessionId: brainId,
      reason: "brain_orphan",
      detail: null,
    });
    expect(brainReceipt).toMatchObject({ status: "deleted", providerDeleted: true, nativeClean: true, paseoDeleted: false });
    expect(await exists(brainDir)).toBe(false);
    const jetboxReceipt = await agEngine.cleanupEphemeral({
      provider: "antigravity",
      nativeSessionId: jetboxId,
      reason: "jetbox_tmp_orphan",
      detail: null,
    });
    expect(jetboxReceipt).toMatchObject({ status: "deleted", providerDeleted: true, nativeClean: true, paseoDeleted: false });
    expect(await exists(jetboxFile)).toBe(false);
    expect(agLedger.committed().records).toEqual([]);
  });
});
