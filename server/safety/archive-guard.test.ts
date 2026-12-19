import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import {
  createArchiveGuard,
  evaluateArchiveSafety,
  isProtectedFromAutoArchiveStatus,
} from "./archive-guard";

/** Task G module 2: manual-repair-only, fail-closed archive safety guard. */

function record(id: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "C:\\project",
    workspaceId: "ws-1",
    title: null,
    archivedAt: null,
    persistence: null,
    runtimeInfo: null,
    labels: null,
    background: false,
    status: "idle",
    waitingOn: null,
    backgroundWork: null,
    ...overrides,
  };
}

function child(id: string, parent: string, overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
  return record(id, { labels: { "paseo.parent-agent-id": parent }, ...overrides });
}

describe("isProtectedFromAutoArchiveStatus", () => {
  test.each(["idle", "closed"])("allows explicit %s", (status) => {
    expect(isProtectedFromAutoArchiveStatus(status)).toBe(false);
  });

  test.each(["running", "initializing", "error", "unknown", "", null, undefined])(
    "protects %s (fail-closed)",
    (status) => {
      expect(isProtectedFromAutoArchiveStatus(status)).toBe(true);
    },
  );
});

describe("evaluateArchiveSafety", () => {
  test("refuses a protected target status", () => {
    const decision = evaluateArchiveSafety({
      agentId: "a",
      status: "running",
      agents: [record("a", { status: "running" })],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("running");
  });

  test("refuses an unverified target status", () => {
    const decision = evaluateArchiveSafety({ agentId: "a", status: null, agents: [] });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("unknown");
  });

  test("allows an idle target with no descendants", () => {
    expect(evaluateArchiveSafety({ agentId: "a", status: "idle", agents: [record("a")] }).safe).toBe(true);
  });

  test("blocks on an unarchived running child", () => {
    const decision = evaluateArchiveSafety({
      agentId: "parent",
      status: "idle",
      agents: [record("parent"), child("busy-child", "parent", { status: "running" })],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("busy-child");
  });

  test("blocks on a live grandchild under an ARCHIVED child", () => {
    const decision = evaluateArchiveSafety({
      agentId: "root",
      status: "closed",
      agents: [
        record("root"),
        child("archived-child", "root", { archivedAt: "2026-11-01T00:00:00.000Z" }),
        child("live-grandchild", "archived-child", { status: "initializing" }),
      ],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("live-grandchild");
  });

  test("archived idle descendants do not block", () => {
    const decision = evaluateArchiveSafety({
      agentId: "root",
      status: "idle",
      agents: [
        record("root"),
        child("archived-child", "root", { archivedAt: "2026-11-01T00:00:00.000Z" }),
        child("archived-grandchild", "archived-child", {
          archivedAt: "2026-11-01T00:00:00.000Z",
          status: "closed",
        }),
      ],
    });
    expect(decision.safe).toBe(true);
  });

  test("an unarchived descendant with unverified status blocks (fail-closed)", () => {
    const agents = [record("root"), child("unknown-child", "root", { status: "weird" as never })];
    const decision = evaluateArchiveSafety({ agentId: "root", status: "idle", agents });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("unknown-child");
  });

  test("survives parent cycles without infinite traversal", () => {
    const decision = evaluateArchiveSafety({
      agentId: "a",
      status: "idle",
      agents: [
        record("a", { labels: { "paseo.parent-agent-id": "b" } }),
        record("b", { labels: { "paseo.parent-agent-id": "a" } }),
      ],
    });
    expect(decision.safe).toBe(true);
  });

  test("unrelated agents never block", () => {
    const decision = evaluateArchiveSafety({
      agentId: "a",
      status: "idle",
      agents: [record("a"), record("other", { status: "running" })],
    });
    expect(decision.safe).toBe(true);
  });

  // v0.6.1: waitingOn / backgroundWork protection (fail-closed).
  test("an idle target waiting on background work is protected", () => {
    const decision = evaluateArchiveSafety({
      agentId: "a",
      status: "idle",
      waitingOn: 1,
      agents: [record("a")],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("background work");
  });

  test("an idle target owning live background work is protected", () => {
    const decision = evaluateArchiveSafety({
      agentId: "a",
      status: "idle",
      backgroundWork: { count: 2 },
      agents: [record("a")],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("background work");
  });

  test("zero waitingOn and zero-count backgroundWork do not protect", () => {
    const decision = evaluateArchiveSafety({
      agentId: "a",
      status: "idle",
      waitingOn: 0,
      backgroundWork: { count: 0 },
      agents: [record("a")],
    });
    expect(decision.safe).toBe(true);
  });

  test("an idle descendant waiting on background work blocks the parent", () => {
    const decision = evaluateArchiveSafety({
      agentId: "parent",
      status: "idle",
      agents: [record("parent"), child("waiting-child", "parent", { waitingOn: 1 })],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("waiting-child");
  });

  test("an idle descendant with live backgroundWork blocks the parent", () => {
    const decision = evaluateArchiveSafety({
      agentId: "parent",
      status: "idle",
      agents: [
        record("parent"),
        child("busy-child", "parent", { backgroundWork: { count: 1 } }),
      ],
    });
    expect(decision.safe).toBe(false);
    expect(decision.reason).toContain("busy-child");
  });

  test("an ARCHIVED descendant with background work does not block", () => {
    const decision = evaluateArchiveSafety({
      agentId: "parent",
      status: "idle",
      agents: [
        record("parent"),
        child("archived-child", "parent", {
          archivedAt: "2026-11-01T00:00:00.000Z",
          waitingOn: 3,
          backgroundWork: { count: 3 },
        }),
      ],
    });
    expect(decision.safe).toBe(true);
  });
});

describe("archiveAgentSafely", () => {
  function makeHarness(options: {
    refreshStatus?: string | null;
    refreshThrows?: boolean;
    refreshNull?: boolean;
    refreshArchivedAt?: string | null;
    refreshWaitingOn?: number | null;
    refreshBackgroundWork?: { count: number } | null;
    agents?: PaseoAgentRecord[];
    /** CL-F11: per-id live refresh state (defaults apply to every id). */
    liveOverrides?: Record<
      string,
      {
        status?: string;
        archivedAt?: string | null;
        waitingOn?: number | null;
        backgroundWork?: { count: number } | null;
      }
    >;
    /** CL-F11: ids whose live refresh throws. */
    refreshThrowsFor?: string[];
    /** CL-F11: ids whose live refresh resolves null (record vanished). */
    refreshNullFor?: string[];
  } = {}) {
    const archive = vi.fn(async (_id?: string) => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    // Live state is per-id and mutable: a successful archive marks the id
    // archived, exactly like the daemon would, so later refreshes see it.
    const live = new Map<
      string,
      {
        status: string | null;
        archivedAt: string | null;
        waitingOn: number | null;
        backgroundWork: { count: number } | null;
      }
    >();
    const liveStateFor = (id: string) => {
      let state = live.get(id);
      if (!state) {
        state = {
          status: options.refreshStatus !== undefined ? options.refreshStatus : "idle",
          archivedAt: options.refreshArchivedAt ?? null,
          waitingOn: options.refreshWaitingOn ?? null,
          backgroundWork: options.refreshBackgroundWork ?? null,
          ...options.liveOverrides?.[id],
        };
        live.set(id, state);
      }
      return state;
    };
    const refresh = vi.fn(async (id: string) => {
      if (options.refreshThrows || options.refreshThrowsFor?.includes(id)) {
        throw new Error("refresh failed");
      }
      if (options.refreshNull || options.refreshNullFor?.includes(id)) return null;
      return { agent: { id, ...liveStateFor(id) }, project: null };
    });
    const paseo = {
      agents: {
        ref: vi.fn((id: string) => ({
          refresh: () => refresh(id),
          archive: async () => {
            const result = await archive(id);
            liveStateFor(id).archivedAt = result.archivedAt;
            return result;
          },
        })),
      },
    } as unknown as PaseoApi;
    const listAgents = vi.fn(async () => options.agents ?? [record("target")]);
    const gateway = { listAgents } as unknown as PaseoGateway;
    const guard = createArchiveGuard({ logger: { warn: () => {} } });
    /** Test hook: patch the live state of one id (e.g. unarchive it again). */
    const setLive = (id: string, patch: Record<string, unknown>) => {
      Object.assign(liveStateFor(id), patch);
    };
    return { guard, paseo, gateway, archive, refresh, listAgents, setLive };
  }

  test("archives only after refresh + real-time full-list descendant check", async () => {
    const h = makeHarness({ agents: [record("target"), child("idle-child", "target")] });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome).toEqual({ status: "archived" });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    // The descendant check must use the REAL-TIME full list, not a cache.
    expect(h.listAgents).toHaveBeenCalledTimes(1);
    expect(h.listAgents).toHaveBeenCalledWith(h.paseo);
    expect(h.archive).toHaveBeenCalledTimes(1);
  });

  test("refresh failure refuses the archive (fail-closed)", async () => {
    const h = makeHarness({ refreshThrows: true });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(outcome.status === "skipped" && outcome.reason).toContain("unverified");
    expect(h.archive).not.toHaveBeenCalled();
    expect(h.listAgents).not.toHaveBeenCalled();
  });

  test("a null refresh result refuses the archive", async () => {
    const h = makeHarness({ refreshNull: true });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(h.archive).not.toHaveBeenCalled();
  });

  test("a null status refuses the archive", async () => {
    const h = makeHarness({ refreshStatus: null });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(h.archive).not.toHaveBeenCalled();
  });

  test("a running target is never archived", async () => {
    const h = makeHarness({ refreshStatus: "running" });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(outcome.status === "skipped" && outcome.reason).toContain("running");
    expect(h.archive).not.toHaveBeenCalled();
  });

  test("a busy descendant in the LIVE list blocks the parent archive", async () => {
    const h = makeHarness({
      agents: [record("target"), child("busy-child", "target", { status: "running" })],
    });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(outcome.status === "skipped" && outcome.reason).toContain("busy-child");
    expect(h.archive).not.toHaveBeenCalled();
  });

  test("concurrent reentry is skipped; afterwards the guard is reusable", async () => {
    const h = makeHarness();
    let releaseArchive!: () => void;
    h.archive.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseArchive = () => resolve({ archivedAt: "2026-11-07T00:00:00.000Z" });
        }),
    );
    const first = h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(second).toEqual({ status: "skipped", reason: "archive already in flight" });
    releaseArchive();
    expect((await first).status).toBe("archived");

    h.archive.mockImplementation(async () => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    // The first attempt really archived the target (live state now says so);
    // unarchive it in the live state to prove the guard itself is reusable.
    h.setLive("target", { archivedAt: null });
    const third = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(third.status).toBe("archived");
  });

  test("a live-list failure propagates as a skipped/failed outcome, never a bare archive", async () => {
    const h = makeHarness();
    h.listAgents.mockRejectedValue(new Error("daemon offline"));
    await expect(
      h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" }),
    ).rejects.toThrow("daemon offline");
    expect(h.archive).not.toHaveBeenCalled();
  });

  // v0.6.1: concurrent-archive idempotence and refreshed background-work guard.
  test("an already-archived target is skipped without a second archive call", async () => {
    const h = makeHarness({ refreshArchivedAt: "2026-11-06T00:00:00.000Z" });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome).toEqual({ status: "skipped", reason: "already archived" });
    expect(h.archive).not.toHaveBeenCalled();
    expect(h.listAgents).not.toHaveBeenCalled();
  });

  test("a refreshed target waiting on background work is never archived", async () => {
    const h = makeHarness({ refreshWaitingOn: 2 });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(outcome.status === "skipped" && outcome.reason).toContain("background work");
    expect(h.archive).not.toHaveBeenCalled();
  });

  test("a refreshed target owning live backgroundWork is never archived", async () => {
    const h = makeHarness({ refreshBackgroundWork: { count: 1 } });
    const outcome = await h.guard.archiveAgentSafely({ paseo: h.paseo, gateway: h.gateway, agentId: "target" });
    expect(outcome.status).toBe("skipped");
    expect(h.archive).not.toHaveBeenCalled();
  });

  // A2-ASC-4: batch-prefetched real-time full list shared across targets.
  describe("with prefetchedAgents (A2-ASC-4 batch prefetch)", () => {
    test("uses the prefetched list instead of a per-target gateway fetch; refresh covers target + direct children", async () => {
      const h = makeHarness();
      const prefetchedAgents = [record("target"), child("idle-child", "target")];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome).toEqual({ status: "archived" });
      // CL-F11: the target AND each direct descendant are refreshed live.
      expect(h.refresh).toHaveBeenCalledTimes(2);
      expect(h.refresh.mock.calls.map((call) => call[0])).toEqual(["target", "idle-child"]);
      expect(h.listAgents).not.toHaveBeenCalled();
      expect(h.archive).toHaveBeenCalledTimes(1);
    });

    test("marks the target archived in the shared copy so a later parent sees the fresh state", async () => {
      const h = makeHarness();
      // The child reads "running" in the batch snapshot but finished before
      // its own live refresh (which the harness answers "idle"). Without the
      // local-copy update the parent would stay blocked by the stale child.
      const prefetchedAgents = [
        child("busy-child", "root", { status: "running" }),
        record("root"),
      ];
      const first = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "busy-child",
        prefetchedAgents,
      });
      expect(first).toEqual({ status: "archived" });
      expect(prefetchedAgents[0]!.archivedAt).not.toBeNull();

      const second = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "root",
        prefetchedAgents,
      });
      expect(second).toEqual({ status: "archived" });
      expect(h.archive).toHaveBeenCalledTimes(2);
      expect(h.listAgents).not.toHaveBeenCalled();
    });

    test("a protected descendant in the prefetched list still blocks (fail-closed)", async () => {
      const h = makeHarness({ liveOverrides: { "busy-child": { status: "running" } } });
      const prefetchedAgents = [record("target"), child("busy-child", "target", { status: "running" })];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("busy-child");
      expect(h.archive).not.toHaveBeenCalled();
      expect(h.listAgents).not.toHaveBeenCalled();
    });

    test("a live grandchild under an ARCHIVED child in the prefetched list still blocks", async () => {
      const h = makeHarness({
        liveOverrides: {
          "archived-child": { status: "idle", archivedAt: "2026-11-01T00:00:00.000Z" },
          // G1-13: the grandchild is now refreshed live too; make its LIVE state protected so the
          // test exercises a genuinely live grandchild (not a stale snapshot value).
          "live-grandchild": { status: "initializing" },
        },
      });
      const prefetchedAgents = [
        record("target"),
        child("archived-child", "target", { archivedAt: "2026-11-01T00:00:00.000Z" }),
        child("live-grandchild", "archived-child", { status: "initializing" }),
      ];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("live-grandchild");
      expect(h.archive).not.toHaveBeenCalled();
    });

    test("refresh failure still refuses with prefetchedAgents (no list fetch, no archive)", async () => {
      const h = makeHarness({ refreshThrows: true });
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents: [record("target")],
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("unverified");
      expect(h.archive).not.toHaveBeenCalled();
      expect(h.listAgents).not.toHaveBeenCalled();
    });

    test("without prefetchedAgents the original per-target live fetch is kept", async () => {
      const h = makeHarness({ agents: [record("target"), child("idle-child", "target")] });
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
      });
      expect(outcome).toEqual({ status: "archived" });
      expect(h.listAgents).toHaveBeenCalledTimes(1);
      expect(h.listAgents).toHaveBeenCalledWith(h.paseo);
    });

    // CL-F11: mid-batch descendant state switches must never be masked by the
    // stale batch snapshot — the guard refreshes every direct descendant live.
    test("CL-F11: a child idle in the snapshot but running live blocks the parent", async () => {
      const h = makeHarness({ liveOverrides: { "idle-child": { status: "running" } } });
      const prefetchedAgents = [record("target"), child("idle-child", "target", { status: "idle" })];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("idle-child");
      expect(h.archive).not.toHaveBeenCalled();
      // The shared copy now carries the LIVE state for later targets.
      expect(prefetchedAgents[1]!.status).toBe("running");
    });

    test("CL-F11: a child running in the snapshot but idle live no longer blocks", async () => {
      const h = makeHarness({ liveOverrides: { "busy-child": { status: "idle" } } });
      const prefetchedAgents = [record("target"), child("busy-child", "target", { status: "running" })];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome).toEqual({ status: "archived" });
      expect(h.archive).toHaveBeenCalledTimes(1);
    });

    test("CL-F11: a descendant refresh failure refuses the archive (fail-closed)", async () => {
      const h = makeHarness({ refreshThrowsFor: ["idle-child"] });
      const prefetchedAgents = [record("target"), child("idle-child", "target")];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("unverified");
      expect(h.archive).not.toHaveBeenCalled();
      expect(h.listAgents).not.toHaveBeenCalled();
    });

    test("CL-F11: a vanished descendant is dropped from the shared copy and cannot block", async () => {
      const h = makeHarness({ refreshNullFor: ["idle-child"] });
      const prefetchedAgents = [record("target"), child("idle-child", "target")];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome).toEqual({ status: "archived" });
      expect(prefetchedAgents.map((agent) => agent.id)).toEqual(["target"]);
    });

    test("CL-F11: the target's own shared-copy entry is refreshed before evaluation", async () => {
      const h = makeHarness();
      const prefetchedAgents = [record("target", { status: "running" })];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome).toEqual({ status: "archived" });
      expect(prefetchedAgents[0]!.status).toBe("idle");
    });

    test("G1-13: a grandchild idle in the snapshot but running live blocks the parent (deep descendant refresh)", async () => {
      const h = makeHarness({
        liveOverrides: {
          "archived-child": { archivedAt: "2026-11-01T00:00:00.000Z" },
          "live-grandchild": { status: "running" },
        },
      });
      const prefetchedAgents = [
        record("target"),
        child("archived-child", "target", { archivedAt: "2026-11-01T00:00:00.000Z" }),
        child("live-grandchild", "archived-child", { status: "idle" }),
      ];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("live-grandchild");
      expect(h.archive).not.toHaveBeenCalled();
      expect(prefetchedAgents[2]!.status).toBe("running");
    });

    // Dispatch 65-A R2-G1-03: a descendant that is ARCHIVED in the batch snapshot but revived
    // (unarchived) and running mid-batch must be re-verified live AND block the ancestor archive.
    test("R2-G1-03: an archived descendant revived and running mid-batch blocks the ancestor (refresh + judge)", async () => {
      const h = makeHarness({
        liveOverrides: {
          "revived-child": { status: "running", archivedAt: null },
        },
      });
      const prefetchedAgents = [
        record("target"),
        child("revived-child", "target", { archivedAt: "2026-11-01T00:00:00.000Z" }),
      ];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.status === "skipped" && outcome.reason).toContain("revived-child");
      expect(h.archive).not.toHaveBeenCalled();
      // The descendant was actually re-verified live (not skipped because the stale copy said archived).
      expect(h.refresh.mock.calls.map((call) => call[0])).toContain("revived-child");
      // The shared copy now carries the revived live state for later targets.
      expect(prefetchedAgents[1]!.archivedAt).toBeNull();
      expect(prefetchedAgents[1]!.status).toBe("running");
    });

    test("R2-G1-03: an archived descendant confirmed still archived by refresh does not block", async () => {
      const h = makeHarness({
        liveOverrides: {
          "archived-child": { status: "closed", archivedAt: "2026-11-01T00:00:00.000Z" },
        },
      });
      const prefetchedAgents = [
        record("target"),
        child("archived-child", "target", { archivedAt: "2026-11-01T00:00:00.000Z" }),
      ];
      const outcome = await h.guard.archiveAgentSafely({
        paseo: h.paseo,
        gateway: h.gateway,
        agentId: "target",
        prefetchedAgents,
      });
      expect(outcome).toEqual({ status: "archived" });
      expect(h.refresh.mock.calls.map((call) => call[0])).toContain("archived-child");
    });
  });
});
