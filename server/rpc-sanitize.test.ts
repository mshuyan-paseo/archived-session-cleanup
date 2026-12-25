/**
 * ASC-A2 (dispatch 140-B) contract-level leak tests for the RPC sanitizing
 * boundary and the home-path redaction core.
 *
 * Unified approach item 4: every RPC's throw / return is exercised with a
 * private-path marker; the marker must never survive outside the explicitly
 * listed FUNCTIONAL fields. The structural lock at the bottom proves every RPC
 * registration in index.server.ts goes through `handleSanitized`, so a future
 * bare `server.handle` registration (an unwrapped new RPC) turns it red.
 *
 * Markers use other-user home shapes (`C:\Users\privuser`, `/home/privuser`)
 * that the redaction's generic rules catch deterministically on every platform,
 * independent of the real os.homedir().
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import {
  SANITIZED_RPC,
  handleSanitized,
  redactDiagnosticFields,
  sanitizeThrownError,
} from "./rpc-sanitize";
import { redactHomePath } from "../shared/sanitize";
import {
  cancelOperationRpc,
  getOperationStatusRpc,
  listArchivedSessions,
  recheckResidualRpc,
  startOperationRpc,
} from "../shared/contracts";

const WIN_MARKER = "C:\\Users\\privuser\\secret-dir";
const POSIX_MARKER = "/home/privuser/secret-dir";

describe("redactHomePath: shared mode-home normalization (whole-span, custom home / slashes / case / boundary)", () => {
  // Dispatch 144-M: redactHomePath now delegates to the fleet shared scanner
  // (mode "home"). The shared strong contract replaces the WHOLE home-class path
  // span with `~` — old `~\proj` / `~/.dsh/x` suffix fragments are no longer kept.
  test("redacts the injected Windows home case-insensitively with either separator", () => {
    const home = "C:\\Users\\Alice";
    // Shared strong semantics: the whole home-class path span (greedy unquoted tail included)
    // becomes `~`; a quoted path keeps its quotes and surrounding words.
    expect(redactHomePath("open C:\\Users\\Alice\\proj failed", home)).toBe("open ~");
    expect(redactHomePath("open c:/users/alice/proj failed", home)).toBe("open ~");
    expect(redactHomePath("open 'C:\\Users\\Alice\\proj' failed", home)).toBe("open '~' failed");
  });

  test("redacts the injected POSIX home keeping case", () => {
    const home = "/home/alice";
    expect(redactHomePath("read /home/alice/.dsh/x failed", home)).toBe("read ~");
    // The generic other-user rule also redacts any /home/<name> segment.
    expect(redactHomePath("read /home/Alice/.dsh/x failed", home)).toBe("read ~");
    // The INJECTED-home rule itself is case-sensitive on POSIX: a custom home
    // outside the generic /home,/Users shapes only matches its exact case.
    expect(redactHomePath("/data/alice/x", "/data/alice")).toBe("~");
    expect(redactHomePath("/data/Alice/x", "/data/alice")).toBe("/data/Alice/x");
  });

  test("redacts home-shaped trees and preserves unrelated non-home text", () => {
    // Shared mode-home treats a home-shaped drive tree as private and over-redacts a
    // similar sibling segment (Alice vs Alice2) rather than risk leaking a fragment.
    const home = "D:\\home\\alice";
    expect(redactHomePath("D:\\home\\alice2\\proj", home)).toBe("~");
    expect(redactHomePath("D:\\home\\alice\\proj", home)).toBe("~");
  });

  test("redacts other users' home segments generically on both platforms", () => {
    expect(redactHomePath(WIN_MARKER, "C:\\Users\\SomeoneElse")).toBe("~");
    expect(redactHomePath(POSIX_MARKER, "/home/someoneelse")).toBe("~");
    expect(redactHomePath("/Users/privuser/x", "/Users/other")).toBe("~");
  });

  test("leaves non-home text untouched", () => {
    expect(redactHomePath("E:\\ai-workspace\\repo", "C:\\Users\\Alice")).toBe("E:\\ai-workspace\\repo");
    expect(redactHomePath("plain error text", "C:\\Users\\Alice")).toBe("plain error text");
  });
});

describe("sanitizeThrownError: redact message, preserve type / code / fixed wording", () => {
  test("redacts home + credential material but keeps the Error instance, name and code", () => {
    const err = Object.assign(new Error(`EACCES: permission denied, open '${WIN_MARKER}' token=sk-SECRET1234567890abcdef`), {
      name: "FsError",
      code: "EACCES",
    });
    const out = sanitizeThrownError(err);
    expect(out).toBe(err); // same instance preserved
    expect((out as Error).name).toBe("FsError");
    expect((out as { code?: string }).code).toBe("EACCES");
    expect((out as Error).message).not.toContain("privuser");
    expect((out as Error).message).not.toContain("sk-SECRET1234567890abcdef");
    expect((out as Error).message).toContain("EACCES");
  });

  test("a fixed Chinese conflict message passes through verbatim (no home/secret to redact)", () => {
    const msg = "已有任务正在运行，请等待当前任务完成或取消后再试";
    const out = sanitizeThrownError(new Error(msg)) as Error;
    expect(out.message).toBe(msg);
  });

  test("a cancellation-type error keeps its class (never downgraded)", () => {
    class QueryCancelled extends Error {
      constructor() {
        super("the query was cancelled by the host");
        this.name = "QueryCancelled";
      }
    }
    const out = sanitizeThrownError(new QueryCancelled());
    expect(out).toBeInstanceOf(QueryCancelled);
    expect((out as Error).name).toBe("QueryCancelled");
  });
});

describe("redactDiagnosticFields: diagnostic redacted, FUNCTIONAL fields preserved", () => {
  test("redacts error/detail/lastError/message/warnings but keeps ids/cwd/title/paths", () => {
    const value = {
      agentId: "ag-1",
      cwd: WIN_MARKER, // functional operation path — preserved
      title: `session in ${POSIX_MARKER}`, // functional display title — preserved
      nativeSessionId: "sess-1",
      error: `failed at ${WIN_MARKER}`,
      detail: `detail ${POSIX_MARKER}`,
      lastError: `last ${WIN_MARKER}`,
      warnings: [`warn ${POSIX_MARKER}`, "clean warning"],
      nested: { message: `nested ${WIN_MARKER}`, targetId: "t-1" },
    };
    const out = redactDiagnosticFields(value) as Record<string, unknown>;
    expect(out.cwd).toBe(WIN_MARKER);
    expect(out.title).toBe(value.title);
    expect(out.agentId).toBe("ag-1");
    expect(out.nativeSessionId).toBe("sess-1");
    expect(out.error).not.toContain("privuser");
    expect(out.detail).not.toContain("privuser");
    expect(out.lastError).not.toContain("privuser");
    expect((out.warnings as string[])[0]).not.toContain("privuser");
    expect((out.warnings as string[])[1]).toBe("clean warning");
    expect((out.nested as Record<string, unknown>).message).not.toContain("privuser");
    expect((out.nested as Record<string, unknown>).targetId).toBe("t-1");
  });

  test("229-5 redacts reason at the top level and nested in receipts, repair rows and residual audit rows; machine tokens stay intact", () => {
    const winReason = `refused to clean ${WIN_MARKER}\\state_5.sqlite PGPASSWORD=reason-pg-secret-77 token=reason-token-88`;
    const posixReason = `adapter refusal at ${POSIX_MARKER}/session.db password=reason-pass-55 contact reason@example.invalid`;
    const value = {
      reason: winReason,
      // Top-level residual audit row (ConsistencyAuditReport.uncleanedNativeResiduals[]).
      uncleanedNativeResiduals: [
        {
          agentId: "attention-agent",
          provider: "codex",
          nativeSessionId: "native-1",
          detectedAt: "2026-12-24T00:00:00.000Z",
          lastError: null,
          ref: { recordId: "r-000001-11111111-1111-4111-8111-111111111111", generation: 1 },
          state: "needs_attention",
          reason: winReason,
          residueLocations: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
        },
      ],
      // Authoritative engine receipt nested in a cleanup result row.
      results: [
        {
          agentId: "ag-1",
          status: "provider_failed",
          providerDeleted: false,
          paseoDeleted: false,
          error: null,
          provider: "codex",
          nativeSessionId: "native-1",
          receipt: {
            targetId: "ag-1",
            status: "needs_attention",
            providerDeleted: false,
            paseoDeleted: false,
            nativeClean: false,
            error: null,
            reason: posixReason,
            residues: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
          },
        },
      ],
      // RepairResult rows for residuals (preview/executed) carry both a
      // top-level reason and a nested receipt.reason.
      repair: {
        results: [
          {
            category: "uncleanedNativeResiduals",
            targetId: "attention-agent",
            action: "清理原生会话残余",
            status: "skipped",
            error: null,
            reason: posixReason,
            receipt: {
              targetId: "attention-agent",
              status: "needs_attention",
              providerDeleted: false,
              paseoDeleted: false,
              nativeClean: false,
              error: null,
              reason: winReason,
            },
          },
        ],
      },
      // A nested diagnostic message/summary is still redacted as before.
      summary: { reason: `nested summary ${POSIX_MARKER} token=reason-summary-token-66`, targetId: "functional-id" },
      // Credential-only / e-mail-only diagnostic reasons (no path prefix that
      // could absorb the remainder) prove the positive placeholders too.
      credentialReason: { reason: "upload failed PGPASSWORD=reason-pg-secret-77 token=reason-token-88" },
      emailReason: { reason: "notify reason@example.invalid failed" },
    };
    const out = redactDiagnosticFields(value) as {
      reason: string;
      uncleanedNativeResiduals: Array<Record<string, unknown>>;
      results: Array<{ receipt: Record<string, unknown> }>;
      repair: { results: Array<{ reason: string; receipt: Record<string, unknown> }> };
      summary: { reason: string; targetId: string };
      credentialReason: { reason: string };
      emailReason: { reason: string };
    };
    const secrets = [
      "privuser",
      "secret-dir",
      "reason-pg-secret-77",
      "reason-token-88",
      "reason-pass-55",
      "reason@example.invalid",
      "reason-summary-token-66",
    ];
    const topReason = out.reason;
    const residualReason = String(out.uncleanedNativeResiduals[0]!.reason);
    const resultReceiptReason = String(out.results[0]!.receipt.reason);
    const repairReason = out.repair.results[0]!.reason;
    const repairReceiptReason = String(out.repair.results[0]!.receipt.reason);
    const summaryReason = out.summary.reason;
    for (const text of [topReason, residualReason, resultReceiptReason, repairReason, repairReceiptReason, summaryReason]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).toContain("〔路径已脱敏〕");
    }
    // The path-bearing reasons above are already fully absorbed at the path
    // placeholder (so no trailing credential survives either).
    const credentialReason = out.credentialReason.reason;
    expect(credentialReason).not.toContain("reason-pg-secret-77");
    expect(credentialReason).not.toContain("reason-token-88");
    expect(credentialReason).toContain("<REDACTED>");
    const emailReason = out.emailReason.reason;
    expect(emailReason).not.toContain("reason@example.invalid");
    expect(emailReason).toContain("<EMAIL>");
    // FUNCTIONAL fields nested beside the redacted reasons stay intact.
    expect(out.uncleanedNativeResiduals[0]).toMatchObject({
      agentId: "attention-agent",
      state: "needs_attention",
      ref: { recordId: "r-000001-11111111-1111-4111-8111-111111111111", generation: 1 },
      residueLocations: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
    });
    expect(out.results[0]!.receipt).toMatchObject({
      targetId: "ag-1",
      status: "needs_attention",
      residues: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
    });
    expect(out.summary.targetId).toBe("functional-id");
    // Machine tokens / plain Chinese reasons are not mangled by adding `reason`
    // to the diagnostic key set.
    for (const token of [
      "provider_shared",
      "provider_unsupported",
      "not_found",
      "not_archived",
      "persistence",
      "pending",
      "purging",
      "needs_attention",
      "residue_present",
      "inspect_retryable",
      "not_needs_attention",
      "stale",
      "state",
      "guard",
      "cancelled",
      "not_allowed",
      "SQLITE_BUSY",
      "没有可用的 transcript 锚点，拒绝破坏性删除",
    ]) {
      expect((redactDiagnosticFields({ reason: token }) as { reason: string }).reason).toBe(token);
    }
  });
});

describe("handleSanitized: the registration boundary wraps throws and returns", () => {
  function fakeServer() {
    const registered: Array<{ contract: unknown; handler: (i: unknown, c: unknown) => unknown }> = [];
    return {
      registered,
      handle(contract: unknown, handler: (i: unknown, c: unknown) => unknown) {
        registered.push({ contract, handler });
      },
    };
  }
  const ctx = {} as never;

  test("a thrown marker error is sanitized and keeps its code; the handler is marked", async () => {
    const server = fakeServer();
    handleSanitized(server as never, listArchivedSessions, async () => {
      throw Object.assign(new Error(`boom ${WIN_MARKER}`), { code: "EBOOM" });
    });
    const { handler } = server.registered[0]!;
    expect((handler as unknown as Record<symbol, unknown>)[SANITIZED_RPC]).toBe(true);
    await expect(handler({}, ctx)).rejects.toMatchObject({ code: "EBOOM" });
    await expect(handler({}, ctx)).rejects.toSatisfy((e: Error) => !e.message.includes("privuser"));
  });

  test("a returned marker in diagnostic fields is redacted; functional fields survive", async () => {
    const server = fakeServer();
    // 240-J: the background-operation path is the only cleanup surface, so the
    // returned diagnostic marker is exercised through op.status carrying the
    // cleanupResults rows in its snapshot.
    handleSanitized(server as never, getOperationStatusRpc, async () => ({
      operation: {
        id: "op-1",
        kind: "cleanup" as const,
        status: "completed" as const,
        startedAt: "2026-12-25T00:00:00.000Z",
        finishedAt: "2026-12-25T00:00:01.000Z",
        cancelRequested: false,
        progress: { phase: "finalizing" as const, processed: 1, total: 1, succeeded: 0, skipped: 0, failed: 1, detail: null },
        error: null,
        auditReport: null,
        repairReport: null,
        cleanupResults: [{
          agentId: "ag-1",
          status: "provider_failed" as const,
          providerDeleted: false,
          paseoDeleted: false,
          error: `fail ${POSIX_MARKER}`,
          provider: null,
          nativeSessionId: "sess-1",
        }],
        agentIds: ["ag-1"],
      },
    }));
    const { handler } = server.registered[0]!;
    const out = (await handler({}, ctx)) as {
      operation: { cleanupResults: Array<Record<string, unknown>>; agentIds: string[] };
    };
    const row = out.operation.cleanupResults[0]!;
    expect(row.agentId).toBe("ag-1");
    expect(row.nativeSessionId).toBe("sess-1");
    expect(row.status).toBe("provider_failed");
    expect(row.error).not.toContain("privuser");
    expect(row.error).toContain("〔路径已脱敏〕");
    expect(out.operation.agentIds).toEqual(["ag-1"]);
  });

  test("229-5 handler boundary: reason inside recheck receipt / cleanup result / repair row is redacted before leaving the RPC", async () => {
    const server = fakeServer();
    handleSanitized(server as never, recheckResidualRpc, async (input) => ({
      receipt: {
        targetId: "attention-agent",
        ref: { recordId: input.recordId, generation: input.generation },
        status: "needs_attention" as const,
        providerDeleted: false,
        paseoDeleted: false,
        nativeClean: false,
        error: null,
        reason: `schema refusal at ${WIN_MARKER}\\state_5.sqlite PGPASSWORD=handler-reason-secret-77`,
        residues: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
      },
    }));
    const { handler } = server.registered[0]!;
    const out = (await handler(
      { recordId: "r-000001-11111111-1111-4111-8111-111111111111", generation: 1 },
      ctx,
    )) as { receipt: Record<string, unknown> };
    const reason = String(out.receipt.reason);
    expect(reason).not.toContain("privuser");
    expect(reason).not.toContain("secret-dir");
    expect(reason).not.toContain("handler-reason-secret-77");
    expect(reason).toContain("〔路径已脱敏〕");
    // Functional receipt identity/residue labels are preserved.
    expect(out.receipt).toMatchObject({
      targetId: "attention-agent",
      ref: { recordId: "r-000001-11111111-1111-4111-8111-111111111111", generation: 1 },
      status: "needs_attention",
      residues: [{ category: "codex.state_db", location: "state_5.sqlite:threads(id)" }],
    });
  });
});

describe("ASC-A2 structural lock: every RPC registration goes through handleSanitized", () => {
  test("index.server.ts has no bare server.handle and wraps the five remaining RPCs (240-J / 240-J-r2 removed legacy cleanup, audit and repair)", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.join(here, "..", "index.server.ts"), "utf8");
    // A future bare server.handle( registration (an unwrapped new RPC) fails here.
    expect(src).not.toMatch(/server\.handle\(/);
    const contracts = [
      "listArchivedSessions",
      "startOperationRpc",
      "getOperationStatusRpc",
      "cancelOperationRpc",
      "recheckResidualRpc",
    ];
    for (const name of contracts) {
      expect(src).toContain(`handleSanitized(server, ${name}`);
    }
    expect((src.match(/handleSanitized\(server, /g) ?? []).length).toBe(contracts.length);
    // The contract identifiers are the real exported RPCs (imported above so a
    // rename/removal surfaces as a compile error rather than a silent pass).
    expect([
      listArchivedSessions.name,
      startOperationRpc.name,
      getOperationStatusRpc.name,
      cancelOperationRpc.name,
      recheckResidualRpc.name,
    ]).toHaveLength(5);
    // 240-J / 240-J-r2: the retired synchronous mutating RPCs must never come
    // back silently; only fast read-only helpers and op.* stay registered.
    for (const forbidden of [
      "cleanupArchivedSessions",
      "consistencyAuditRpc",
      "consistencyRepairRpc",
      "archived-cleanup.cleanup",
      "archived-cleanup.audit",
      "archived-cleanup.repair",
    ]) {
      expect(src).not.toContain(forbidden);
    }
    expect(src).toContain("recheckResidualRpc");
  });
});
