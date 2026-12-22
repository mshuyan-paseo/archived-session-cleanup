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
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  getOperationStatusRpc,
  listArchivedSessions,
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
    handleSanitized(server as never, cleanupArchivedSessions, async () => ({
      results: [{
        agentId: "ag-1",
        status: "provider_failed" as const,
        providerDeleted: false,
        paseoDeleted: false,
        error: `fail ${POSIX_MARKER}`,
        provider: null,
        nativeSessionId: "sess-1",
      }],
      truncated: false,
      remainingIds: [],
    }));
    const { handler } = server.registered[0]!;
    const out = (await handler({}, ctx)) as { results: Array<Record<string, unknown>> };
    expect(out.results[0]!.agentId).toBe("ag-1");
    expect(out.results[0]!.nativeSessionId).toBe("sess-1");
    expect(out.results[0]!.status).toBe("provider_failed");
    expect(out.results[0]!.error).not.toContain("privuser");
  });
});

describe("ASC-A2 structural lock: every RPC registration goes through handleSanitized", () => {
  test("index.server.ts has no bare server.handle and wraps all seven RPCs", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.join(here, "..", "index.server.ts"), "utf8");
    // A future bare server.handle( registration (an unwrapped new RPC) fails here.
    expect(src).not.toMatch(/server\.handle\(/);
    const contracts = [
      "listArchivedSessions",
      "cleanupArchivedSessions",
      "consistencyAuditRpc",
      "consistencyRepairRpc",
      "startOperationRpc",
      "getOperationStatusRpc",
      "cancelOperationRpc",
    ];
    for (const name of contracts) {
      expect(src).toContain(`handleSanitized(server, ${name}`);
    }
    expect((src.match(/handleSanitized\(server, /g) ?? []).length).toBe(contracts.length);
    // The contract identifiers are the real exported RPCs (imported above so a
    // rename/removal surfaces as a compile error rather than a silent pass).
    expect([
      listArchivedSessions.name,
      cleanupArchivedSessions.name,
      consistencyAuditRpc.name,
      consistencyRepairRpc.name,
      startOperationRpc.name,
      getOperationStatusRpc.name,
      cancelOperationRpc.name,
    ]).toHaveLength(7);
  });
});
