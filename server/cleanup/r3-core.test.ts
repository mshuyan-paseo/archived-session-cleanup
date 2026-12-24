import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

// Dispatch 232-A: the cleanup/adapters re-export shims were retired after the
// lifecycle implementation was merged into the real adapters; these tests now
// import the official factories directly.
import { createAntigravityAdapter } from "../adapters/antigravity.ts";
import { createCodexAdapter } from "../adapters/codex.ts";
import { commitGate, createAttempt } from "./commit-gate.ts";
import { createResidualLedger } from "./ledger.ts";
import type { LedgerHooks } from "./ledger.ts";
import { createRecordEngine } from "./record-engine.ts";
import type { NativeInspection, ProviderLifecycleAdapter } from "./types.ts";

const UUID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = () => new Date("2026-12-24T12:00:00.000Z");
const item = (agentId: string, overrides: Record<string, unknown> = {}) => ({
  agentId, provider: "fake", nativeSessionId: `native-${agentId}`, cwd: "C:/fixture", detectedAt: "2026-12-24T00:00:00.000Z", lastError: null, ...overrides,
});

async function temp(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `asc-229-5-repo-${prefix}-`));
}

describe("229-5 r3 corrected core", () => {
  it("r3-5 recordId random component rejects stale confirmations after corrupt rebuild", async () => {
    const dir = await temp("recordid");
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const ledger = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
      await ledger.load();
      const first = await ledger.transact({ type: "enqueue", item: item("a") });
      expect(first.recordId).toMatch(/^r-000001-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      await writeFile(filePath, "{broken", "utf8");
      const rebuilt = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
      await rebuilt.load();
      const fresh = await rebuilt.transact({ type: "enqueue", item: item("fresh") });
      expect(fresh.generation).toBe(1);
      expect(fresh.recordId).not.toBe(first.recordId);
      expect(await rebuilt.transact({ type: "completeClean", ref: { recordId: "r-000003", generation: 3 } })).toEqual({ applied: false, reason: "not_found" });
      expect(await rebuilt.transact({ type: "completeClean", ref: { recordId: first.recordId!, generation: 1 } })).toEqual({ applied: false, reason: "not_found" });
      expect(rebuilt.committed().records[0].recordId).toBe(fresh.recordId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("r3-9/10 invalid legacy JSON backs up raw bytes once, persists empty v2 and continues", async () => {
    const dir = await temp("legacy");
    try {
      const legacyPath = path.join(dir, "pending-native-cleanups.json");
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const raw = Buffer.from([0xff, 0xfe, 0x7b, 0x00, 0xc3, 0x28]);
      await writeFile(legacyPath, raw);
      const warnings: string[] = [];
      const ledger = createResidualLedger({ filePath, legacyFilePath: legacyPath, now: NOW, logger: { warn: (...a: unknown[]) => warnings.push(a.join(" ")) } });
      await ledger.load();
      expect(ledger.committed().records).toEqual([]);
      expect(await readFile(legacyPath)).toEqual(raw);
      expect(await readFile(ledger.backupPath!)).toEqual(raw);
      expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 2, nextGeneration: 1, records: [] });
      expect(warnings.join(" ")).not.toContain(dir);
      const reopened = createResidualLedger({ filePath, legacyFilePath: legacyPath });
      await reopened.load();
      expect((await readdir(dir)).filter((n) => n.includes("v1-backup"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("r3-6 commitGate rechecks isStillAllowed after prewrite await and withdraws intent", async () => {
    const dir = await temp("gate");
    try {
      let allowed = true;
      const hooks: LedgerHooks = { beforePersist: (_next, command) => { if (command !== "migration" && command.type === "beginAttempts") allowed = false; } };
      const ledger = createResidualLedger({ filePath: path.join(dir, "ledger.v2.json"), now: NOW, logger: { warn: () => {} }, hooks });
      await ledger.load();
      const a = await ledger.transact({ type: "enqueue", item: item("restored") });
      let runs = 0;
      const result = await commitGate({
        attempt: createAttempt({ id: "at-race" }), kind: "PURGE", guardValid: true, ledger, isStillAllowed: () => allowed,
        targets: [{ ledgerBacked: true, ref: { recordId: a.recordId!, generation: a.generation! } }],
        run: async () => { runs += 1; },
      });
      expect(result).toEqual({ committed: false, reason: "not_allowed" });
      expect(runs).toBe(0);
      expect(ledger.committed().records[0]).toMatchObject({ state: "pending", activeAttemptId: null });
      allowed = false;
      for (const kind of ["PURGE", "PURGE_BATCH", "DELETE_PASEO"] as const) {
        expect(await commitGate({ attempt: createAttempt(), kind, guardValid: true, ledger, isStillAllowed: () => allowed, targets: [{ ledgerBacked: kind !== "DELETE_PASEO", ref: { recordId: a.recordId!, generation: a.generation! } }], run: async () => { runs += 1; } })).toEqual({ committed: false, reason: "not_allowed" });
      }
      expect(runs).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("r3-7/r3-8 stale transitions report record changed; recovery never claims providerDeleted", async () => {
    const dir = await temp("engine");
    try {
      const ledger = createResidualLedger({ filePath: path.join(dir, "ledger.v2.json"), now: NOW, logger: { warn: () => {} } });
      await ledger.load();
      let adapter: ProviderLifecycleAdapter;
      const engine = createRecordEngine({ ledger, getAdapter: (p) => (p === "fake" ? adapter : null), now: NOW });
      const rec = await ledger.transact({ type: "enqueue", item: item("race") });
      const ref = { recordId: rec.recordId!, generation: rec.generation! };
      let raced = false;
      adapter = { id: "fake", matches: (p) => p === "fake", hardDelete: true, async inspect(): Promise<NativeInspection> { if (!raced) { raced = true; await ledger.transact({ type: "completeClean", ref }); } return { verdict: "unknown", terminal: true, reason: "schema", locations: [] }; }, async purge() { return {}; } };
      const stale = await engine.cleanupResidual(ref.recordId, ref.generation);
      expect(stale).toMatchObject({ status: "skipped", reason: "not_found", error: "记录已变化" });

      const q = await ledger.transact({ type: "enqueue", item: item("recover") });
      const qref = { recordId: q.recordId!, generation: q.generation! };
      await ledger.transact({ type: "beginAttempts", attemptId: "at-q", refs: [qref] });
      adapter = { id: "fake", matches: (p) => p === "fake", hardDelete: true, async inspect(): Promise<NativeInspection> { return { verdict: "clean" }; }, async purge() { return {}; } };
      const receipts = await engine.recoverInterrupted();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({ status: "verified_absent", recovered: true, nativeClean: true, providerDeleted: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("r3-1/r3-2 Antigravity bad root or bad id is terminal unknown, never clean", async () => {
    const dir = await temp("antigravity");
    try {
      const missing = await createAntigravityAdapter({ root: path.join(dir, "absent") }).inspect({ provider: "antigravity", nativeSessionId: UUID_A, cwd: "" });
      expect(missing).toMatchObject({ verdict: "unknown", terminal: true });
      const wrong = path.join(dir, "wrong");
      await mkdir(path.join(wrong, "unrelated"), { recursive: true });
      expect(await createAntigravityAdapter({ root: wrong }).inspect({ provider: "antigravity", nativeSessionId: UUID_A, cwd: "" })).toMatchObject({ verdict: "unknown", terminal: true });
      const valid = path.join(dir, "valid");
      await mkdir(path.join(valid, "conversations"), { recursive: true });
      const db = new DatabaseSync(path.join(valid, "conversation_summaries.db"));
      try { db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)"); } finally { db.close(); }
      for (const bad of ["", "../x", "a/b", "not-a-uuid"]) {
        expect(await createAntigravityAdapter({ root: valid }).inspect({ provider: "antigravity", nativeSessionId: bad, cwd: "" })).toMatchObject({ verdict: "unknown", terminal: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("r3-2/r3-3/r3-4 Codex newer state_N terminal, invalid id terminal, busy retryable; model titles never read", async () => {
    const dir = await temp("codex");
    try {
      const root = path.join(dir, "codex");
      await mkdir(root, { recursive: true });
      const db = new DatabaseSync(path.join(root, "state_5.sqlite"));
      try { db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT)"); db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(UUID_A, "", "SECRET_TITLE_SENTINEL"); } finally { db.close(); }
      const adapter = createCodexAdapter({ root });
      const present = await adapter.inspect({ provider: "codex", nativeSessionId: UUID_A, cwd: "" });
      expect(present).toMatchObject({ verdict: "present" });
      expect(JSON.stringify(present)).not.toContain("SECRET_TITLE_SENTINEL");
      expect(await adapter.inspect({ provider: "codex", nativeSessionId: "../bad", cwd: "" })).toMatchObject({ verdict: "unknown", terminal: true });
      await writeFile(path.join(root, "state_6.sqlite"), "placeholder", "utf8");
      const newer = await adapter.inspect({ provider: "codex", nativeSessionId: UUID_A, cwd: "" });
      expect(newer).toMatchObject({ verdict: "unknown", terminal: true });
      expect((newer as { reason: string }).reason).toContain("state_6");
      await rm(path.join(root, "state_6.sqlite"));

      const busyRoot = path.join(dir, "busy");
      await mkdir(busyRoot, { recursive: true });
      const writer = new DatabaseSync(path.join(busyRoot, "state_5.sqlite"));
      try {
        writer.exec("PRAGMA journal_mode = DELETE; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT); BEGIN EXCLUSIVE");
        const busy = await createCodexAdapter({ root: busyRoot }).inspect({ provider: "codex", nativeSessionId: UUID_A, cwd: "" });
        expect(busy).toMatchObject({ verdict: "unknown", terminal: false });
      } finally {
        try { writer.exec("ROLLBACK"); } catch { /* ignore */ }
        writer.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
