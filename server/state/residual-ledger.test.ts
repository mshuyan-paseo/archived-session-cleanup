/**
 * Dispatch 232-B: v2 residual ledger persistence, lossless v1/v0.2 migration
 * and corrupt-file recovery. Replaces the removed v1 pending-store tests; all
 * fixtures live in os.tmpdir() and are removed afterwards.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createResidualLedger } from "../cleanup/ledger";

const NOW = () => new Date("2026-12-24T12:00:00.000Z");
const quiet = { warn: () => {} };

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `asc232-ledger-${prefix}-`));
}

describe("232-B v2 residual ledger migration", () => {
  it("migrates the v1 queue entry-by-entry behind a byte-exact backup; complete→pending, invalid→needs_attention", async () => {
    const dir = await tempDir("v1-mixed");
    try {
      const legacyPath = path.join(dir, "pending-native-cleanups.json");
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const legacy = {
        version: 1,
        items: [
          {
            agentId: "complete",
            provider: "dsh",
            nativeSessionId: "native-complete",
            cwd: "C:\\project",
            detectedAt: "2026-12-01T00:00:00.000Z",
            lastError: "previous failure",
          },
          {
            agentId: "empty-provider",
            provider: "",
            nativeSessionId: "native-empty-provider",
            cwd: "C:\\project",
            detectedAt: "2026-12-02T00:00:00.000Z",
            lastError: null,
          },
          { agentId: "missing-native", provider: "dsh", cwd: "C:\\project", detectedAt: "2026-12-03T00:00:00.000Z" },
          "corrupt-string-entry",
          null,
          [1, 2, 3],
          {
            agentId: "wrong-type",
            provider: "dsh",
            nativeSessionId: "native-wrong-type",
            cwd: 42,
            detectedAt: "2026-12-04T00:00:00.000Z",
            lastError: { not: "a string" },
          },
          {
            agentId: "last-complete",
            provider: "claude",
            nativeSessionId: "native-last",
            cwd: "",
            detectedAt: "",
            lastError: null,
          },
        ],
      };
      const raw = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n`, "utf8");
      await writeFile(legacyPath, raw);
      const ledger = createResidualLedger({ filePath, legacyFilePath: legacyPath, now: NOW, logger: quiet });
      await ledger.load();
      const records = ledger.committed().records;
      // Output count == input count; one malformed sibling never drops others.
      expect(records).toHaveLength(legacy.items.length);
      expect(ledger.committed().nextGeneration).toBe(legacy.items.length + 1);
      expect(records.map((r) => r.agentId)).toEqual([
        "complete",
        "empty-provider",
        "missing-native",
        "legacy-corrupt-4",
        "legacy-corrupt-5",
        "legacy-corrupt-6",
        "wrong-type",
        "last-complete",
      ]);
      expect(records[0]).toMatchObject({
        agentId: "complete",
        provider: "dsh",
        nativeSessionId: "native-complete",
        state: "pending",
        lastError: "previous failure",
        activeAttemptId: null,
        reason: null,
        residueLocations: [],
        legacyIndex: 0,
      });
      expect(records[1]).toMatchObject({ state: "needs_attention", lastError: null });
      expect(records[1]!.reason).toContain("provider");
      expect(records[1]!.residueLocations[0]).toMatchObject({ category: "legacy_queue" });
      expect(records[2]).toMatchObject({ state: "needs_attention", nativeSessionId: "" });
      expect(records[2]!.reason).toContain("nativeSessionId");
      for (const index of [3, 4, 5]) {
        expect(records[index]).toMatchObject({
          agentId: `legacy-corrupt-${index + 1}`,
          provider: "",
          nativeSessionId: "",
          state: "needs_attention",
        });
        expect(records[index]!.reason).toContain("损坏");
        expect(records[index]!.recordId).toMatch(/^r-00000\d-[0-9a-f-]{36}$/);
      }
      expect(records[6]).toMatchObject({ agentId: "wrong-type", state: "needs_attention" });
      expect(records[6]!.reason).toContain("cwd");
      expect(records[6]!.lastError).toBeNull();
      expect(records[7]).toMatchObject({ agentId: "last-complete", state: "pending" });

      // Backup is byte-exact, the old file is left untouched, and v2 holds the same records.
      expect(await readFile(legacyPath)).toEqual(raw);
      expect(ledger.backupPath).toBeTruthy();
      expect(ledger.backupPath!.startsWith(dir)).toBe(true);
      expect(await readFile(ledger.backupPath!)).toEqual(raw);
      const onDisk = JSON.parse(await readFile(filePath, "utf8"));
      expect(onDisk.version).toBe(2);
      expect(onDisk.records.map((r: { recordId: string }) => r.recordId)).toEqual(records.map((r) => r.recordId));

      // Later loads never re-import the old queue nor create another backup.
      const reopened = createResidualLedger({ filePath, legacyFilePath: legacyPath, now: NOW, logger: quiet });
      await reopened.load();
      expect(reopened.committed().records.map((r) => r.recordId)).toEqual(records.map((r) => r.recordId));
      expect((await readdir(dir)).filter((name) => name.includes("v1-backup"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("missing v2 adopts historical v0.2.0 pending_retry entries; provider:'' becomes needs_attention; legacy file untouched", async () => {
    const dir = await tempDir("v02");
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const v02Path = path.join(dir, "ledger.json");
      const v02 = {
        entries: [
          { nativeSyncState: "pending_retry", agentId: "old-ok", provider: "dsh", nativeSessionId: "native-old", cwd: "C:\\old", deletedAt: "2026-01-01T00:00:00.000Z", lastError: null },
          { nativeSyncState: "pending_retry", agentId: "old-empty-provider", provider: "", nativeSessionId: "native-empty", cwd: "C:\\old", updatedAt: "2026-01-02T00:00:00.000Z", lastError: "x" },
          { nativeSyncState: "already_clean", agentId: "ignored-state", provider: "dsh", nativeSessionId: "native-ignored" },
          { nativeSyncState: "pending_retry", agentId: "", provider: "dsh", nativeSessionId: "missing-agent" },
          { nativeSyncState: "pending_retry", agentId: "old-ok", provider: "dsh", nativeSessionId: "duplicate-later" },
        ],
      };
      const raw = `${JSON.stringify(v02, null, 2)}\n`;
      await writeFile(v02Path, raw, "utf8");
      const ledger = createResidualLedger({ filePath, now: NOW, logger: quiet });
      await ledger.load();
      const records = ledger.committed().records;
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        agentId: "old-ok",
        provider: "dsh",
        nativeSessionId: "native-old",
        detectedAt: "2026-01-01T00:00:00.000Z",
        state: "pending",
      });
      expect(records[1]).toMatchObject({ agentId: "old-empty-provider", state: "needs_attention", lastError: "x" });
      expect(records[1]!.reason).toContain("provider");
      expect(await readFile(v02Path, "utf8")).toBe(raw);
      expect(JSON.parse(await readFile(filePath, "utf8")).records).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("corrupt v2 is isolated byte-exact once, an empty v2 is persisted immediately and later restarts do not re-backup", async () => {
    const dir = await tempDir("v2-corrupt");
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const broken = Buffer.from([0x7b, 0x22, 0xff, 0x00, 0xc3, 0x28, 0x22, 0x3a]);
      await writeFile(filePath, broken);
      const warnings: string[] = [];
      const ledger = createResidualLedger({ filePath, now: NOW, logger: { warn: (...args: unknown[]) => warnings.push(args.join(" ")) } });
      await ledger.load();
      expect(ledger.committed()).toEqual({ version: 2, nextGeneration: 1, records: [] });
      expect(warnings.join(" ")).not.toContain(dir);
      const backups = (await readdir(dir)).filter((name) => name.includes("corrupt"));
      expect(backups).toHaveLength(1);
      expect(await readFile(path.join(dir, backups[0]!))).toEqual(broken);
      expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 2, nextGeneration: 1, records: [] });

      const again = createResidualLedger({ filePath, now: NOW, logger: { warn: () => {} } });
      await again.load();
      expect(again.backupPath).toBeNull();
      expect((await readdir(dir)).filter((name) => name.includes("corrupt"))).toHaveLength(1);
      // The recovered ledger is immediately usable.
      const created = await again.transact({
        type: "enqueue",
        item: { agentId: "after-recovery", provider: "dsh", nativeSessionId: "native-after", cwd: "C:\\x", detectedAt: NOW().toISOString(), lastError: null },
      });
      expect(created).toMatchObject({ applied: true, generation: 1 });
      expect(again.committed().records[0]).toMatchObject({ agentId: "after-recovery", state: "pending" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("write failure rejects transact and leaves committed state + disk unchanged; enqueue intent is retried later", async () => {
    const dir = await tempDir("write-fail");
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const ledger = createResidualLedger({ filePath, now: NOW, logger: quiet });
      await ledger.load();
      const first = await ledger.transact({
        type: "enqueue",
        item: { agentId: "committed", provider: "dsh", nativeSessionId: "native-committed", cwd: "C:\\x", detectedAt: NOW().toISOString(), lastError: null },
      });
      const before = await readFile(filePath);
      let fail = true;
      ledger.hooks.beforePersist = async (_next, command) => {
        if (fail && command !== "migration") throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      };
      await expect(
        ledger.transact({ type: "revokeForAgent", agentId: "committed", reason: "resurrected" }),
      ).rejects.toThrow("EPERM");
      expect(ledger.committed().records.map((r) => r.recordId)).toEqual([first.recordId]);
      expect(await readFile(filePath)).toEqual(before);

      // Failed enqueue stays as an in-memory intent and is assigned an official
      // generation on the next successful write; committed records are kept.
      await expect(
        ledger.transact({
          type: "enqueue",
          item: { agentId: "pending-intent", provider: "dsh", nativeSessionId: "native-intent", cwd: "C:\\x", detectedAt: NOW().toISOString(), lastError: null },
        }),
      ).rejects.toThrow("EPERM");
      expect(ledger.committed().records.map((r) => r.agentId)).toEqual(["committed"]);
      expect(ledger.pendingEnqueues).toHaveLength(1);
      fail = false;
      const second = await ledger.transact({
        type: "enqueue",
        item: { agentId: "next", provider: "dsh", nativeSessionId: "native-next", cwd: "C:\\x", detectedAt: NOW().toISOString(), lastError: null },
      });
      expect(second.applied).toBe(true);
      expect(ledger.pendingEnqueues).toEqual([]);
      const records = ledger.committed().records;
      expect(records.map((r) => r.agentId)).toEqual(["committed", "pending-intent", "next"]);
      expect(new Set(records.map((r) => r.generation)).size).toBe(3);
      expect(records[1]).toMatchObject({ agentId: "pending-intent", state: "pending" });
      const onDisk = JSON.parse(await readFile(filePath, "utf8"));
      expect(onDisk.records.map((r: { agentId: string }) => r.agentId)).toEqual(["committed", "pending-intent", "next"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("unreadable v2 (path occupied by a directory) rejects load without clobbering or guessing", async () => {
    const dir = await tempDir("unreadable");
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      // A directory at the ledger path makes readFile fail with EISDIR/EPERM:
      // content is unknown and must never be overwritten or treated as empty.
      await mkdir(filePath);
      const ledger = createResidualLedger({ filePath, now: NOW, logger: quiet });
      await expect(ledger.load()).rejects.toBeTruthy();
      expect(ledger.loaded).toBe(false);
      expect(ledger.committedState).toBeNull();
      await expect(ledger.transact({ type: "enqueue", item: { agentId: "x", provider: "dsh", nativeSessionId: "n", cwd: "", detectedAt: "", lastError: null } })).rejects.toBeTruthy();
      expect((await readdir(dir)).includes("residual-ledger.v2.json")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("R86 runtime ledger redaction: enqueue lastError, recordFailure lastError and markNeedsAttention reason/residue location are sanitized in memory and on disk", async () => {
    const dir = await tempDir("r86-redaction");
    try {
      const filePath = path.join(dir, "residual-ledger.v2.json");
      const ledger = createResidualLedger({ filePath, now: NOW, logger: quiet });
      await ledger.load();
      const enqueued = await ledger.transact({
        type: "enqueue",
        item: {
          agentId: "r86-enqueued",
          provider: "dsh",
          nativeSessionId: "native-r86-enqueued",
          cwd: "C:\\fixture",
          detectedAt: NOW().toISOString(),
          lastError: "upload failed token=sk-r86-enqueue-secret mail r86.enqueue@example.com",
        },
      });
      const failing = await ledger.transact({
        type: "enqueue",
        item: {
          agentId: "r86-failure",
          provider: "dsh",
          nativeSessionId: "native-r86-failure",
          cwd: "C:\\fixture",
          detectedAt: NOW().toISOString(),
          lastError: null,
        },
      });
      const failureRef = { recordId: failing.recordId!, generation: failing.generation! };
      await expect(
        ledger.transact({
          type: "recordFailure",
          ref: failureRef,
          lastError: "retry failed api_key=r86-api-key-secret PGPASSWORD=r86-pg-secret",
        }),
      ).resolves.toMatchObject({ applied: true });
      const attention = await ledger.transact({
        type: "enqueue",
        item: {
          agentId: "r86-attention",
          provider: "dsh",
          nativeSessionId: "native-r86-attention",
          cwd: "C:\\fixture",
          detectedAt: NOW().toISOString(),
          lastError: null,
        },
      });
      const attentionRef = { recordId: attention.recordId!, generation: attention.generation! };
      await expect(
        ledger.transact({
          type: "markNeedsAttention",
          ref: attentionRef,
          reason: "auth failed Bearer r86-bearer-reason-secret for owner r86.reason@example.com at C:\\Users\\r86reason\\profile",
          residues: [
            {
              category: "r86.redaction",
              location: "C:\\Users\\r86residue\\private\\session.db?token=r86-loc-secret",
            },
          ],
        }),
      ).resolves.toMatchObject({ applied: true });

      const sanitizedFailure = "retry failed api_key=<REDACTED> PGPASSWORD=<REDACTED>";
      const sanitizedReason = "auth failed Bearer <REDACTED> for owner <EMAIL> at 〔路径已脱敏〕";
      const sanitizedLocation = "〔路径已脱敏〕?token=<REDACTED>";
      const records = ledger.committed().records;
      const byAgent = (agentId: string) => records.find((record) => record.agentId === agentId)!;
      expect(byAgent("r86-enqueued")).toMatchObject({
        recordId: enqueued.recordId,
        state: "pending",
        lastError: "upload failed token=<REDACTED> mail <EMAIL>",
      });
      expect(byAgent("r86-failure")).toMatchObject({
        recordId: failureRef.recordId,
        state: "pending",
        activeAttemptId: null,
        lastError: sanitizedFailure,
      });
      expect(byAgent("r86-attention")).toMatchObject({
        recordId: attentionRef.recordId,
        state: "needs_attention",
        activeAttemptId: null,
        reason: sanitizedReason,
        residueLocations: [{ category: "r86.redaction", location: sanitizedLocation }],
        lastError: null,
      });
      const raw = await readFile(filePath, "utf8");
      const secrets = [
        "sk-r86-enqueue-secret",
        "r86.enqueue@example.com",
        "r86-api-key-secret",
        "r86-pg-secret",
        "r86-bearer-reason-secret",
        "r86.reason@example.com",
        "r86reason",
        "r86residue",
        "r86-loc-secret",
      ];
      for (const secret of secrets) expect(raw).not.toContain(secret);
      expect(raw).toContain("token=<REDACTED>");
      expect(raw).toContain("<EMAIL>");
      expect(raw).toContain("〔路径已脱敏〕");
      const onDisk = JSON.parse(raw) as { records: Array<Record<string, unknown>> };
      const diskByAgent = (agentId: string) => onDisk.records.find((record) => record.agentId === agentId)!;
      expect(diskByAgent("r86-enqueued").lastError).toBe("upload failed token=<REDACTED> mail <EMAIL>");
      expect(diskByAgent("r86-failure")).toMatchObject({ state: "pending", activeAttemptId: null, lastError: sanitizedFailure });
      expect(diskByAgent("r86-attention")).toMatchObject({
        state: "needs_attention",
        activeAttemptId: null,
        reason: sanitizedReason,
        residueLocations: [{ category: "r86.redaction", location: sanitizedLocation }],
      });
      // A fresh process reading the same file sees only the sanitized values.
      const reopened = createResidualLedger({ filePath, now: NOW, logger: quiet });
      await reopened.load();
      expect(reopened.committed().records).toEqual(records);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
