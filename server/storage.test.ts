import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import {
  readWorkspaceRecords,
  readWorkspaceRecordsWithDiagnostics,
  resolvePaseoHome,
} from "./storage";

/**
 * Task G module 1: agent-record disk reads were removed from storage; only the
 * read-only workspace projection remains (the official SDK does not return
 * archived workspaces yet).
 */

describe("resolvePaseoHome", () => {
  test("honors PASEO_HOME and falls back to ~/.paseo", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "C:\\custom-paseo" })).toBe("C:\\custom-paseo");
    expect(resolvePaseoHome({ PASEO_HOME: "   " })).toMatch(/\.paseo$/);
    expect(resolvePaseoHome({})).toMatch(/\.paseo$/);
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
        JSON.stringify([
          { workspaceId: "ws-1", archivedAt: null, background: false },
          { workspaceId: "ws-archived", archivedAt: "2026-11-01T00:00:00.000Z", background: true },
        ]),
        "utf8",
      );
      const clean = await readWorkspaceRecordsWithDiagnostics(home);
      expect(clean.fileMissing).toBe(false);
      expect(clean.readError).toBeNull();
      expect(clean.records).toEqual([
        { workspaceId: "ws-1", archivedAt: null, background: false, metadata: null },
        {
          workspaceId: "ws-archived",
          archivedAt: "2026-11-01T00:00:00.000Z",
          background: true,
          metadata: null,
        },
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a non-array document is reported as a read error, never as missing", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-ws-shape-"));
    try {
      await mkdir(path.join(home, "projects"), { recursive: true });
      await writeFile(path.join(home, "projects", "workspaces.json"), "{}", "utf8");
      const diagnostics = await readWorkspaceRecordsWithDiagnostics(home);
      expect(diagnostics.fileMissing).toBe(false);
      expect(diagnostics.readError).toContain("not an array");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("entries without a workspaceId are skipped", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-ws-skip-"));
    try {
      await mkdir(path.join(home, "projects"), { recursive: true });
      await writeFile(
        path.join(home, "projects", "workspaces.json"),
        JSON.stringify([{ archivedAt: null }, { workspaceId: "ws-ok" }, null]),
        "utf8",
      );
      const diagnostics = await readWorkspaceRecordsWithDiagnostics(home);
      expect(diagnostics.records.map((record) => record.workspaceId)).toEqual(["ws-ok"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});