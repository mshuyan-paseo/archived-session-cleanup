import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  appendDeletionAuditEntry,
  defaultAuditLogPath,
  type DeletionAuditEntry,
} from "./audit-log";

function entry(overrides: Partial<DeletionAuditEntry> = {}): DeletionAuditEntry {
  return {
    timestamp: "2026-11-07T00:00:00.000Z",
    source: "consistency_repair",
    category: "ephemeralOrphans",
    targetId: "shell-1",
    provider: "devin",
    nativeSessionId: "shell-1",
    status: "deleted",
    error: null,
    ...overrides,
  };
}

describe("defaultAuditLogPath", () => {
  test("lives under plugin-data/archived-session-cleanup/audit-log.jsonl", () => {
    const home = path.join(tmpdir(), "fake-paseo-home");
    expect(defaultAuditLogPath(home)).toBe(
      path.join(home, "plugin-data", "archived-session-cleanup", "audit-log.jsonl"),
    );
  });
});

describe("appendDeletionAuditEntry", () => {
  test("creates the directory and appends one JSON line per entry", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-log-"));
    try {
      const filePath = defaultAuditLogPath(home);
      await appendDeletionAuditEntry(entry(), { paseoHome: home });
      await appendDeletionAuditEntry(
        entry({ targetId: "agent-9", category: "uncleanedNativeResiduals", status: "failed", error: "locked" }),
        { paseoHome: home },
      );
      const lines = (await readFile(filePath, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toMatchObject({ targetId: "shell-1", status: "deleted" });
      expect(JSON.parse(lines[1]!)).toMatchObject({
        targetId: "agent-9",
        status: "failed",
        error: "locked",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("concurrent appends are serialized in call order without loss", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-concurrent-"));
    try {
      const filePath = defaultAuditLogPath(home);
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          appendDeletionAuditEntry(entry({ targetId: `t-${i}` }), { paseoHome: home }),
        ),
      );
      const lines = (await readFile(filePath, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(20);
      expect(lines.map((line) => (JSON.parse(line) as DeletionAuditEntry).targetId)).toEqual(
        Array.from({ length: 20 }, (_, i) => `t-${i}`),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("preserves an optional workspaceId and omits it from other entries", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-workspace-"));
    try {
      const filePath = defaultAuditLogPath(home);
      await appendDeletionAuditEntry(
        entry({
          category: "orphanWorkspaceAgents",
          targetId: "orphan-1",
          status: "repaired",
          workspaceId: "ws-archived",
        }),
        { paseoHome: home },
      );
      await appendDeletionAuditEntry(entry({ targetId: "shell-1" }), { paseoHome: home });
      const [withWorkspace, withoutWorkspace] = (await readFile(filePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(withWorkspace).toMatchObject({
        category: "orphanWorkspaceAgents",
        targetId: "orphan-1",
        status: "repaired",
        workspaceId: "ws-archived",
      });
      expect(withoutWorkspace).not.toHaveProperty("workspaceId");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a failed append rejects but does not poison later appends on the same path", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-fail-"));
    try {
      // A directory where the log file should be makes appendFile fail.
      const filePath = path.join(home, "blocked.jsonl");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(filePath, { recursive: true });
      await expect(appendDeletionAuditEntry(entry(), { filePath })).rejects.toThrow();
      // Remove the obstruction: the same path's queue must accept new entries.
      await rm(filePath, { recursive: true, force: true });
      await appendDeletionAuditEntry(entry({ targetId: "after-failure" }), { filePath });
      const content = await readFile(filePath, "utf8");
      expect(content).toContain("after-failure");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});