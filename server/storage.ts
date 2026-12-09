import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "./cleanup";

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
}

/**
 * Diagnostics for an agent-record scan (P2): callers must be able to tell a
 * missing directory, skipped unreadable/invalid files and a clean read apart,
 * so a partial read is never mistaken for "these sessions no longer exist".
 */
export interface AgentRecordsDiagnostics {
  records: ArchivedAgentRecord[];
  /** The `agents/` directory does not exist (ENOENT). */
  directoryMissing: boolean;
  /** Files that failed to read/parse or failed the record shape check. */
  unreadableFiles: string[];
  /** Number of skipped files (parse failures + invalid shapes). */
  skippedCount: number;
}

export async function readAgentRecordsWithDiagnostics(
  home = resolvePaseoHome(),
): Promise<AgentRecordsDiagnostics> {
  const agentsDir = path.join(home, "agents");
  const diagnostics: AgentRecordsDiagnostics = {
    records: [],
    directoryMissing: false,
    unreadableFiles: [],
    skippedCount: 0,
  };

  let files: string[];
  try {
    files = await collectJsonFiles(agentsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      diagnostics.directoryMissing = true;
      return diagnostics;
    }
    throw error;
  }

  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<ArchivedAgentRecord>;
      if (!isArchivedAgentRecord(parsed)) {
        diagnostics.unreadableFiles.push(file);
        diagnostics.skippedCount += 1;
        console.warn(`[archived-session-cleanup] Skipping invalid agent record ${file}`);
        continue;
      }
      diagnostics.records.push({
        id: parsed.id,
        provider: parsed.provider,
        cwd: parsed.cwd,
        workspaceId: typeof parsed.workspaceId === "string" ? parsed.workspaceId : null,
        title: parsed.title ?? null,
        archivedAt: parsed.archivedAt ?? null,
        persistence: parsed.persistence ?? null,
        runtimeInfo: parsed.runtimeInfo ?? null,
        labels:
          parsed.labels && typeof parsed.labels === "object"
            ? (parsed.labels as Record<string, string>)
            : null,
        background: parsed.background === true,
      });
    } catch (error) {
      diagnostics.unreadableFiles.push(file);
      diagnostics.skippedCount += 1;
      console.warn(`[archived-session-cleanup] Skipping unreadable agent record ${file}`, error);
    }
  }

  return diagnostics;
}

/** Compatibility export: records only, for callers that do not need diagnostics. */
export async function readAgentRecords(home = resolvePaseoHome()): Promise<ArchivedAgentRecord[]> {
  return (await readAgentRecordsWithDiagnostics(home)).records;
}

async function collectJsonFiles(directory: string): Promise<string[]> {
  // ENOENT propagates so the diagnostics reader can report a missing root.
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsonFiles(target)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push(target);
    }
  }
  return files;
}

function isArchivedAgentRecord(value: Partial<ArchivedAgentRecord>): value is ArchivedAgentRecord {
  return (
    typeof value.id === "string" &&
    typeof value.provider === "string" &&
    typeof value.cwd === "string"
  );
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