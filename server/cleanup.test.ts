import { describe, expect, test, vi } from "vitest";

import type { PaseoApi } from "@getpaseo/client";

import {
  cleanupArchivedAgent,
  recheckLiveBeforeDelete,
  type ArchivedAgentRecord,
  type CleanupArchivedAgentDependencies,
} from "./cleanup";
import type { PaseoAgentRecord, PaseoGateway } from "./paseo/gateway";

function record(overrides: Partial<ArchivedAgentRecord> = {}): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider: "codex",
    cwd: "/workspace/project",
    title: "Archived task",
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: {
      provider: "codex",
      sessionId: "thread-1",
    },
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<CleanupArchivedAgentDependencies> = {},
): CleanupArchivedAgentDependencies {
  return {
    deleteProviderSession: async () => "deleted",
    deletePaseoAgent: async () => {},
    ...overrides,
  };
}

describe("cleanupArchivedAgent", () => {
  test("deletes the provider session before deleting Paseo data", async () => {
    const calls: string[] = [];
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [record()],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          calls.push("provider");
          return "deleted";
        },
        deletePaseoAgent: async () => {
          calls.push("paseo");
        },
      }),
    });

    expect(result.status).toBe("deleted");
    expect(calls).toEqual(["provider", "paseo"]);
  });

  test("keeps the Paseo record when provider deletion fails", async () => {
    let paseoDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [record()],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          throw new Error("provider failed");
        },
        deletePaseoAgent: async () => {
          paseoDeleteCalled = true;
        },
      }),
    });

    expect(result).toMatchObject({
      status: "provider_failed",
      error: "provider failed",
    });
    expect(paseoDeleteCalled).toBe(false);
  });

  test("a provider CLI TIMEOUT is a failure that keeps the Paseo record (P1-A)", async () => {
    let paseoDeleteCalled = false;
    const timeout = Object.assign(
      new Error("codex timed out after 30000ms and was terminated"),
      { code: "TIMEOUT" },
    );
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [record()],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          throw timeout;
        },
        deletePaseoAgent: async () => {
          paseoDeleteCalled = true;
        },
      }),
    });

    expect(result).toMatchObject({
      status: "provider_failed",
      error: "codex timed out after 30000ms and was terminated",
    });
    expect(paseoDeleteCalled).toBe(false);
  });

  test("refuses a provider session shared by another Paseo record", async () => {
    let providerDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [
        record(),
        record({
          id: "agent-2",
          persistence: {
            provider: "codex",
            sessionId: "thread-1",
          },
        }),
      ],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          providerDeleteCalled = true;
          return "deleted";
        },
      }),
    });

    expect(result.status).toBe("provider_shared");
    expect(providerDeleteCalled).toBe(false);
  });

  test("allows cleanup when the provider session is already missing", async () => {
    let paseoDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [record()],
      dependencies: dependencies({
        deleteProviderSession: async () => "missing",
        deletePaseoAgent: async () => {
          paseoDeleteCalled = true;
        },
      }),
    });

    expect(result.status).toBe("deleted");
    expect(paseoDeleteCalled).toBe(true);
  });
});

describe("cross-alias shared session protection", () => {
  const uuid = "b76a3f0e-712a-4f3e-a6a2-e28f0674c532";
  const wrapped = `plugin:{"version":1,"data":{"sessionId":"${uuid}"}}`;

  function agRecord(id: string, provider: string, sessionId: string): ArchivedAgentRecord {
    return record({
      id,
      provider,
      persistence: { provider, sessionId },
    });
  }

  test("dsh-managed live record protects a historical dsh record with the same native session", async () => {
    const result = await cleanupArchivedAgent({
      record: agRecord("old-dsh", "dsh", uuid),
      allRecords: [
        agRecord("old-dsh", "dsh", uuid),
        agRecord("live-managed", "dsh-managed", wrapped),
      ],
      dependencies: dependencies(),
    });
    expect(result.status).toBe("provider_shared");
  });

  test("unwrapped native ids match even when raw spellings differ", async () => {
    const result = await cleanupArchivedAgent({
      record: agRecord("a1", "antigravity", wrapped),
      allRecords: [agRecord("a1", "antigravity", wrapped), agRecord("a2", "antigravity", uuid)],
      dependencies: dependencies(),
    });
    expect(result.status).toBe("provider_shared");
  });

  test("different provider families with the same raw id are not shared", async () => {
    let providerDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: agRecord("a1", "codex", "thread-1"),
      allRecords: [agRecord("a1", "codex", "thread-1"), agRecord("a2", "opencode", "thread-1")],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          providerDeleteCalled = true;
          return "deleted";
        },
      }),
    });
    expect(result.status).toBe("deleted");
    expect(providerDeleteCalled).toBe(true);
  });

  test("falls back to raw id comparison when an envelope cannot be unwrapped", async () => {
    const broken = "plugin:{broken-json";
    const result = await cleanupArchivedAgent({
      record: agRecord("a1", "antigravity", broken),
      allRecords: [agRecord("a1", "antigravity", broken), agRecord("a2", "antigravity", broken)],
      dependencies: dependencies(),
    });
    expect(result.status).toBe("provider_shared");
  });
});

describe("dsh session- cross-form shared protection (F2 / G2-B)", () => {
  const uuid = "b76a3f0e-712a-4f3e-a6a2-e28f0674c532";

  function dshRecord(id: string, provider: string, sessionId: string): ArchivedAgentRecord {
    return record({ id, provider, persistence: { provider, sessionId } });
  }

  test("a bare-uuid target is protected by a live session- prefixed holder", async () => {
    let providerDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: dshRecord("old-dsh", "dsh", uuid),
      allRecords: [
        dshRecord("old-dsh", "dsh", uuid),
        dshRecord("live-managed", "dsh-managed", `session-${uuid}`),
      ],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          providerDeleteCalled = true;
          return "deleted";
        },
      }),
    });
    expect(result.status).toBe("provider_shared");
    expect(providerDeleteCalled).toBe(false);
  });

  test("a session- prefixed target is protected by a live bare-uuid holder", async () => {
    let providerDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: dshRecord("old-dsh", "dsh", `session-${uuid}`),
      allRecords: [
        dshRecord("old-dsh", "dsh", `session-${uuid}`),
        dshRecord("live-dsh", "dsh", uuid),
      ],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          providerDeleteCalled = true;
          return "deleted";
        },
      }),
    });
    expect(result.status).toBe("provider_shared");
    expect(providerDeleteCalled).toBe(false);
  });

  test("an envelope-wrapped session- id still protects the bare-uuid record", async () => {
    const wrapped = `plugin:{"version":1,"data":{"sessionId":"session-${uuid}"}}`;
    const result = await cleanupArchivedAgent({
      record: dshRecord("old-dsh", "dsh", uuid),
      allRecords: [
        dshRecord("old-dsh", "dsh", uuid),
        record({
          id: "live-managed",
          provider: "dsh-managed",
          persistence: { provider: "dsh-managed", sessionId: "paseo-side", nativeHandle: wrapped },
        }),
      ],
      dependencies: dependencies(),
    });
    expect(result.status).toBe("provider_shared");
  });

  test("different sessions across spellings are NOT shared", async () => {
    const other = "11111111-2222-3333-4444-555555555555";
    let providerDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: dshRecord("old-dsh", "dsh", uuid),
      allRecords: [
        dshRecord("old-dsh", "dsh", uuid),
        dshRecord("live-other", "dsh", `session-${other}`),
      ],
      dependencies: dependencies({
        deleteProviderSession: async () => {
          providerDeleteCalled = true;
          return "deleted";
        },
      }),
    });
    expect(result.status).toBe("deleted");
    expect(providerDeleteCalled).toBe(true);
  });
});

describe("recheckLiveBeforeDelete (CL-F1 unit contract)", () => {
  function agentRecord(overrides: Partial<PaseoAgentRecord> = {}): PaseoAgentRecord {
    return {
      id: "agent-1",
      provider: "codex",
      cwd: "/workspace/project",
      workspaceId: null,
      title: null,
      archivedAt: "2026-10-22T00:00:00.000Z",
      persistence: { provider: "codex", sessionId: "thread-1" },
      runtimeInfo: null,
      labels: null,
      background: false,
      status: "closed",
      waitingOn: null,
      backgroundWork: null,
      ...overrides,
    };
  }

  function harness(options: {
    refreshed?: PaseoAgentRecord | null;
    refreshThrows?: boolean;
    live?: PaseoAgentRecord[];
    listThrows?: boolean;
    withRef?: boolean;
  } = {}) {
    const refreshAgent = vi.fn(async () => {
      if (options.refreshThrows) throw new Error("refresh down");
      return options.refreshed === undefined ? agentRecord() : options.refreshed;
    });
    const listAgents = vi.fn(async () => {
      if (options.listThrows) throw new Error("list down");
      return options.live ?? [agentRecord()];
    });
    // G1-05: the full-list sharing read rides the opted-in managed connection.
    const gateway = { refreshAgent, listLocalAgents: listAgents } as unknown as Pick<
      PaseoGateway,
      "refreshAgent" | "listLocalAgents"
    >;
    const paseo = (
      options.withRef === false ? {} : { agents: { ref: () => ({}) } }
    ) as unknown as PaseoApi;
    return { gateway, paseo, refreshAgent, listAgents };
  }

  test("ok: returns the freshest full-list copy and the live list for sharing checks", async () => {
    const live = [agentRecord({ title: "fresh" })];
    const h = harness({ live });
    const outcome = await recheckLiveBeforeDelete({
      paseo: h.paseo,
      gateway: h.gateway,
      record: agentRecord(),
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.record.title).toBe("fresh");
      expect(outcome.allRecords).toBe(live);
    }
    expect(h.refreshAgent).toHaveBeenCalledTimes(1);
    expect(h.listAgents).toHaveBeenCalledTimes(1);
  });

  test("refresh failure → provider_failed fail-closed", async () => {
    const h = harness({ refreshThrows: true });
    const outcome = await recheckLiveBeforeDelete({
      paseo: h.paseo,
      gateway: h.gateway,
      record: agentRecord(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.result.status).toBe("provider_failed");
      expect(outcome.result.error).toContain("fail-closed");
    }
    expect(h.listAgents).not.toHaveBeenCalled();
  });

  test("null refresh → not_found; unarchived refresh → not_archived", async () => {
    const gone = await recheckLiveBeforeDelete({
      paseo: harness({ refreshed: null }).paseo,
      gateway: harness({ refreshed: null }).gateway,
      record: agentRecord(),
    });
    expect(gone.ok).toBe(false);
    if (!gone.ok) expect(gone.result.status).toBe("not_found");

    const h = harness({ refreshed: agentRecord({ archivedAt: null }) });
    const active = await recheckLiveBeforeDelete({
      paseo: h.paseo,
      gateway: h.gateway,
      record: agentRecord(),
    });
    expect(active.ok).toBe(false);
    if (!active.ok) expect(active.result.status).toBe("not_archived");
  });

  test("live-list failure → provider_failed fail-closed", async () => {
    const h = harness({ listThrows: true });
    const outcome = await recheckLiveBeforeDelete({
      paseo: h.paseo,
      gateway: h.gateway,
      record: agentRecord(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.result.status).toBe("provider_failed");
      expect(outcome.result.error).toContain("fail-closed");
    }
  });

  test("target missing from the live list → not_found", async () => {
    const h = harness({ live: [] });
    const outcome = await recheckLiveBeforeDelete({
      paseo: h.paseo,
      gateway: h.gateway,
      record: agentRecord(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.result.status).toBe("not_found");
  });

  test("without agents.ref the refresh is skipped but the live list still gates", async () => {
    const h = harness({ withRef: false, live: [agentRecord({ archivedAt: null })] });
    const outcome = await recheckLiveBeforeDelete({
      paseo: h.paseo,
      gateway: h.gateway,
      record: agentRecord(),
    });
    expect(h.refreshAgent).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.result.status).toBe("not_archived");
  });
});
