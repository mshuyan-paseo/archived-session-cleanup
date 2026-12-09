import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import {
  readAgentRecords,
  readAgentRecordsWithDiagnostics,
  readWorkspaceRecords,
  readWorkspaceRecordsWithDiagnostics,
} from "./storage";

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

describe("readAgentRecordsWithDiagnostics", () => {
  test("a clean read reports no missing directory and no skips", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-diag-clean-"));
    try {
      const agentsDir = path.join(home, "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        path.join(agentsDir, "a.json"),
        JSON.stringify({ id: "a", provider: "codex", cwd: "/w", archivedAt: null }),
        "utf8",
      );
      const diagnostics = await readAgentRecordsWithDiagnostics(home);
      expect(diagnostics.directoryMissing).toBe(false);
      expect(diagnostics.skippedCount).toBe(0);
      expect(diagnostics.unreadableFiles).toEqual([]);
      expect(diagnostics.records.map((record) => record.id)).toEqual(["a"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a missing agents directory is reported as directoryMissing (ENOENT)", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-diag-missing-"));
    try {
      const diagnostics = await readAgentRecordsWithDiagnostics(home);
      expect(diagnostics.directoryMissing).toBe(true);
      expect(diagnostics.records).toEqual([]);
      expect(diagnostics.skippedCount).toBe(0);
      // Compatibility wrapper keeps returning [] for a missing directory.
      expect(await readAgentRecords(home)).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("corrupt and invalid files are skipped and counted, valid ones survive", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-diag-corrupt-"));
    try {
      const agentsDir = path.join(home, "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        path.join(agentsDir, "good.json"),
        JSON.stringify({ id: "good", provider: "codex", cwd: "/w", archivedAt: null }),
        "utf8",
      );
      await writeFile(path.join(agentsDir, "corrupt.json"), "{not json", "utf8");
      await writeFile(
        path.join(agentsDir, "invalid.json"),
        JSON.stringify({ id: "no-provider-or-cwd" }),
        "utf8",
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const diagnostics = await readAgentRecordsWithDiagnostics(home);
      warn.mockRestore();
      expect(diagnostics.directoryMissing).toBe(false);
      expect(diagnostics.skippedCount).toBe(2);
      expect(diagnostics.unreadableFiles).toHaveLength(2);
      expect(diagnostics.records.map((record) => record.id)).toEqual(["good"]);
      // Compatibility wrapper returns only the valid records.
      expect((await readAgentRecords(home)).map((record) => record.id)).toEqual(["good"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("readWorkspaceRecordsWithDiagnostics", () => {
  test("distinguishes missing file, parse failure and clean reads", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-ws-diag-"));
    try {
      const missing = await readWorkspaceRecordsWithDiagnostics(home);
      expect(missing.fileMissing).toBe(true);
      expect(missing.readError).toBeNull();
      expect(missing.records).toEqual([]);

      await mkdir(path.join(home, "projects"), { recursive: true });
      const wsFile = path.join(home, "projects", "workspaces.json");
      await writeFile(wsFile, "{corrupt", "utf8");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const corrupt = await readWorkspaceRecordsWithDiagnostics(home);
      warn.mockRestore();
      expect(corrupt.fileMissing).toBe(false);
      expect(corrupt.readError).toBeTruthy();
      expect(await readWorkspaceRecords(home)).toEqual([]);

      await writeFile(
        wsFile,
        JSON.stringify([{ workspaceId: "ws-1", archivedAt: null, background: false }]),
        "utf8",
      );
      const clean = await readWorkspaceRecordsWithDiagnostics(home);
      expect(clean.fileMissing).toBe(false);
      expect(clean.readError).toBeNull();
      expect(clean.records.map((record) => record.workspaceId)).toEqual(["ws-1"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
