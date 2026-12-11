import { describe, expect, test } from "vitest";

import {
  cleanupArchivedAgent,
  type ArchivedAgentRecord,
  type CleanupArchivedAgentDependencies,
} from "./cleanup";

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
    paseoRecordExists: async () => false,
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

  test("does not report success when the Paseo record remains after deletion", async () => {
    const result = await cleanupArchivedAgent({
      record: record(),
      allRecords: [record()],
      dependencies: dependencies({
        paseoRecordExists: async () => true,
      }),
    });

    expect(result).toMatchObject({
      status: "paseo_failed",
      providerDeleted: true,
      paseoDeleted: false,
      error: "Paseo agent record still exists after deletion",
    });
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

  test("antigravity-forms live record protects a historical antigravity record with the same native conversation", async () => {
    let providerDeleteCalled = false;
    const result = await cleanupArchivedAgent({
      record: agRecord("old-ag", "antigravity", wrapped),
      allRecords: [
        agRecord("old-ag", "antigravity", wrapped),
        agRecord("live-forms", "antigravity-forms", wrapped),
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
      allRecords: [agRecord("a1", "antigravity", broken), agRecord("a2", "antigravity-forms", broken)],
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
