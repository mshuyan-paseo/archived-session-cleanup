/**
 * Dispatch 243-R86 suggestion-2: negative branches of the REAL runtime guards
 * wired by createSessionEngine (not injected ok:true doubles). Pure in-memory
 * gateway fixtures; no real provider storage or session is touched.
 */
import { describe, expect, it, vi } from "vitest";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import type { ArchivedRecord, ResidualRecord } from "./types";
import { createLiveArchivedGuard, createResidualGuard } from "./runtime";

const UUID = "22222222-2222-4222-8222-222222222222";
const ARCHIVED_AT = "2026-12-20T00:00:00.000Z";

function liveRecord(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "dsh",
    cwd: "C:\\fixture",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: { provider: "dsh", sessionId: UUID },
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function residual(overrides: Partial<ResidualRecord> = {}): ResidualRecord {
  return {
    recordId: "r-000001-11111111-1111-4111-8111-111111111111",
    generation: 1,
    agentId: "gone-owner",
    provider: "dsh",
    nativeSessionId: UUID,
    cwd: "C:\\fixture",
    detectedAt: "2026-12-24T00:00:00.000Z",
    state: "pending",
    activeAttemptId: null,
    reason: null,
    residueLocations: [],
    lastError: null,
    updatedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

describe("243-R86 real residual guard negative branches", () => {
  it("allows only an absent owner with no live sharer; refuses resurrection, provider-family alias sharing, cross-family same-id non-sharing, and fails closed when the live list is unavailable", async () => {
    const listLocalAgents = vi.fn<() => Promise<PaseoAgentRecord[]>>();
    const guard = createResidualGuard({
      gateway: { listLocalAgents } as unknown as Pick<PaseoGateway, "listLocalAgents">,
    });

    listLocalAgents.mockResolvedValueOnce([]);
    await expect(guard(residual())).resolves.toEqual({ ok: true });

    // Owner agent id is live again → resurrected refusal.
    listLocalAgents.mockResolvedValueOnce([liveRecord("gone-owner", { status: "running" })]);
    await expect(guard(residual())).resolves.toEqual({ ok: false, status: "skipped", reason: "resurrected" });

    // A different live agent in the same provider family owns the same native
    // session through the prefixed DSH spelling → canonical sharing refusal.
    listLocalAgents.mockResolvedValueOnce([
      liveRecord("new-sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: `session-${UUID}` },
      }),
    ]);
    await expect(guard(residual())).resolves.toEqual({ ok: false, status: "skipped", reason: "provider_shared" });

    // Same raw id in a different provider family is not sharing.
    listLocalAgents.mockResolvedValueOnce([
      liveRecord("other-family", { provider: "claude", persistence: { provider: "claude", sessionId: UUID } }),
    ]);
    await expect(guard(residual())).resolves.toEqual({ ok: true });

    // Live-list failure is fail-closed, never an optimistic allow.
    listLocalAgents.mockRejectedValueOnce(new Error("synthetic list outage"));
    await expect(guard(residual())).resolves.toEqual({ ok: false, status: "failed", reason: "live_list_unavailable" });
  });
});

describe("243-R86 real archived guard negative branches", () => {
  const archived: ArchivedRecord = {
    id: "archived-owner",
    provider: "dsh",
    cwd: "C:\\fixture",
    archivedAt: ARCHIVED_AT,
    persistence: { provider: "dsh", sessionId: UUID },
  };
  const frozen = { provider: "dsh", nativeSessionId: UUID, cwd: "C:\\fixture" };

  function makeGuard(refreshed: PaseoAgentRecord | null, listed: () => Promise<PaseoAgentRecord[]>) {
    const paseo = { agents: { ref: vi.fn() } } as never;
    const refreshAgent = vi.fn(async () => refreshed);
    const gateway = {
      refreshAgent,
      listLocalAgents: listed,
    } as unknown as Pick<PaseoGateway, "refreshAgent" | "listLocalAgents">;
    return { guard: createLiveArchivedGuard({ paseo, gateway }), refreshAgent };
  }

  it("allows the normal archived-unshared case and refuses unarchive, vanish, refresh/list failures, canonical sharing and identity drift", async () => {
    const archivedRecord = liveRecord("archived-owner", { archivedAt: ARCHIVED_AT });

    // Happy path control: still archived, no sharer, identity unchanged.
    {
      const { guard, refreshAgent } = makeGuard(archivedRecord, async () => [archivedRecord]);
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: true });
      expect(refreshAgent).toHaveBeenCalledTimes(1);
    }
    // Unarchived while cleanup is in flight → not_archived.
    {
      const { guard } = makeGuard({ ...archivedRecord, archivedAt: null }, async () => [archivedRecord]);
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: false, status: "skipped", reason: "not_archived" });
    }
    // Vanished record → not_found.
    {
      const { guard } = makeGuard(null, async () => []);
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: false, status: "skipped", reason: "not_found" });
    }
    // Refresh throws → fail_closed, never optimistic allow.
    {
      const paseo = { agents: { ref: vi.fn() } } as never;
      const gateway = {
        refreshAgent: vi.fn(async () => {
          throw new Error("synthetic refresh outage");
        }),
        listLocalAgents: vi.fn(async () => [archivedRecord]),
      } as unknown as Pick<PaseoGateway, "refreshAgent" | "listLocalAgents">;
      const guard = createLiveArchivedGuard({ paseo, gateway });
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: false, status: "failed", reason: "fail_closed" });
    }
    // Live list unavailable → fail_closed.
    {
      const { guard } = makeGuard(archivedRecord, async () => {
        throw new Error("synthetic list outage");
      });
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: false, status: "failed", reason: "fail_closed" });
    }
    // Different live agent sharing the same native session via DSH alias →
    // provider_shared, both at native purge and at Paseo-delete phase.
    {
      const sharer = liveRecord("sharer", {
        provider: "dsh-managed",
        persistence: { provider: "dsh-managed", sessionId: `session-${UUID}` },
      });
      const { guard } = makeGuard(archivedRecord, async () => [archivedRecord, sharer]);
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: false, status: "skipped", reason: "provider_shared" });
      await expect(guard(archived, "paseoDelete", frozen)).resolves.toEqual({ ok: false, status: "skipped", reason: "provider_shared" });
    }
    // Identity drift: persisted native id/cwd changed after dispatch → stale.
    {
      const drifted = liveRecord("archived-owner", {
        archivedAt: ARCHIVED_AT,
        persistence: { provider: "dsh", sessionId: "33333333-3333-4333-8333-333333333333" },
      });
      const { guard } = makeGuard(drifted, async () => [drifted]);
      await expect(guard(archived, "purge", frozen)).resolves.toEqual({ ok: false, status: "skipped", reason: "stale" });
    }
  });
});
