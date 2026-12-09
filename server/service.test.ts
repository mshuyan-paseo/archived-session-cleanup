import { beforeEach, describe, expect, test, vi } from "vitest";

import { cleanupArchivedSessions, unarchiveArchivedSessions } from "./service";
import { readAgentRecords as readAgentRecordsMock } from "./storage";
import { deletePaseoAgent } from "./paseo-cli";
import { deleteProviderSession } from "./provider-delete";
import type { ArchivedAgentRecord } from "./cleanup";

// Every external boundary fails closed unless explicitly supplied by a test.
vi.mock("./storage", () => ({
  readAgentRecords: vi.fn(() => { throw new Error("Real storage forbidden"); }),
  resolvePaseoHome: () => { throw new Error("Workspace client dependency was not injected"); },
}));
vi.mock("./paseo-cli", () => ({
  deletePaseoAgent: vi.fn(() => { throw new Error("Real deletion forbidden"); }),
  reloadPaseoAgent: vi.fn(() => { throw new Error("Real reload forbidden"); }),
}));
vi.mock("./provider-delete", () => ({ deleteProviderSession: vi.fn(() => { throw new Error("Provider deletion forbidden"); }) }));

function record(id = "agent-1", workspaceId: string | null = "workspace-1"): ArchivedAgentRecord {
  return { id, workspaceId, provider: "codex", cwd: "synthetic-project", archivedAt: "2026-11-06T00:00:00Z" };
}

let records: ArchivedAgentRecord[];
let order: string[];
const readAgentRecords = async () => records;
const reloadPaseoAgent = async (id: string) => {
  order.push(`reload:${id}`);
  records = records.map((item) => item.id === id ? { ...item, archivedAt: null } : item);
};
const createClient = () => ({
  connect: async () => { order.push("connect"); },
  restoreWorkspace: async (id: string) => { order.push(`restore:${id}`); },
  close: async () => { order.push("close"); },
});

beforeEach(() => { records = [record()]; order = []; });

describe("unarchiveArchivedSessions", () => {
  test("restores the exact workspace before reloading and verifying the session", async () => {
    const results = await unarchiveArchivedSessions(["agent-1"], {
      readAgentRecords, reloadPaseoAgent, workspaceRestoreDependencies: { createClient },
    });
    expect(results).toEqual([{ agentId: "agent-1", status: "unarchived", error: null }]);
    expect(order).toEqual(["connect", "restore:workspace-1", "close", "reload:agent-1"]);
  });

  test("retains the existing injected workspace restore callback", async () => {
    await unarchiveArchivedSessions(["agent-1"], {
      readAgentRecords, reloadPaseoAgent,
      restorePaseoWorkspace: async (id) => { order.push(`injected:${id}`); },
      workspaceRestoreDependencies: { createClient: () => { throw new Error("Unexpected fallback"); } },
    });
    expect(order).toEqual(["injected:workspace-1", "reload:agent-1"]);
  });

  test("does not reload on restore failure and continues independent batch items", async () => {
    records.push(record("agent-2", null));
    const results = await unarchiveArchivedSessions(["agent-1", "agent-2"], {
      readAgentRecords, reloadPaseoAgent,
      workspaceRestoreDependencies: {
        createClient: () => ({ ...createClient(), restoreWorkspace: async () => { throw new Error("Workspace recovery denied"); } }),
      },
    });
    expect(results).toEqual([
      { agentId: "agent-1", status: "failed", error: "Workspace recovery denied" },
      { agentId: "agent-2", status: "unarchived", error: null },
    ]);
    expect(order).toEqual(["connect", "close", "reload:agent-2"]);
  });

  test("does not claim success if the reloaded session remains archived", async () => {
    const results = await unarchiveArchivedSessions(["agent-1"], {
      readAgentRecords, reloadPaseoAgent: async () => {},
      workspaceRestoreDependencies: { createClient },
    });
    expect(results).toEqual([{ agentId: "agent-1", status: "failed", error: "Paseo returned the session as archived" }]);
  });

  test("missing sessions do not trigger a restore or reload", async () => {
    const results = await unarchiveArchivedSessions(["missing"], {
      readAgentRecords, reloadPaseoAgent, workspaceRestoreDependencies: { createClient },
    });
    expect(results).toEqual([{ agentId: "missing", status: "not_found", error: null }]);
    expect(order).toEqual([]);
  });
});

describe("cleanupArchivedSessions onProviderDeleted", () => {
  function archivedRecord(): ArchivedAgentRecord {
    return { ...record(), persistence: { provider: "codex", sessionId: "thread-1" } };
  }

  test("marks the native deletion before the Paseo record delete runs", async () => {
    vi.mocked(readAgentRecordsMock).mockResolvedValueOnce([archivedRecord()]).mockResolvedValue([]);
    vi.mocked(deleteProviderSession).mockResolvedValue("deleted");
    const callOrder: string[] = [];
    vi.mocked(deletePaseoAgent).mockImplementation(async () => {
      callOrder.push("paseo-delete");
    });

    const results = await cleanupArchivedSessions(["agent-1"], {
      onProviderDeleted: async (id) => {
        callOrder.push(`provider-deleted:${id}`);
      },
    });

    expect(results).toEqual([
      { agentId: "agent-1", status: "deleted", providerDeleted: true, paseoDeleted: true, error: null },
    ]);
    expect(callOrder).toEqual(["provider-deleted:agent-1", "paseo-delete"]);
  });

  test("does not fire the callback when provider deletion fails", async () => {
    vi.mocked(readAgentRecordsMock).mockResolvedValueOnce([archivedRecord()]).mockResolvedValue([]);
    vi.mocked(deleteProviderSession).mockRejectedValue(new Error("provider failed"));
    const callback = vi.fn();

    const results = await cleanupArchivedSessions(["agent-1"], { onProviderDeleted: callback });

    expect(results[0]!.status).toBe("provider_failed");
    expect(callback).not.toHaveBeenCalled();
  });
});
