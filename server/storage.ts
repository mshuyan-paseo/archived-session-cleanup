import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "./cleanup";

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
}

export async function readAgentRecords(home = resolvePaseoHome()): Promise<ArchivedAgentRecord[]> {
  const agentsDir = path.join(home, "agents");
  const files = await collectJsonFiles(agentsDir);
  const records: ArchivedAgentRecord[] = [];

  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<ArchivedAgentRecord>;
      if (!isArchivedAgentRecord(parsed)) continue;
      records.push({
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
      console.warn(`[archived-session-cleanup] Skipping unreadable agent record ${file}`, error);
    }
  }

  return records;
}

async function collectJsonFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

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

/** Reads `projects/workspaces.json`; missing or unreadable storage yields []. */
export async function readWorkspaceRecords(home = resolvePaseoHome()): Promise<PaseoWorkspaceRecord[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(home, "projects", "workspaces.json"), "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    console.warn("[archived-session-cleanup] Skipping unreadable workspaces.json", error);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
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
  return records;
}
