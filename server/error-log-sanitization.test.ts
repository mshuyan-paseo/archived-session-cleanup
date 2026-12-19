import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import { createArchiveGuard } from "./safety/archive-guard";
import { createSessionObserver } from "./state/session-observer";
import type { PaseoAgentRecord } from "./paseo/gateway";

/**
 * Dispatch 65-A R2-G1-04 (C2): every ASC error-log exit must converge on the repo's
 * redact + length-cap contract. A raw Error object / unredacted message must never reach a
 * log call. These tests inject secret-bearing failures into REAL modules and capture the
 * logger arguments, asserting (a) no credential material survives and (b) only strings are
 * logged (never a raw Error object, whose .message/stack would bypass redaction).
 */

const SECRET =
  "dial failed: token=abc123secret Bearer eyJhbGciOi.verylongtoken https://user:pass123@host.example:6767/ws";

function expectSanitized(args: unknown[]) {
  // No raw Error/object may be passed straight to a log call.
  for (const arg of args) {
    expect(typeof arg).toBe("string");
  }
  const joined = args.map((a) => String(a)).join(" ");
  expect(joined).not.toContain("abc123secret");
  expect(joined).not.toContain("eyJhbGciOi.verylongtoken");
  expect(joined).not.toContain("pass123");
  expect(joined).not.toContain("user:pass123");
  expect(joined).toContain("<REDACTED>");
  // Length-capped (repo audit cap is 500; allow a small margin for the prefix/id args).
  expect(joined.length).toBeLessThanOrEqual(700);
}

describe("R2-G1-04 error-log exits converge on redact + cap", () => {
  test("archive-guard refresh failure logs a sanitized string, never the raw error", async () => {
    const captured: unknown[][] = [];
    const guard = createArchiveGuard({ logger: { warn: (...args: unknown[]) => captured.push(args) } });
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error(SECRET);
          },
          archive: async () => ({ archivedAt: "2026-12-20T00:00:00.000Z" }),
        }),
      },
    } as unknown as PaseoApi;
    const gateway = { listAgents: vi.fn(async () => []) } as never;
    const outcome = await guard.archiveAgentSafely({ paseo, gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(captured.length).toBeGreaterThan(0);
    for (const args of captured) expectSanitized(args);
  });

  test("session-observer resurrection dequeue failure logs a sanitized string", async () => {
    const captured: unknown[][] = [];
    const pendingStore = {
      get: () => ({ agentId: "revived" }),
      remove: async () => {
        throw new Error(SECRET);
      },
      add: async () => {},
      load: async () => {},
      list: () => [],
      setError: async () => {},
    };
    const observer = createSessionObserver({
      pendingStore: pendingStore as never,
      logger: { warn: (...args: unknown[]) => captured.push(args) },
    });
    const record = {
      id: "revived",
      provider: "codex",
      cwd: "x",
      workspaceId: null,
      title: null,
      archivedAt: null,
      persistence: null,
      runtimeInfo: null,
      labels: null,
      background: false,
      status: "idle",
      waitingOn: null,
      backgroundWork: null,
    } as PaseoAgentRecord;
    observer.applyUpdate(record);
    await new Promise((resolve) => setImmediate(resolve));
    expect(captured.length).toBeGreaterThan(0);
    for (const args of captured) expectSanitized(args);
  });
});
