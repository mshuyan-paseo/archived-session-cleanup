/**
 * Dispatch 224-B / ASC-03 (migrated by 232-B to the v2 ledger): resurrection
 * revocation write failures are warned per session: first failure immediately,
 * then at most one heartbeat per 60 seconds carrying the suppressed count; a
 * successful revoke resets the streak; the key table is a bounded LRU.
 * The ledger command is the CAS `revokeForAgent(agentId, "resurrected")`; a
 * failed write leaves the committed record untouched and the live guard keeps
 * refusing.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { createResidualLedger, type ResidualLedger } from "../cleanup/ledger";
import type { PaseoAgentRecord } from "../paseo/gateway";
import { createSessionObserver } from "./session-observer";
import { createGenerationWarningThrottle } from "./warning-throttle";

const BASE = Date.parse("2026-12-24T00:00:00.000Z");
const NOW = () => new Date("2026-12-24T00:00:00.000Z");

function record(id: string): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\project",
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

function textOf(call: unknown[]): string {
  return call.map((arg) => String(arg)).join(" ");
}

/** Temp ledger with one pending record per id; `armed` fails revoke writes. */
async function makeLedger(
  ids: string[],
): Promise<{ ledger: ResidualLedger; dir: string; state: { armed: boolean; failCommand: string } }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asc232-throttle-"));
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: NOW,
    logger: { warn: () => {} },
  });
  await ledger.load();
  for (const id of ids) {
    await ledger.transact({
      type: "enqueue",
      item: {
        agentId: id,
        provider: "dsh",
        nativeSessionId: `native-${id}`,
        cwd: "C:\\project",
        detectedAt: "2026-12-24T00:00:00.000Z",
        lastError: null,
      },
    });
  }
  const state = { armed: true, failCommand: "revokeForAgent" };
  ledger.hooks.beforePersist = async (_next, command) => {
    if (state.armed && command !== "migration" && command.type === state.failCommand) {
      throw Object.assign(new Error("EACCES: persistence blocked"), { code: "EACCES" });
    }
  };
  return { ledger, dir, state };
}

const dshOnly = (provider: string) => (provider === "dsh" ? { hardDelete: true } : null);

describe("ASC-03 224-B (v2 ledger): resurrection revoke warning throttle", () => {
  test("intervalMs: 0 never suppresses a repeated failure, even within the same millisecond", () => {
    const throttle = createGenerationWarningThrottle({ intervalMs: 0 });
    expect(throttle.record("zero-window", "k", 1_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 1 });
    expect(throttle.record("zero-window", "k", 1_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 2 });
    expect(throttle.record("zero-window", "k", 1_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 3 });
    expect(throttle.record("zero-window", "k", 1_001)).toEqual({ emit: true, suppressedSinceLast: 0, total: 4 });
  });

  test("persistent ledger write failure warns immediately, then at most once per 60s with the suppressed count", async () => {
    let clock = BASE;
    const { ledger, dir } = await makeLedger(["revived"]);
    try {
      const warn = vi.fn();
      const observer = createSessionObserver({
        ledger,
        getAdapter: dshOnly,
        logger: { warn },
        now: () => new Date(clock),
      });
      const transact = vi.spyOn(ledger, "transact");
      for (const offset of [0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 120_000]) {
        clock = BASE + offset;
        observer.applyUpdate(record("revived"));
        await observer.flushResurrectionDequeues();
      }
      const revokes = transact.mock.calls.filter((call) => call[0].type === "revokeForAgent");
      expect(revokes).toHaveLength(9);
      expect(revokes.every((call) => call[0].type === "revokeForAgent" && call[0].agentId === "revived")).toBe(true);
      // Failed writes never remove the committed record.
      expect(ledger.committed().records).toMatchObject([{ agentId: "revived", state: "pending", activeAttemptId: null }]);
      // The synchronous live guard keeps refusing while the record remains.
      expect(observer.isStillAllowed({ origin: "residual", record: { agentId: "revived" } })).toBe(false);
      expect(warn).toHaveBeenCalledTimes(3);
      const first = textOf(warn.mock.calls[0]!);
      expect(first).toContain("resurrection revoke failed");
      expect(first).toContain("EACCES");
      expect(first).not.toContain("throttled");
      const second = textOf(warn.mock.calls[1]!);
      expect(second).toContain("resurrection revoke failed");
      expect(second).toContain("[throttled: 5 suppressed, total 7]");
      const third = textOf(warn.mock.calls[2]!);
      expect(third).toContain("[throttled: 1 suppressed, total 9]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a successful revoke resets the streak so a later failure warns immediately again", async () => {
    let clock = BASE;
    const { ledger, dir, state } = await makeLedger(["revived"]);
    try {
      const warn = vi.fn();
      const observer = createSessionObserver({
        ledger,
        getAdapter: dshOnly,
        logger: { warn },
        now: () => new Date(clock),
      });
      clock = BASE;
      observer.applyUpdate(record("revived"));
      await observer.flushResurrectionDequeues();
      expect(warn).toHaveBeenCalledTimes(1);
      clock = BASE + 1_000;
      observer.applyUpdate(record("revived"));
      await observer.flushResurrectionDequeues();
      expect(warn).toHaveBeenCalledTimes(1);
      // Persistence recovers: the revoke applies and removes the pending row.
      state.armed = false;
      clock = BASE + 2_000;
      observer.applyUpdate(record("revived"));
      await observer.flushResurrectionDequeues();
      expect(ledger.committed().records).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      // A new pending generation for the same id is revoked while failing again
      // well inside the original 60s window: the streak was reset, warns now.
      await ledger.transact({
        type: "enqueue",
        item: { agentId: "revived", provider: "dsh", nativeSessionId: "native-revived-2", cwd: "C:\\project", detectedAt: NOW().toISOString(), lastError: null },
      });
      state.armed = true;
      clock = BASE + 3_000;
      observer.applyUpdate(record("revived"));
      await observer.flushResurrectionDequeues();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(textOf(warn.mock.calls[1]!)).not.toContain("throttled");
      expect(ledger.committed().records).toMatchObject([{ agentId: "revived", state: "pending" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a different throttle key does not inherit an old failure streak", () => {
    const throttle = createGenerationWarningThrottle();
    expect(throttle.record("session", "gen-1", BASE)).toEqual({ emit: true, suppressedSinceLast: 0, total: 1 });
    expect(throttle.record("session", "gen-1", BASE + 1_000).emit).toBe(false);
    expect(throttle.record("session", "gen-2", BASE + 2_000)).toEqual({ emit: true, suppressedSinceLast: 0, total: 1 });
    throttle.resolve("session", "gen-1");
    // Resolving a non-current key is a no-op.
    expect(throttle.record("session", "gen-2", BASE + 3_000).emit).toBe(false);
    throttle.resolve("session", "gen-2");
    expect(throttle.record("session", "gen-2", BASE + 3_000).emit).toBe(true);
  });

  test("a different failure command is not blamed on the revoke streak", async () => {
    let clock = BASE;
    const { ledger, dir, state } = await makeLedger(["revived"]);
    try {
      const warn = vi.fn();
      const observer = createSessionObserver({
        ledger,
        getAdapter: dshOnly,
        logger: { warn },
        now: () => new Date(clock),
      });
      state.failCommand = "enqueue";
      observer.applyUpdate(record("revived"));
      // Revoke succeeds: the pending row is removed even though enqueue would fail.
      await observer.flushResurrectionDequeues();
      expect(warn).not.toHaveBeenCalled();
      expect(ledger.committed().records).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the throttle key table is bounded: the oldest session is evicted while recent sessions stay throttled", async () => {
    let clock = BASE;
    const count = 70;
    const ids = Array.from({ length: count }, (_, index) => `agent-${index}`);
    const { ledger, dir } = await makeLedger(ids);
    try {
      const warn = vi.fn();
      const observer = createSessionObserver({
        ledger,
        getAdapter: dshOnly,
        logger: { warn },
        now: () => new Date(clock),
      });
      for (const id of ids) observer.applyUpdate(record(id));
      await observer.flushResurrectionDequeues();
      expect(warn).toHaveBeenCalledTimes(count);
      clock = BASE + 1_000;
      // The oldest key was evicted from the bounded LRU, so it logs as fresh.
      observer.applyUpdate(record("agent-0"));
      await observer.flushResurrectionDequeues();
      expect(warn).toHaveBeenCalledTimes(count + 1);
      // The most recent key is still tracked and stays suppressed inside the window.
      observer.applyUpdate(record(`agent-${count - 1}`));
      await observer.flushResurrectionDequeues();
      expect(warn).toHaveBeenCalledTimes(count + 1);
      expect(ledger.committed().records).toHaveLength(count);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
