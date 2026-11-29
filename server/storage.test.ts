import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { readAgentRecords } from "./storage";

describe("readAgentRecords", () => {
  test("reads archived and active agent records from Paseo home", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-storage-"));
    try {
      const agentsDir = path.join(home, "agents", "workspace");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        path.join(agentsDir, "agent-1.json"),
        JSON.stringify({
          id: "agent-1",
          provider: "codex",
          cwd: "/workspace/project",
          title: "Archived",
          archivedAt: "2026-10-22T00:00:00.000Z",
          persistence: { provider: "codex", sessionId: "thread-1" },
        }),
        "utf8",
      );
      await writeFile(
        path.join(agentsDir, "agent-2.json"),
        JSON.stringify({
          id: "agent-2",
          provider: "opencode",
          cwd: "/workspace/project",
          archivedAt: null,
          persistence: { provider: "opencode", sessionId: "ses-1" },
        }),
        "utf8",
      );

      const records = await readAgentRecords(home);

      expect(records).toHaveLength(2);
      expect(records.find((record) => record.id === "agent-1")).toMatchObject({
        provider: "codex",
        archivedAt: "2026-10-22T00:00:00.000Z",
        persistence: { provider: "codex", sessionId: "thread-1" },
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
