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
});

describe("archiveAgentSafely", () => {
  function makeHarness(options: {
    refreshStatus?: string | null;
    refreshThrows?: boolean;
    refreshNull?: boolean;
    agents?: PaseoAgentRecord[];
  } = {}) {
    const archive = vi.fn(async () => ({ archivedAt: "2026-11-07T00:00:00.000Z" }));
    const refresh = vi.fn(async () => {
      if (options.refreshThrows) throw new Error("refresh failed");
      if (options.refreshNull) return null;
      return {
        agent: {
          id: "target",
          status: options.refreshStatus !== undefined ? options.refreshStatus : "idle",
        },
        project: null,
      };
    });
    const paseo = {
      agents: { ref: vi.fn(() => ({ refresh, archive })) },
    } as unknown as PaseoApi;
    const listAgents = vi.fn(async () => options.agents ?? [record("target")]);
    const gateway = { listAgents } as unknown as PaseoGateway;
    const guard = createArchiveGuard({ logger: { warn: () => {} } });
    return { guard, paseo, gateway, archive, refresh, listAgents };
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
});