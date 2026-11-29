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
