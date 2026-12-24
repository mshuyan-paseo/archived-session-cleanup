/**
 * 232-B: pure in-memory session-observer behaviour (index, hooks, layer-1
 * sharing, snapshot pruning) on the v2 ledger. Enqueue/revoke/own-deletion/
 * isStillAllowed timing live in server/cleanup/observer-ledger-232.test.ts and
 * the warning throttle in fix224b-asc-warning-throttle.test.ts.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createResidualLedger } from "../cleanup/ledger";
import type { PaseoAgentRecord } from "../paseo/gateway";
import { createSessionObserver } from "./session-observer";

const NOW = () => new Date("2026-12-24T00:00:00.000Z");

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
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
    ...overrides,
  };
}

async function tempLedger() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asc232-observer-basic-"));
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: NOW,
    logger: { warn: () => {} },
  });
  return { dir, ledger };
}

describe("232-B session observer (memory index + layer-1 protection)", () => {
  it("snapshot/update extract native ids through the registry and hooks register agents before events arrive", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} } });
      observer.applySnapshot([
        record("a1", { persistence: { provider: "dsh", sessionId: "plugin:{\"version\":1,\"data\":{\"sessionId\":\"native-wrapped\"}}" } }),
        record("a2", { archivedAt: "2026-12-20T00:00:00.000Z" }),
      ]);
      expect(observer.get("a1")?.nativeSessionId).toBe("native-wrapped");
      expect(observer.get("a2")?.archivedAt).toBe("2026-12-20T00:00:00.000Z");
      observer.noteCreated({ id: "new", provider: "dsh", cwd: "C:\\new" } as never);
      observer.noteOpened({ agentId: "opened", provider: "dsh", cwd: "C:\\opened" } as never);
      expect(observer.get("new")).toMatchObject({ provider: "dsh", archivedAt: null, nativeSessionId: null });
      expect(observer.get("opened")).toMatchObject({ provider: "dsh", archivedAt: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("partial hook payloads never erase a known native id or archived state", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} } });
      observer.applySnapshot([record("a1", { archivedAt: "2026-12-20T00:00:00.000Z" })]);
      observer.noteOpened({ agentId: "a1", provider: "dsh", cwd: "C:\\moved" } as never);
      expect(observer.get("a1")).toMatchObject({
        nativeSessionId: "native-a1",
        archivedAt: "2026-12-20T00:00:00.000Z",
        cwd: "C:\\moved",
      });
      observer.noteCreated({ id: "a1", provider: "dsh", cwd: "C:\\moved" } as never);
      expect(observer.get("a1")?.nativeSessionId).toBe("native-a1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("IRON RULE: snapshots, updates, hooks, pruning and archive transitions perform zero ledger/disk I/O", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const transact = vi.spyOn(ledger, "transact");
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} } });
      observer.applySnapshot([
        record("keep"),
        record("gone", { archivedAt: "2026-12-20T00:00:00.000Z" }),
      ]);
      observer.applyUpdate(record("keep", { archivedAt: "2026-12-21T00:00:00.000Z" }));
      observer.applyUpdate(record("keep", { archivedAt: null }));
      observer.noteCreated({ id: "fresh", provider: "dsh", cwd: "C:\\x" } as never);
      observer.noteOpened({ agentId: "fresh", provider: "dsh", cwd: "C:\\x" } as never);
      // Reconnect snapshot prunes stale entries (memory only).
      observer.applySnapshot([record("fresh")]);
      expect(observer.get("keep")).toBeUndefined();
      expect(observer.get("gone")).toBeUndefined();
      expect(observer.entries().map((entry) => entry.agentId)).toEqual(["fresh"]);
      expect(observer.isNativeSessionShared("dsh", "native-keep", "fresh")).toBe(false);
      expect(transact).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an empty snapshot clears the whole index without any queue write", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const transact = vi.spyOn(ledger, "transact");
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} }, now: NOW });
      observer.applySnapshot([record("a1"), record("a2")]);
      observer.applySnapshot([]);
      expect(observer.entries()).toEqual([]);
      expect(transact).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("external deletion enqueues real metadata once; duplicates, unknown ids and no-native agents never enqueue", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} }, now: NOW });
      observer.applySnapshot([record("a1"), record("no-native", { persistence: null, runtimeInfo: null })]);
      await observer.handleDeletion("a1");
      await observer.handleDeletion("a1");
      await observer.handleDeletion("unknown");
      await observer.handleDeletion("no-native");
      expect(ledger.committed().records).toHaveLength(1);
      expect(ledger.committed().records[0]).toMatchObject({
        agentId: "a1",
        provider: "dsh",
        nativeSessionId: "native-a1",
        cwd: "C:\\project",
        detectedAt: NOW().toISOString(),
        lastError: null,
        state: "pending",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("providers without hardDelete support never enqueue", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({
        ledger,
        getAdapter: () => ({ hardDelete: false }),
        logger: { warn: () => {} },
      });
      observer.applySnapshot([record("a1")]);
      await observer.handleDeletion("a1");
      expect(ledger.committed().records).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("LAYER 1: a native session shared with another live session never enqueues (aliases share a namespace, other families do not)", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} } });
      const uuid = "12345678-1234-4123-8123-123456789abc";
      const dshHolder = record("holder", { provider: "dsh-managed", persistence: { provider: "dsh-managed", sessionId: `session-${uuid}` } });
      observer.applySnapshot([dshHolder, record("bare", { provider: "dsh", persistence: { provider: "dsh", sessionId: uuid } })]);
      await observer.handleDeletion("bare");
      expect(ledger.committed().records).toEqual([]);
      // Symmetric spellings: a session-prefixed deletion against a bare holder.
      observer.applySnapshot([dshHolder, record("prefixed", { provider: "dsh", persistence: { provider: "dsh", sessionId: `session-${uuid}` } })]);
      expect(observer.isNativeSessionShared("dsh", uuid, "prefixed")).toBe(true);
      expect(observer.isNativeSessionShared("dsh", `session-${uuid}`, "holder")).toBe(true);
      // Both spellings share one namespace, so the prefixed live entry still protects the bare spelling.
      expect(observer.isNativeSessionShared("dsh", uuid, "holder")).toBe(true);
      expect(observer.isNativeSessionShared("dsh", "unrelated-native", "holder")).toBe(false);
      observer.applyUpdate(record("codex-holder", { provider: "codex", persistence: { provider: "codex", sessionId: "same-raw" } }));
      observer.applyUpdate(record("dsh-other", { provider: "dsh", persistence: { provider: "dsh", sessionId: "same-raw" } }));
      expect(observer.isNativeSessionShared("dsh", "same-raw", "dsh-other")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mutation sequence bumps only on sharing-relevant events, never on this plugin's own deletion", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} } });
      const s0 = observer.getMutationSeq();
      observer.applyUpdate(record("a1"));
      const s1 = observer.getMutationSeq();
      expect(s1).toBeGreaterThan(s0);
      observer.noteCreated({ id: "n", provider: "dsh", cwd: "C:\\x" } as never);
      observer.noteOpened({ agentId: "n", provider: "dsh", cwd: "C:\\x" } as never);
      const s2 = observer.getMutationSeq();
      expect(s2).toBeGreaterThan(s1);
      observer.markOwnDeletion("n");
      await observer.handleDeletion("n");
      expect(observer.getMutationSeq()).toBe(s2);
      observer.applySnapshot([]);
      expect(observer.getMutationSeq()).toBeGreaterThan(s2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("observation health is set true by a snapshot and reset by the gateway wiring", async () => {
    const { dir, ledger } = await tempLedger();
    try {
      await ledger.load();
      const observer = createSessionObserver({ ledger, logger: { warn: () => {} } });
      expect(observer.isObservationHealthy()).toBe(false);
      observer.applySnapshot([]);
      expect(observer.isObservationHealthy()).toBe(true);
      observer.setObservationHealthy(false);
      expect(observer.isObservationHealthy()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
