/**
 * Dispatch 144-M (ASC01–ASC04 + shared redaction adoption): every diagnostic exit of
 * archived-session-cleanup converges on the fleet shared module `shared/private-text-redaction.ts`
 * through the repo facade `shared/sanitize.ts`. These tests are written against the real exits:
 * the redaction contract loses no diagnostic reason, and no apostrophe/spaced path, prefixed-env
 * credential or e-mail sentinel survives.
 *
 * All disk fixtures are fresh mkdtemp directories under the OS temp dir and never touch real
 * session/provider directories; each test removes only its own mkdtemp directory after proving
 * its real path sits below the OS temp dir.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { ArchivedAgentRecord } from "./cleanup";
import { appendDeletionAuditEntry, defaultAuditLogPath, sanitizeAuditError } from "./audit/audit-log";
import { createResidualLedger } from "./cleanup/ledger";
import { createRecordEngine } from "./cleanup/record-engine";
import { cleanupResultFromReceipt } from "./service";
import { createArchiveGuard } from "./safety/archive-guard";
import { handleSanitized, redactDiagnosticFields } from "./rpc-sanitize";
import { dshAdapter } from "./adapters/dsh";
import { listArchivedSessions } from "../shared/contracts";
import { sanitizeDisplayError, sanitizeDisplayText, sanitizeErrorForLog } from "../shared/sanitize";

const PATH_PLACEHOLDER = "〔路径已脱敏〕";

/** Remove ONLY a directory this test created via mkdtemp under the OS temp dir. */
async function removeOwnTempDir(dir: string): Promise<void> {
  const [realDir, realTmp] = await Promise.all([realpath(dir), realpath(tmpdir())]);
  if (!realDir.startsWith(realTmp + path.sep)) {
    throw new Error(`refusing to remove non-temporary directory: ${realDir}`);
  }
  await rm(realDir, { recursive: true, force: true });
}

const FUNNELS: Array<[string, (input: string) => string]> = [
  ["sanitizeDisplayText", (input) => sanitizeDisplayText(input)],
  ["sanitizeDisplayError(Error)", (input) => sanitizeDisplayError(new Error(input), "fallback")],
  ["sanitizeErrorForLog(Error)", (input) => sanitizeErrorForLog(new Error(input))],
  ["sanitizeErrorForLog(string)", (input) => sanitizeErrorForLog(input)],
  ["sanitizeAuditError", (input) => sanitizeAuditError(input)!],
  ["RPC diagnostic field", (input) => String((redactDiagnosticFields({ error: input }) as { error: string }).error)],
];

function expectNoLeak(text: string, fragments: string[], label: string): void {
  for (const fragment of fragments) {
    expect(text, `${label}: "${fragment}" must not survive`).not.toContain(fragment);
  }
}

describe("144-M ASC01–ASC03: shared redaction at every diagnostic funnel", () => {
  test("ASC01: apostrophe paths with spaces and unquoted apostrophe paths are fully redacted", () => {
    const quoted = "ENOENT: no such file or directory, open 'C:\\Users\\O'Brien\\Family Photos\\report.txt'";
    const unquoted = "cannot open C:\\Users\\O'Brien\\secret-dir\\report.txt now";
    for (const [label, funnel] of FUNNELS) {
      const q = funnel(quoted);
      expect(q).toContain("ENOENT: no such file or directory");
      expect(q).toContain("open");
      expectNoLeak(q, ["O'Brien", "Brien", "Family Photos", "report.txt"], `${label}/quoted`);
      expect(funnel(q)).toBe(q);
      const u = funnel(unquoted);
      expect(u).toContain("cannot open");
      expectNoLeak(u, ["O'Brien", "Brien", "secret-dir", "report.txt"], `${label}/unquoted`);
      expect(funnel(u)).toBe(u);
    }
  });

  test("ASC02: colon-adjacent POSIX paths, file:/ and drive paths after a word are redacted while URLs survive", () => {
    const samples: Array<{ input: string; fragments: string[] }> = [
      { input: "open failed ENOENT:/opt/private-dir/secret.txt", fragments: ["/opt/private-dir/secret.txt", "private-dir", "secret.txt"] },
      { input: "detail:/home/alice/.ssh/id_rsa denied", fragments: ["/home/alice", "alice", ".ssh", "id_rsa"] },
      { input: "cannot open file:/home/alice/private.txt", fragments: ["file:/home/alice", "alice", "private.txt"] },
      { input: "failed at logC:\\private\\a.txt", fragments: ["logC:\\private", "a.txt"] },
    ];
    for (const [label, funnel] of FUNNELS) {
      for (const sample of samples) {
        const out = funnel(sample.input);
        expectNoLeak(out, sample.fragments, `${label} ${sample.input}`);
      }
      const url = funnel('failed to fetch "https://github.com/org/repo.git": connection timed out');
      expect(url).toContain('"https://github.com/org/repo.git"');
      expect(url).toContain("connection timed out");
    }
  });

  test("ASC03: real adapter diagnostics keep EACCES/scandir/SQLite reasons and quoted normal URLs stay intact", () => {
    const antigravity = "antigravity conversation scan failed: cannot access C:\\Users\\alice\\.antigravity\\conversation_summaries.db: EACCES: permission denied, scandir 'C:\\Users\\alice\\.antigravity'";
    for (const [label, funnel] of FUNNELS) {
      const out = funnel(antigravity);
      expect(out, label).toContain("antigravity conversation scan failed");
      expect(out, label).toContain("EACCES: permission denied");
      expect(out, label).toContain("scandir");
      expectNoLeak(out, ["alice", ".antigravity", "conversation_summaries.db"], label);
    }
    for (const [label, funnel] of FUNNELS) {
      const dsh = funnel("dsh: SQLite session backend detected at C:\\Users\\alice\\.dsh\\sessions\\.segments\\sessions.sqlite; the JSONL ephemeral-shell scan is withheld and native deletion is refused until the backend is adapted (fail-closed)");
      expect(dsh, label).toContain("SQLite session backend");
      expect(dsh, label).toContain("scan is withheld");
      expect(dsh, label).toContain("fail-closed");
      expectNoLeak(dsh, ["alice", ".segments", "sessions.sqlite"], label);
    }
  });

  test("ASC03 construction point: the real dsh SQLite-backend warning keeps its refusal guidance", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "asc-redaction-dsh-"));
    try {
      const sessionsRoot = path.join(home, ".dsh", "sessions");
      const backendDir = path.join(sessionsRoot, ".segments");
      await mkdir(backendDir, { recursive: true });
      await writeFile(path.join(backendDir, "sessions.sqlite"), "", "utf8");
      const result = await dshAdapter.scanEphemeralOrphans!({
        home,
        activeNativeSessionIds: { has: () => false, forFamily: () => new Set() } as never,
      });
      expect(result.warnings).toHaveLength(1);
      const warning = result.warnings[0]!;
      expect(warning).toContain("SQLite session backend");
      expect(warning).toContain("scan is withheld");
      expect(warning).toContain("native deletion is refused");
      expect(warning).toContain("fail-closed");
      expectNoLeak(warning, [home, ".segments", "sessions.sqlite"], "dsh warning");
      expect(warning).toContain(PATH_PLACEHOLDER);
    } finally {
      await removeOwnTempDir(home);
    }
  });
});

describe("144-M ASC04 + durable/persistent exits", () => {
  test("ASC04: a parsed-but-invalid legacy item is preserved as needs_attention; warning and persisted diagnostics never leak its cwd, credentials or e-mail", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "asc-redaction-queue-"));
    try {
      const dir = path.join(home, "plugin-data", "archived-session-cleanup");
      const legacyPath = path.join(dir, "pending-native-cleanups.json");
      const ledgerPath = path.join(dir, "residual-ledger.v2.json");
      await mkdir(dir, { recursive: true });
      const invalidItem = {
        agentId: "broken-item",
        provider: "codex",
        // nativeSessionId is intentionally missing so coerceItem rejects the item.
        cwd: "C:\\Users\\O'Brien\\My Project\\secret dir",
        detectedAt: "2026-12-23T00:00:00.000Z",
        lastError: "spawn failed PGPASSWORD=zq9-leak-77 token=abc123secret contact sentinel.person@example.invalid",
      };
      await writeFile(legacyPath, `${JSON.stringify({ version: 1, items: [invalidItem] })}\n`, "utf8");
      const warn = vi.fn();
      const ledger = createResidualLedger({ filePath: ledgerPath, legacyFilePath: legacyPath, logger: { warn } });
      await ledger.load();
      expect(warn).toHaveBeenCalled();
      const flat = warn.mock.calls.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
      expect(flat).toContain("needs_attention");
      expectNoLeak(flat, ["O'Brien", "My Project", "secret dir", "zq9-leak-77", "abc123secret", "sentinel.person@example.invalid"], "ASC04 warn");
      expect(flat).not.toContain(home);
      const records = ledger.committed().records;
      expect(records).toMatchObject([{ agentId: "broken-item", state: "needs_attention" }]);
      const persistedError = records[0]!.lastError ?? "";
      expect(persistedError).toContain("spawn failed");
      expectNoLeak(persistedError, ["zq9-leak-77", "abc123secret", "sentinel.person@example.invalid"], "persisted lastError");
      expect(persistedError).toContain("<REDACTED>");
      expect(persistedError).toContain("<EMAIL>");
    } finally {
      await removeOwnTempDir(home);
    }
  });

  test("144-M: the durable audit trail redacts apostrophe/spaced paths and prefixed-env credentials while keeping the reason", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "asc-redaction-audit-"));
    try {
      const filePath = defaultAuditLogPath(home);
      const raw = "EACCES: permission denied, open 'C:\\Users\\O'Brien\\My Project\\secret dir\\report.txt'; PGPASSWORD=zq9-leak-77 retry later";
      await appendDeletionAuditEntry(
        {
          timestamp: "2026-12-23T00:00:00.000Z",
          source: "cleanup_rpc",
          category: "archivedSessions",
          targetId: "agent-1",
          provider: "codex",
          nativeSessionId: "native-1",
          status: "failed",
          error: raw,
        },
        { paseoHome: home },
      );
      const parsed = JSON.parse((await readFile(filePath, "utf8")).trim()) as { error: string; targetId: string };
      expect(parsed.targetId).toBe("agent-1");
      expect(parsed.error).toContain("EACCES: permission denied");
      expect(parsed.error).toContain("retry later");
      expectNoLeak(parsed.error, ["O'Brien", "Brien", "My Project", "secret dir", "report.txt", "zq9-leak-77"], "audit trail");
      expect(parsed.error).toContain(PATH_PLACEHOLDER);
      expect(parsed.error).toContain("<REDACTED>");
    } finally {
      await removeOwnTempDir(home);
    }
  });
});

describe("144-M end-to-end: real exits keep the failure reason and never leak sentinels", () => {
  test("E2E log exit: archive-guard refresh failure log drops spaced/apostrophe paths and PGPASSWORD while keeping the refusal reason", async () => {
    const captured: unknown[][] = [];
    const guard = createArchiveGuard({ logger: { warn: (...args: unknown[]) => captured.push(args) } });
    const raw = "EACCES: permission denied, open 'C:\\Users\\O'Brien\\My Project\\secret dir\\report.txt'; PGPASSWORD=zq9-leak-77";
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error(raw);
          },
          archive: async () => ({ archivedAt: "2026-12-23T00:00:00.000Z" }),
        }),
      },
    } as unknown as PaseoApi;
    const outcome = await guard.archiveAgentSafely({ paseo, gateway: { listAgents: vi.fn(async () => []) } as never, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(captured.length).toBeGreaterThan(0);
    for (const args of captured) for (const arg of args) expect(typeof arg).toBe("string");
    const flat = captured.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
    expect(flat).toContain("refresh failed; refusing archive (fail-closed)");
    expect(flat).toContain("EACCES: permission denied");
    expectNoLeak(flat, ["O'Brien", "Brien", "My Project", "secret dir", "report.txt", "zq9-leak-77"], "archive-guard log");
    expect(flat).toContain(PATH_PLACEHOLDER);
    expect(flat).toContain("<REDACTED>");
  });

  test("E2E UI/result exit: a real cleanup provider failure keeps its reason while dropping spaced/apostrophe paths and PGPASSWORD", async () => {
    const raw = "agy conversations clean failed: cannot remove 'C:\\Users\\O'Brien\\My Project\\secret dir\\session.db': EACCES: permission denied PGPASSWORD=zq9-leak-77";
    const rec = {
      id: "a1",
      provider: "antigravity",
      cwd: "x",
      archivedAt: "2026-12-23T00:00:00.000Z",
      persistence: { provider: "antigravity", sessionId: "11111111-2222-3333-4444-555555555555" },
    } as ArchivedAgentRecord;
    const dir = await mkdtemp(path.join(tmpdir(), "asc-redaction-engine-"));
    let receipt;
    try {
      const ledger = createResidualLedger({ filePath: path.join(dir, "residual-ledger.v2.json"), logger: { warn: () => {} } });
      await ledger.load();
      const adapter = {
        id: "antigravity",
        matches: (provider: string) => provider === "antigravity",
        hardDelete: true,
        inspect: async () => ({ verdict: "present" as const, residues: [{ category: "antigravity.summary_row", location: "conversation_summaries.db" }] }),
        purge: async () => {
          throw new Error(raw);
        },
      };
      const engine = createRecordEngine({
        ledger,
        getAdapter: (provider) => (provider === "antigravity" ? (adapter as never) : null),
        guardArchived: async () => ({ ok: true }),
        deletePaseoAgent: async () => {},
      });
      receipt = await engine.cleanupArchived(rec);
    } finally {
      await removeOwnTempDir(dir);
    }
    const result = cleanupResultFromReceipt(receipt, rec);
    expect(result.status).toBe("provider_failed");
    expect(receipt.status).toBe("failed");
    for (const text of [String(receipt.error), String(result.error)]) {
    expect(text).toContain("agy conversations clean failed");
    expect(text).toContain("EACCES: permission denied");
    expectNoLeak(text, ["O'Brien", "Brien", "My Project", "secret dir", "session.db", "zq9-leak-77"], "cleanup result.error");
    expect(text).toContain(PATH_PLACEHOLDER);
    expect(text).toContain("<REDACTED>");
    }
  });

  test("E2E RPC exit: a thrown real RPC failure is redacted at the registration boundary while keeping its code and reason", async () => {
    const registered: Array<{ handler: (i: unknown, c: unknown) => unknown }> = [];
    const server = { handle: (_contract: unknown, handler: (i: unknown, c: unknown) => unknown) => registered.push({ handler }) };
    const raw = "EACCES: permission denied, open 'C:\\Users\\O'Brien\\My Project\\secret dir\\report.txt'; PGPASSWORD=zq9-leak-77";
    handleSanitized(server as never, listArchivedSessions, async () => {
      throw Object.assign(new Error(raw), { code: "EACCES" });
    });
    const handler = registered[0]!.handler;
    let caught: (Error & { code?: string }) | undefined;
    try {
      await handler({}, {});
    } catch (error) {
      caught = error as Error & { code?: string };
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.code).toBe("EACCES");
    const message = String(caught?.message);
    expect(message).toContain("EACCES: permission denied");
    expectNoLeak(message, ["O'Brien", "Brien", "My Project", "secret dir", "report.txt", "zq9-leak-77"], "RPC thrown message");
    expect(message).toContain(PATH_PLACEHOLDER);
    expect(message).toContain("<REDACTED>");
  });
});
