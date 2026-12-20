import type { PaseoApi } from "@getpaseo/client";

import { sanitizeDisplayError, sanitizeDisplayText } from "../shared/sanitize";
import { extractNativeSessionId, resolveProviderFamily, sameNativeSessionId } from "./adapters/registry";
import type { LiveListReader } from "./live-list";
import type { PaseoGateway } from "./paseo/gateway";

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
  /**
   * Plugin data stored on the agent. CL-F4: the consistency repair marks
   * manual-only Antigravity orphans with `cleanupOrphanReason` so the adapter
   * routes them to their guarded rm path instead of the agy CLI.
   */
  metadata?: Record<string, unknown> | null;
}

export type CleanupStatus =
  | "deleted"
  /** Service-level outcomes of the CL-F1 pre-delete live re-check. */
  | "not_found"
  | "not_archived"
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
  /**
   * Pre-extracted BEFORE any deletion (task G): the audit log must record the
   * real provider/native id even after the Paseo record is gone. Fixes the old
   * bug where post-delete disk reads recorded nulls.
   */
  provider: string | null;
  nativeSessionId: string | null;
}

export interface CleanupArchivedAgentDependencies {
  deleteProviderSession(
    record: ArchivedAgentRecord,
  ): Promise<"deleted" | "missing" | "unsupported">;
  /**
   * Hard-deletes the Paseo record. The gateway's `deleteAgent` resolves only
   * after the daemon's `agent_deleted` ack, so no post-delete existence poll
   * is needed (the former `paseoRecordExists` hook was removed in v0.6.0).
   */
  deletePaseoAgent(agentId: string): Promise<void>;
}

export interface CleanupArchivedAgentInput {
  record: ArchivedAgentRecord;
  /**
   * CL-F1 / dispatch 51-A G1-07: the REAL-TIME full agent list the CALLER re-read immediately before
   * invoking this delete (never a stale batch snapshot). For concurrent dsh/claude/no-persistence
   * tasks and Antigravity batch slices the caller repeats the live re-check inside the task / right
   * before the slice, so a sharer or unarchive that appeared while the item queued is still seen by
   * the shared-session check here. The Antigravity batch-CLI failure fallback likewise re-runs the
   * live re-check immediately before its per-item delete (dispatch 102-A F1-01), so a sharer appearing
   * DURING the batch execution window is still seen.
   */
  allRecords: ArchivedAgentRecord[];
  dependencies: CleanupArchivedAgentDependencies;
}

export async function cleanupArchivedAgent(
  input: CleanupArchivedAgentInput,
): Promise<CleanupResult> {
  const { record, allRecords, dependencies } = input;
  const persistence = record.persistence ?? null;

  if (persistence) {
    if (isSharedNativeSession(record, allRecords)) {
      return result(record, "provider_shared", {
        error: "Provider session is shared by another Paseo record",
      });
    }

    try {
      const providerResult = await dependencies.deleteProviderSession(record);
      if (providerResult === "unsupported") {
        return result(record, "provider_unsupported", {
          error: `Provider '${persistence.provider}' session deletion is not supported`,
        });
      }
    } catch (error) {
      return result(record, "provider_failed", {
        error: errorMessage(error, "Failed to delete provider session"),
      });
    }
  }

  try {
    await dependencies.deletePaseoAgent(record.id);
  } catch (error) {
    return result(record, "paseo_failed", {
      providerDeleted: Boolean(persistence),
      error: errorMessage(error, "Failed to delete Paseo session data"),
    });
  }

  return result(record, "deleted", {
    providerDeleted: Boolean(persistence),
    paseoDeleted: true,
  });
}

/**
 * THE shared-session protective check (CL-F1): does any OTHER live Paseo
 * record own the same native session as `record`? Family-scoped and canonical
 * (dsh `session-<uuid>` == bare `<uuid>`), with a raw-id fallback when an
 * envelope cannot be unwrapped. Extracted so the cleanup service can apply the
 * identical guard when pre-filtering Antigravity batch candidates BEFORE the
 * batch CLI call; `cleanupArchivedAgent` keeps using it for every serial /
 * concurrent per-item delete. A record without persistence is never shared.
 */
export function isSharedNativeSession(
  record: ArchivedAgentRecord,
  allRecords: readonly ArchivedAgentRecord[],
): boolean {
  const persistence = record.persistence ?? null;
  if (!persistence) return false;
  const family = resolveProviderFamily(persistence.provider);
  const nativeId = extractNativeSessionId(record);
  return allRecords.some((candidate) => {
    if (candidate.id === record.id || !candidate.persistence) return false;
    // Aliases of one provider share the same native session namespace.
    if (resolveProviderFamily(candidate.persistence.provider) !== family) return false;
    const candidateNativeId = extractNativeSessionId(candidate);
    if (nativeId !== null && candidateNativeId !== null) {
      // Canonical comparison (G2-B): dsh `session-<uuid>` and bare `<uuid>`
      // spellings are the SAME native session.
      return sameNativeSessionId(family, nativeId, candidateNativeId);
    }
    // Fallback when either side cannot be unwrapped: raw id comparison.
    return (
      candidate.persistence.sessionId === persistence.sessionId ||
      (persistence.nativeHandle !== undefined &&
        candidate.persistence.nativeHandle === persistence.nativeHandle)
    );
  });
}

function result(
  record: ArchivedAgentRecord,
  status: CleanupStatus,
  overrides: Partial<Omit<CleanupResult, "agentId" | "status" | "provider" | "nativeSessionId">> = {},
): CleanupResult {
  const merged: CleanupResult = {
    agentId: record.id,
    status,
    providerDeleted: false,
    paseoDeleted: false,
    error: null,
    provider: record.provider,
    nativeSessionId: extractNativeSessionId(record),
    ...overrides,
  };
  // Dispatch 93 (R4-A-01): exit-boundary structural guard — covers the direct paths AND the
  // prefix-concatenation refusal paths (recheckLiveBeforeDelete), whose prefix formerly rode
  // on top of an inner cap. Any non-null error leaving result() is redacted + strictly <=500.
  return merged.error == null ? merged : { ...merged, error: sanitizeDisplayText(merged.error) };
}

// 89-A R3-G1-03: result.error / recheck refusal text is user-visible (rendered verbatim by the
// client), so it converges on the shared redact + cap funnel — never raw provider CLI stderr.
function errorMessage(error: unknown, fallback: string): string {
  return sanitizeDisplayError(error, fallback);
}

/** Outcome of the CL-F1 pre-delete live re-check. */
export type LiveDeleteRecheckOutcome =
  | { ok: true; record: ArchivedAgentRecord; allRecords: ArchivedAgentRecord[] }
  | { ok: false; result: CleanupResult };

/**
 * CL-F1: read-only live re-check of ONE cleanup target immediately before its
 * irreversible `deleteProviderSession` call, converging the race window where
 * a batch-head snapshot goes stale (any client can unarchive a session by
 * prompting it, or create a new record sharing the same native session).
 *
 * Production guard: when the official API exposes `agents.ref`, a live
 * `gateway.refreshAgent` (public read-only `ref.refresh()` — NEVER `reload()`,
 * which unarchives) is MANDATORY; a refresh failure, a vanished record or a
 * cleared `archivedAt` fails closed. Legacy unit fixtures without `agents.ref`
 * skip only that per-target refresh; the real-time full-list re-check below
 * still applies to them.
 *
 * The real-time full list is then re-read through `gateway.listLocalAgents`
 * (G1-05: the opted-in managed connection, so projectless sharers count) and
 * becomes the shared-protection input; a failed read fails closed. The
 * freshest full-list copy of the target is the delete candidate. NOTHING is
 * deleted here — every refusal returns a result that keeps both the native
 * session and the Paseo record.
 */
export async function recheckLiveBeforeDelete(input: {
  paseo: PaseoApi;
  gateway: Pick<PaseoGateway, "refreshAgent" | "listLocalAgents">;
  record: ArchivedAgentRecord;
  /**
   * Fix-ASC-Speedup §3: optional gated live-list reader shared across the batch.
   * The per-target read-only `ref.refresh()` above is ALWAYS executed; only the
   * full-list sharing check below reuses the cache when safe. Without a reader
   * (legacy fixtures) the full list is real-fetched every item.
   */
  liveList?: LiveListReader;
}): Promise<LiveDeleteRecheckOutcome> {
  const { paseo, gateway, record } = input;
  const hasRef = typeof paseo.agents?.ref === "function";
  if (hasRef) {
    let refreshed;
    try {
      refreshed = await gateway.refreshAgent(paseo, record.id);
    } catch (error) {
      return {
        ok: false,
        result: result(record, "provider_failed", {
          error: `Pre-delete live refresh failed; refusing delete (fail-closed): ${errorMessage(error, "unknown error")}`,
        }),
      };
    }
    if (!refreshed) {
      return { ok: false, result: result(record, "not_found") };
    }
    if (!refreshed.archivedAt) {
      // Unarchived elsewhere (e.g. the user prompted the session) after the
      // batch snapshot: the native data now belongs to a live session.
      return { ok: false, result: result(refreshed, "not_archived") };
    }
  }
  let liveRecords;
  try {
    liveRecords = input.liveList
      ? await input.liveList.read()
      : await gateway.listLocalAgents();
  } catch (error) {
    return {
      ok: false,
      result: result(record, "provider_failed", {
        error: `Pre-delete live agent list failed; refusing delete (fail-closed): ${errorMessage(error, "unknown error")}`,
      }),
    };
  }
  const liveTarget = liveRecords.find((candidate) => candidate.id === record.id) ?? null;
  if (!liveTarget) {
    return { ok: false, result: result(record, "not_found") };
  }
  if (!liveTarget.archivedAt) {
    return { ok: false, result: result(liveTarget, "not_archived") };
  }
  return { ok: true, record: liveTarget, allRecords: liveRecords };
}
