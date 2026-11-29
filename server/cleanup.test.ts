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
