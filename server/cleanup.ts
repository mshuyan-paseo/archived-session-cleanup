import { extractNativeSessionId } from "./adapters/extract";
import { resolveProviderFamily } from "./adapters/registry";

export interface ArchivedAgentPersistence {
  provider: string;
  sessionId: string;
  nativeHandle?: string;
  metadata?: Record<string, unknown> | null;
}

export interface ArchivedAgentRuntimeInfo {
  provider?: string;
  sessionId?: string | null;
}

export interface ArchivedAgentRecord {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string | null;
  title?: string | null;
  archivedAt: string | null;
  persistence?: ArchivedAgentPersistence | null;
  /** Live provider session info; some providers mirror the native id here. */
  runtimeInfo?: ArchivedAgentRuntimeInfo | null;
  /** Paseo labels; parent/child links live under `paseo.parent-*` keys. */
  labels?: Record<string, string> | null;
  /** Hidden helper agents fixed at creation. */
  background?: boolean;
}

export type CleanupStatus =
  | "deleted"
  | "provider_unsupported"
  | "provider_shared"
  | "provider_failed"
  | "paseo_failed";

export interface CleanupResult {
  agentId: string;
  status: CleanupStatus;
  providerDeleted: boolean;
  paseoDeleted: boolean;
  error: string | null;
}

export interface CleanupArchivedAgentDependencies {
  deleteProviderSession(
    record: ArchivedAgentRecord,
  ): Promise<"deleted" | "missing" | "unsupported">;
  deletePaseoAgent(agentId: string): Promise<void>;
  paseoRecordExists(agentId: string): Promise<boolean>;
}

export interface CleanupArchivedAgentInput {
  record: ArchivedAgentRecord;
  allRecords: ArchivedAgentRecord[];
  dependencies: CleanupArchivedAgentDependencies;
}

export async function cleanupArchivedAgent(
  input: CleanupArchivedAgentInput,
): Promise<CleanupResult> {
  const { record, allRecords, dependencies } = input;
  const persistence = record.persistence ?? null;

  if (persistence) {
    const family = resolveProviderFamily(persistence.provider);
    const nativeId = extractNativeSessionId(record);
    const shared = allRecords.some((candidate) => {
      if (candidate.id === record.id || !candidate.persistence) return false;
      // Aliases of one provider share the same native session namespace.
      if (resolveProviderFamily(candidate.persistence.provider) !== family) return false;
      const candidateNativeId = extractNativeSessionId(candidate);
      if (nativeId !== null && candidateNativeId !== null) {
        return nativeId === candidateNativeId;
      }
      // Fallback when either side cannot be unwrapped: raw id comparison.
      return (
        candidate.persistence.sessionId === persistence.sessionId ||
        (persistence.nativeHandle !== undefined &&
          candidate.persistence.nativeHandle === persistence.nativeHandle)
      );
    });
    if (shared) {
      return result(record.id, "provider_shared", {
        error: "Provider session is shared by another Paseo record",
      });
    }

    try {
      const providerResult = await dependencies.deleteProviderSession(record);
      if (providerResult === "unsupported") {
        return result(record.id, "provider_unsupported", {
          error: `Provider '${persistence.provider}' session deletion is not supported`,
        });
      }
    } catch (error) {
      return result(record.id, "provider_failed", {
        error: errorMessage(error, "Failed to delete provider session"),
      });
    }
  }

  try {
    await dependencies.deletePaseoAgent(record.id);
    if (await dependencies.paseoRecordExists(record.id)) {
      return result(record.id, "paseo_failed", {
        providerDeleted: Boolean(persistence),
        error: "Paseo agent record still exists after deletion",
      });
    }
  } catch (error) {
    return result(record.id, "paseo_failed", {
      providerDeleted: Boolean(persistence),
      error: errorMessage(error, "Failed to delete Paseo session data"),
    });
  }

  return result(record.id, "deleted", {
    providerDeleted: Boolean(persistence),
    paseoDeleted: true,
  });
}

function result(
  agentId: string,
  status: CleanupStatus,
  overrides: Partial<Omit<CleanupResult, "agentId" | "status">> = {},
): CleanupResult {
  return {
    agentId,
    status,
    providerDeleted: false,
    paseoDeleted: false,
    error: null,
    ...overrides,
  };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}
