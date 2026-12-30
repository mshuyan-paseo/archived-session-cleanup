/**
 * Dispatch 243-R86 blocking and coverage regressions. Synthetic fixtures only:
 * a temporary v2 ledger, in-memory observer/adapter doubles, and os.tmpdir()
 * Antigravity data rooted under an injected sandbox home. No real session is
 * ever touched and the fake runCommand never spawns a process.
 */
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { antigravityAdapter } from "../adapters/antigravity";
import { runConsistencyAudit, runConsistencyRepair } from "../audit/reconciler";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import type { RunCommand } from "../run-command";
import { createSessionObserver } from "../state/session-observer";
import { createResidualLedger, type ResidualLedger } from "./ledger";
import { createRecordEngine, type RecordEngine } from "./record-engine";
import { createEphemeralExecutor, createSessionEngine } from "./runtime";
import type { NativeInspection } from "./types";

const NOW = () => new Date("2026-12-24T12:00:00.000Z");
const ARCHIVED_AT = "2026-12-20T00:00:00.000Z";
const temps: string[] = [];

async function temp(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `asc232-r86-${label}-`));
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
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: NOW,
    logger: { warn: () => {} },
  });
  await ledger.load();
  return ledger;
}

function liveRecord(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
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
    ...overrides,
  };
}

function fakeLifecycleAdapter() {
  let purged = false;
  const inspect = vi.fn(async (): Promise<NativeInspection> =>
    purged
      ? { verdict: "clean" }
      : { verdict: "present", residues: [{ category: "dsh.session", location: "sessions/<slug>/<id>" }] },
  );
  const purge = vi.fn(async () => {
    purged = true;
    return {};
  });
  return {
    adapter: {
      id: "dsh",
      matches: (provider: string) => provider === "dsh",
      hardDelete: true,
      inspect,
      purge,
    },
    inspect,
    purge,
  };
}

function emptyGateway(): PaseoGateway {
  return {
    listLocalAgents: vi.fn(async () => []),
    refreshLocalAgent: vi.fn(async () => null),
  } as unknown as PaseoGateway;
}

describe("243-R86 blocking regressions", () => {
  it("[必修-1] residual shared by another live agent arriving during beginAttempts prewrite is refused after the await; purge stays at zero and the intent returns to pending", async () => {
    const dir = await temp("prewrite-shared");
    const ledger = await newLedger(dir);
    const observer = createSessionObserver({
      ledger,
      getAdapter: (provider) => (provider === "dsh" ? { hardDelete: true } : null),
      now: NOW,
      logger: { warn: () => {} },
    });
    observer.applySnapshot([]);
    const nativeId = "native-prewrite-shared";
    const enqueued = await ledger.transact({
      type: "enqueue",
      item: {
        agentId: "agent-a",
        provider: "dsh",
        nativeSessionId: nativeId,
        cwd: "C:\\fixture",
        detectedAt: NOW().toISOString(),
        lastError: null,
      },
    });
    const ref = { recordId: enqueued.recordId!, generation: enqueued.generation! };
    const { adapter, purge } = fakeLifecycleAdapter();
    const gateway = emptyGateway();
    const engine = createSessionEngine({
      ledger,
      gateway,
      observer,
      getAdapter: () => adapter,
      now: NOW,
      persistentAudit: false,
    });

    const originalBeforePersist = ledger.hooks.beforePersist;
    ledger.hooks.beforePersist = async (next, command) => {
      await originalBeforePersist?.(next, command);
      if (command !== "migration" && command.type === "beginAttempts") {
        // Prewrite window: a DIFFERENT live agent B starts using the same
        // native session while the purging intent is being persisted.
        observer.applyUpdate(
          liveRecord("agent-b", { status: "running", persistence: { provider: "dsh", sessionId: nativeId } }),
        );
      }
    };

    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt).toMatchObject({
      status: "skipped",
      reason: "not_allowed",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
    });
    expect(receipt.ref).toEqual(ref);
    expect(purge).not.toHaveBeenCalled();
    expect(adapter.inspect).toHaveBeenCalledTimes(1);
    expect(observer.isNativeSessionShared("dsh", nativeId, "agent-a")).toBe(true);
    expect(
      observer.isStillAllowed({
        origin: "residual",
        record: { agentId: "agent-a", provider: "dsh", nativeSessionId: nativeId },
      }),
    ).toBe(false);
    expect(ledger.committed().records).toMatchObject([
      { recordId: ref.recordId, generation: ref.generation, state: "pending", activeAttemptId: null },
    ]);
    expect(JSON.parse(await readFile(path.join(dir, "residual-ledger.v2.json"), "utf8")).records).toMatchObject([
      { recordId: ref.recordId, state: "pending", activeAttemptId: null },
    ]);
    // No purge and no Paseo-record removal happened; the pending row remains
    // visible to the next layer-2 audit/recheck rather than silently disappearing.
    await observer.flushResurrectionDequeues();
  });

  it("[必修-1 archived] archived target gets a new live sharer in observer memory after the async guard but before commitGate; DELETE/PURGE stays at zero", async () => {
    const dir = await temp("archived-shared");
    const ledger = await newLedger(dir);
    const observer = createSessionObserver({
      ledger,
      getAdapter: (provider) => (provider === "dsh" ? { hardDelete: true } : null),
      now: NOW,
      logger: { warn: () => {} },
    });
    const nativeId = "native-archived-r86";
    const archived = liveRecord("arch-agent", {
      archivedAt: ARCHIVED_AT,
      persistence: { provider: "dsh", sessionId: nativeId },
    });
    observer.applySnapshot([archived]);
    const { adapter, purge } = fakeLifecycleAdapter();
    let injected = false;
    const gateway = {
      listLocalAgents: vi.fn(async () => {
        if (!injected) {
          injected = true;
          // Lands after the real guard's list read was assembled (the returned
          // array contains only the archived target) but before commitGate.
          observer.applyUpdate(liveRecord("sharer-b", { status: "running", persistence: { provider: "dsh", sessionId: nativeId } }));
        }
        return [archived];
      }),
      refreshLocalAgent: vi.fn(async () => archived),
    } as unknown as PaseoGateway;
    const deletePaseoAgent = vi.fn(async () => {});
    const engine = createSessionEngine({
      ledger,
      paseo: { agents: { ref: vi.fn() } } as never,
      gateway,
      observer,
      getAdapter: () => adapter,
      now: NOW,
      persistentAudit: false,
      deletePaseoAgent,
    });
    const receipt = await engine.cleanupArchived({
      id: "arch-agent",
      provider: "dsh",
      cwd: "C:\\fixture",
      archivedAt: ARCHIVED_AT,
      persistence: { provider: "dsh", sessionId: nativeId },
    });
    expect(receipt).toMatchObject({
      status: "skipped",
      reason: "not_allowed",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
    });
    expect(purge).not.toHaveBeenCalled();
    expect(deletePaseoAgent).not.toHaveBeenCalled();
    expect(observer.isNativeSessionShared("dsh", nativeId, "arch-agent")).toBe(true);
  });

  it("[修复引入-1] zero_step_conversation: real scan → preview → confirmed repair calls official agy clean only for the zero-step orphan, fresh inspect is clean, and a normal multi-step conversation is never deleted even if forged as zero-step", async () => {
    const home = await temp("zero-step-home");
    const stateDir = await temp("zero-step-state");
    const root = path.join(home, ".gemini", "antigravity-cli");
    await mkdir(path.join(root, "conversations"), { recursive: true });
    const zeroId = randomUUID();
    const multiId = randomUUID();
    const dbPath = path.join(root, "conversation_summaries.db");
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER)");
    seed.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)").run(zeroId, 0);
    seed.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)").run(multiId, 5);
    seed.close();
    const zeroDb = path.join(root, "conversations", `${zeroId}.db`);
    const multiDb = path.join(root, "conversations", `${multiId}.db`);
    await writeFile(zeroDb, "synthetic zero-step conversation");
    await writeFile(multiDb, "synthetic normal multi-step conversation");

    const cliCalls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      cliCalls.push([...args]);
      // Simulate ONLY the official `agy conversations clean --yes <uuid>` effect.
      const id = args.at(-1)!;
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(id);
      } finally {
        db.close();
      }
      await rm(path.join(root, "conversations", `${id}.db`), { force: true });
      return { stdout: "Cleaned", stderr: "" };
    };
    const deps = { home, env: {}, runCommand };
    const ledger = await newLedger(stateDir);
    const gateway = emptyGateway();
    const engine: RecordEngine = createSessionEngine({
      ledger,
      gateway,
      adapterDependencies: deps,
      ephemeral: createEphemeralExecutor(deps),
      persistentAudit: false,
    });
    const appendAudit = vi.fn(async () => {});
    const auditDependencies = {
      paseo: {} as never,
      gateway,
      ledger,
      engine,
      adapters: [antigravityAdapter],
      home,
      env: {},
      now: NOW,
      appendAudit,
      collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
    };

    const audit = await runConsistencyAudit(auditDependencies);
    expect(audit.ephemeralOrphans).toMatchObject([
      { provider: "antigravity", nativeSessionId: zeroId, reason: "zero_step_conversation" },
    ]);

    const preview = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: true },
      auditDependencies,
    );
    expect(preview.results).toHaveLength(1);
    expect(preview.results[0]).toMatchObject({
      category: "ephemeralOrphans",
      targetId: zeroId,
      status: "planned",
    });
    expect(preview.results.some((row) => row.targetId === multiId)).toBe(false);
    expect(cliCalls).toEqual([]);
    expect(audit.ephemeralOrphans.some((item) => item.nativeSessionId === multiId)).toBe(false);

    const repaired = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [zeroId] },
      auditDependencies,
    );
    expect(repaired.results).toHaveLength(1);
    expect(repaired.results[0]).toMatchObject({
      category: "ephemeralOrphans",
      targetId: zeroId,
      status: "repaired",
      error: null,
      receipt: {
        status: "deleted",
        providerDeleted: true,
        nativeClean: true,
        paseoDeleted: false,
        error: null,
      },
    });
    expect(cliCalls).toEqual([["conversations", "clean", "--yes", zeroId]]);
    expect(appendAudit).toHaveBeenCalled();
    await expect(antigravityAdapter.inspect({ provider: "antigravity", nativeSessionId: zeroId, cwd: "" }, deps)).resolves.toEqual({ verdict: "clean" });
    await expect(
      createEphemeralExecutor(deps).inspect({
        provider: "antigravity",
        nativeSessionId: zeroId,
        reason: "zero_step_conversation",
        detail: null,
      }),
    ).resolves.toEqual({ verdict: "clean" });
    expect(await exists(zeroDb)).toBe(false);
    // Safety boundary: the normal multi-step conversation and its files survive.
    expect(await exists(multiDb)).toBe(true);
    expect(await readFile(multiDb, "utf8")).toBe("synthetic normal multi-step conversation");
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = check.prepare("SELECT conversation_id, step_count FROM conversation_summaries ORDER BY step_count").all() as Array<{ conversation_id: string; step_count: number }>;
      expect(rows).toEqual([{ conversation_id: multiId, step_count: 5 }]);
    } finally {
      check.close();
    }

    // A forged/stale zero-step target pointing at the multi-step conversation
    // fails closed during inspect and never reaches the CLI.
    const forged = await engine.cleanupEphemeral({
      provider: "antigravity",
      nativeSessionId: multiId,
      reason: "zero_step_conversation",
      detail: null,
    });
    expect(forged).toMatchObject({
      status: "needs_attention",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
    });
    expect(forged.reason).toMatch(/zero-step/);
    expect(cliCalls).toEqual([["conversations", "clean", "--yes", zeroId]]);
    expect(await exists(multiDb)).toBe(true);
  });

  it("R2 [必修-2] zero_step cleanup with surviving ancillary residue persists the same deleted_with_ancillary_residue notice in audit-log.jsonl (categories + relative sanitized locations), not only in the receipt", async () => {
    const home = await temp("ancillary-zero-home");
    const stateDir = await temp("ancillary-zero-audit-home");
    const root = path.join(home, ".gemini", "antigravity-cli");
    await mkdir(path.join(root, "conversations"), { recursive: true });
    const zeroId = randomUUID();
    const dbPath = path.join(root, "conversation_summaries.db");
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER)");
    seed.prepare("INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)").run(zeroId, 0);
    seed.close();
    const zeroDb = path.join(root, "conversations", `${zeroId}.db`);
    await writeFile(zeroDb, "synthetic zero-step conversation with ancillary data");
    // Non-blocking ancillary data that the official conversations clean leaves
    // untouched; the post-purge inspect is clean WITH ancillary, so the engine
    // receipt and the persisted audit row must both carry the notice.
    const brainDir = path.join(root, "brain", zeroId);
    await mkdir(brainDir, { recursive: true });
    await writeFile(path.join(brainDir, "notes.txt"), "synthetic brain sidecar");
    await mkdir(path.join(root, "annotations"), { recursive: true });
    const annotationFile = path.join(root, "annotations", `${zeroId}.pbtxt`);
    await writeFile(annotationFile, "synthetic annotations");

    const cliCalls: string[][] = [];
    const runCommand: RunCommand = async (_command, args) => {
      cliCalls.push([...args]);
      const id = args.at(-1)!;
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(id);
      } finally {
        db.close();
      }
      await rm(path.join(root, "conversations", `${id}.db`), { force: true });
      return { stdout: "Cleaned", stderr: "" };
    };
    const deps = { home, env: {}, runCommand };
    const ledger = await newLedger(stateDir);
    const gateway = emptyGateway();
    const engine: RecordEngine = createSessionEngine({
      ledger,
      gateway,
      adapterDependencies: deps,
      ephemeral: createEphemeralExecutor(deps),
      persistentAudit: false,
    });
    const report = await runConsistencyRepair(
      { categories: ["ephemeralOrphans"], dryRun: false, confirmTargetIds: [zeroId] },
      {
        paseo: {} as never,
        gateway,
        ledger,
        engine,
        adapters: [antigravityAdapter],
        home,
        env: {},
        paseoHome: stateDir,
        now: NOW,
        collectCrossHostChildren: async () => ({ items: [], warnings: [] }),
      },
    );
    expect(cliCalls).toEqual([["conversations", "clean", "--yes", zeroId]]);
    expect(report.results).toHaveLength(1);
    const receipt = report.results[0]!.receipt!;
    expect(report.results[0]).toMatchObject({
      category: "ephemeralOrphans",
      targetId: zeroId,
      status: "repaired",
      error: null,
      receipt: { status: "deleted", providerDeleted: true, nativeClean: true, paseoDeleted: false },
    });
    expect(receipt.notice).toMatchObject({
      code: "deleted_with_ancillary_residue",
      categories: ["antigravity.brain", "antigravity.annotations"],
      residues: [
        { category: "antigravity.brain", location: `brain/${zeroId}/` },
        { category: "antigravity.annotations", location: `annotations/${zeroId}.pbtxt` },
      ],
    });
    // The real default audit writer persisted to PASEO_HOME/plugin-data/.../audit-log.jsonl.
    const auditPath = path.join(stateDir, "plugin-data", "archived-session-cleanup", "audit-log.jsonl");
    const rawAudit = await readFile(auditPath, "utf8");
    const auditLines = rawAudit.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(auditLines).toHaveLength(1);
    const auditRow = auditLines[0]!;
    expect(auditRow).toMatchObject({
      source: "consistency_repair",
      category: "ephemeralOrphans",
      targetId: zeroId,
      provider: "antigravity",
      nativeSessionId: zeroId,
      status: "deleted",
      error: null,
      verdict: "deleted",
      notice: receipt.notice,
    });
    expect(auditRow.notice).toMatchObject({
      code: "deleted_with_ancillary_residue",
      message: "会话已删除，仍有附属数据",
      categories: ["antigravity.brain", "antigravity.annotations"],
      residues: [
        { category: "antigravity.brain", location: `brain/${zeroId}/` },
        { category: "antigravity.annotations", location: `annotations/${zeroId}.pbtxt` },
      ],
    });
    // Relative redacted labels only: the sandbox absolute data root never leaks
    // into either the receipt notice or the persisted audit line.
    const persistedNotice = (auditRow.notice as { residues: Array<{ location: string }>; hint: string }).residues;
    for (const residue of persistedNotice) {
      expect(residue.location.startsWith("/")).toBe(false);
      expect(residue.location).not.toMatch(/^[A-Za-z]:/);
      expect(residue.location).not.toContain(home);
    }
    expect(rawAudit).not.toContain(home);
    expect(rawAudit).not.toContain("synthetic brain sidecar");
    // The ancillary data really survived the official CLI cleanup, and was not
    // removed by either the runtime executor or the engine.
    expect(await exists(brainDir)).toBe(true);
    expect(await readFile(annotationFile, "utf8")).toBe("synthetic annotations");
    expect(await exists(zeroDb)).toBe(false);
  });
});
