/**
 * 232-B: cleanup.ts now keeps only the two shared read-only helpers
 * (`isSharedNativeSession`, `recheckLiveBeforeDelete`). The former
 * former direct delete orchestration moved into the RecordEngine and
 * is covered by server/cleanup/service-reconciler-232.test.ts (ordering,
 * provider failure, timeout failure, shared refusal, already-missing).
 */
import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import {
  isSharedNativeSession,
  recheckLiveBeforeDelete,
  type ArchivedAgentRecord,
} from "./cleanup";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";

function record(overrides: Partial<ArchivedAgentRecord> = {}): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider: "codex",
    cwd: "/workspace/project",
    title: "Archived task",
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: { provider: "codex", sessionId: "thread-1" },
    ...overrides,
  };
}

function live(recordValue: ArchivedAgentRecord): PaseoAgentRecord {
  return {
    ...recordValue,
    workspaceId: null,
    persistence: recordValue.persistence ?? null,
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
  } as PaseoAgentRecord;
}

describe("232-B isSharedNativeSession (shared-session protection input)", () => {
  const uuid = "b76a3f0e-712a-4f3e-a6a2-e28f0674c532";
  const wrapped = `plugin:{"version":1,"data":{"sessionId":"${uuid}"}}`;
  const agRecord = (id: string, provider: string, sessionId: string) =>
    record({ id, provider, persistence: { provider, sessionId } });

  test("dsh-managed live record protects a historical dsh record with the same native session", () => {
    const target = agRecord("old-dsh", "dsh", uuid);
    expect(
      isSharedNativeSession(target, [target, agRecord("live-managed", "dsh-managed", wrapped)]),
    ).toBe(true);
  });

  test("unwrapped native ids match even when raw spellings differ", () => {
    const target = agRecord("a1", "antigravity", wrapped);
    expect(isSharedNativeSession(target, [target, agRecord("a2", "antigravity", uuid)])).toBe(true);
  });

  test("different provider families with the same raw id are not shared", () => {
    const target = agRecord("a1", "codex", "thread-1");
    expect(isSharedNativeSession(target, [target, agRecord("a2", "opencode", "thread-1")])).toBe(false);
  });

  test("falls back to raw id comparison when an envelope cannot be unwrapped", () => {
    const target = agRecord("a1", "antigravity", "plugin:{broken");
    expect(isSharedNativeSession(target, [target, agRecord("a2", "antigravity", "plugin:{broken")])).toBe(true);
  });

  test("bare-uuid target is protected by a session- prefixed holder and vice versa", () => {
    const bare = agRecord("bare", "dsh", uuid);
    const prefixed = agRecord("prefixed", "dsh", `session-${uuid}`);
    expect(isSharedNativeSession(bare, [bare, prefixed])).toBe(true);
    expect(isSharedNativeSession(prefixed, [prefixed, bare])).toBe(true);
  });

  test("an envelope-wrapped session- id still protects the bare-uuid record", () => {
    const target = agRecord("bare", "dsh", uuid);
    const wrappedPrefixed = `plugin:{"version":1,"data":{"sessionId":"session-${uuid}"}}`;
    expect(isSharedNativeSession(target, [target, agRecord("wrapped", "dsh", wrappedPrefixed)])).toBe(true);
  });

  test("different sessions across spellings are NOT shared; a record without persistence is never shared", () => {
    const target = agRecord("a1", "dsh", uuid);
    const other = agRecord("a2", "dsh", "11111111-2222-4333-8444-555555555555");
    expect(isSharedNativeSession(target, [target, other])).toBe(false);
    expect(isSharedNativeSession(target, [record({ id: "a1", persistence: null })])).toBe(false);
  });
});

describe("232-B recheckLiveBeforeDelete (read-only pre-delete live re-check)", () => {
  const paseo = { agents: { ref: vi.fn() } } as unknown as PaseoApi;

  function gateway(overrides: Partial<Record<keyof PaseoGateway, unknown>> = {}): PaseoGateway {
    return {
      refreshAgent: vi.fn(async (_api: PaseoApi, id: string) => (id === "agent-1" ? live(record()) : null)),
      listLocalAgents: vi.fn(async () => [live(record())]),
      ...overrides,
    } as unknown as PaseoGateway;
  }

  test("ok: returns the freshest full-list copy and the live list for sharing checks", async () => {
    const target = record();
    const fresh = live(record({ archivedAt: "2026-10-23T00:00:00.000Z" }));
    const other = live(record({ id: "other", persistence: { provider: "codex", sessionId: "thread-2" } }));
    const outcome = await recheckLiveBeforeDelete({
      paseo,
      gateway: gateway({ listLocalAgents: vi.fn(async () => [fresh, other]) }),
      record: target,
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.record.archivedAt).toBe("2026-10-23T00:00:00.000Z");
      expect(outcome.allRecords.map((r) => r.id)).toEqual(["agent-1", "other"]);
    }
  });

  test("refresh failure → provider_failed fail-closed", async () => {
    const outcome = await recheckLiveBeforeDelete({
      paseo,
      gateway: gateway({
        refreshAgent: vi.fn(async () => {
          throw new Error("refresh exploded");
        }),
      }),
      record: record(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.result.status).toBe("provider_failed");
      expect(outcome.result.error).toContain("refresh exploded");
    }
  });

  test("null refresh → not_found; unarchived refresh → not_archived", async () => {
    const missing = await recheckLiveBeforeDelete({
      paseo,
      gateway: gateway({ refreshAgent: vi.fn(async () => null) }),
      record: record(),
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.result.status).toBe("not_found");
    const unarchived = await recheckLiveBeforeDelete({
      paseo,
      gateway: gateway({ refreshAgent: vi.fn(async () => live(record({ archivedAt: null }))) }),
      record: record(),
    });
    expect(unarchived.ok).toBe(false);
    if (!unarchived.ok) expect(unarchived.result.status).toBe("not_archived");
  });

  test("live-list failure → provider_failed fail-closed", async () => {
    const outcome = await recheckLiveBeforeDelete({
      paseo,
      gateway: gateway({
        listLocalAgents: vi.fn(async () => {
          throw new Error("list exploded");
        }),
      }),
      record: record(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.result.status).toBe("provider_failed");
      expect(outcome.result.error).toContain("list exploded");
    }
  });

  test("target missing from the live list → not_found", async () => {
    const outcome = await recheckLiveBeforeDelete({
      paseo,
      gateway: gateway({ listLocalAgents: vi.fn(async () => []) }),
      record: record(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.result.status).toBe("not_found");
  });

  test("without agents.ref the refresh is skipped but the live list still gates", async () => {
    const noRef = {} as unknown as PaseoApi;
    const gatewayMock = gateway({ listLocalAgents: vi.fn(async () => [live(record({ archivedAt: null }))]) });
    const outcome = await recheckLiveBeforeDelete({ paseo: noRef, gateway: gatewayMock, record: record() });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.result.status).toBe("not_archived");
    expect(gatewayMock.refreshAgent).not.toHaveBeenCalled();
  });
});
