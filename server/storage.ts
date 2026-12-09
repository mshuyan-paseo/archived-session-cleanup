import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Paseo home resolution + the ONE remaining read-only disk projection.
 *
 * Architecture convergence (task G module 1): all direct reads of the
 * `~/.paseo/agents/` JSON records were removed — agent state now comes
 * exclusively from the official SDK through `server/paseo/gateway.ts`.
 *
 * `projects/workspaces.json` stays read-only here because the official
 * `WorkspaceDescriptorPayload` does not return archived workspaces yet, and
 * the audit must distinguish `workspace_archived` from `workspace_missing`.
 */

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
}

export interface PaseoWorkspaceRecord {
  workspaceId: string;
  archivedAt: string | null;
  background: boolean;
  metadata: Record<string, unknown> | null;
}

/** Diagnostics for the workspace store read (G3). */
export interface WorkspaceRecordsDiagnostics {
  records: PaseoWorkspaceRecord[];
  /** `projects/workspaces.json` does not exist (ENOENT). */
  fileMissing: boolean;
  /** Non-ENOENT read/parse/shape failure description; null on success. */
  readError: string | null;
}

export async function readWorkspaceRecordsWithDiagnostics(
  home = resolvePaseoHome(),
): Promise<WorkspaceRecordsDiagnostics> {
  let raw: string;
  try {
    raw = await readFile(path.join(home, "projects", "workspaces.json"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { records: [], fileMissing: true, readError: null };
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[archived-session-cleanup] Could not read workspaces.json", error);
    return { records: [], fileMissing: false, readError: message };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[archived-session-cleanup] Could not parse workspaces.json", error);
    return { records: [], fileMissing: false, readError: message };
  }
  if (!Array.isArray(parsed)) {
    return { records: [], fileMissing: false, readError: "workspaces.json is not an array" };
  }
  const records: PaseoWorkspaceRecord[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    if (typeof value.workspaceId !== "string") continue;
    records.push({
      workspaceId: value.workspaceId,
      archivedAt: typeof value.archivedAt === "string" ? value.archivedAt : null,
      background: value.background === true,
      metadata:
        value.metadata && typeof value.metadata === "object"
          ? (value.metadata as Record<string, unknown>)
          : null,
    });
  }
  return { records, fileMissing: false, readError: null };
}

/** Compatibility export: reads `projects/workspaces.json`; failures yield []. */
export async function readWorkspaceRecords(home = resolvePaseoHome()): Promise<PaseoWorkspaceRecord[]> {
  return (await readWorkspaceRecordsWithDiagnostics(home)).records;
}