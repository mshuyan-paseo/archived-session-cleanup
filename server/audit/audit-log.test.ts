import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  appendDeletionAuditEntry,
  AUDIT_ERROR_MAX_LENGTH,
  defaultAuditLogPath,
  sanitizeAuditError,
  type DeletionAuditEntry,
} from "./audit-log";

function entry(overrides: Partial<DeletionAuditEntry> = {}): DeletionAuditEntry {
  return {
    timestamp: "2026-11-07T00:00:00.000Z",
    source: "consistency_repair",
    category: "ephemeralOrphans",
    targetId: "shell-1",
    provider: "antigravity",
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

describe("audit log size rotation (P2-A)", () => {
  test("rotates at the size cap and keeps only the configured number of copies", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-rotate-"));
    try {
      const filePath = defaultAuditLogPath(home);
      const maxBytes = 300;
      // Each line is ~180 bytes, so successive appends force repeated rotation.
      for (let i = 0; i < 8; i += 1) {
        await appendDeletionAuditEntry(entry({ targetId: `t-${i}` }), {
          paseoHome: home,
          maxBytes,
          keepRotated: 2,
        });
      }
      const files = await readdir(path.dirname(filePath));
      expect(files).toContain("audit-log.jsonl");
      expect(files).toContain("audit-log.1.jsonl");
      expect(files).toContain("audit-log.2.jsonl");
      expect(files).not.toContain("audit-log.3.jsonl");
      // The live log stays bounded by the cap.
      expect((await stat(filePath)).size).toBeLessThanOrEqual(maxBytes);
      // Rotated copies preserve real entries (the trail is not lost).
      const archived = (await readFile(path.join(path.dirname(filePath), "audit-log.1.jsonl"), "utf8"))
        .trim()
        .split("\n");
      expect(archived.length).toBeGreaterThan(0);
      expect(JSON.parse(archived[0]!)).toHaveProperty("targetId");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a small log never rotates", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-norotate-"));
    try {
      await appendDeletionAuditEntry(entry(), { paseoHome: home });
      const files = await readdir(path.dirname(defaultAuditLogPath(home)));
      expect(files).toEqual(["audit-log.jsonl"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("audit error sanitization (P2-A)", () => {
  test("redacts emails, credentials and secret-like text before persisting", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-audit-sanitize-"));
    try {
      const filePath = defaultAuditLogPath(home);
      const sensitive =
        `failed: user@example.com token=abc123secret Bearer eyJhbGciOi.verylongtoken ${"k".repeat(60)}`;
      await appendDeletionAuditEntry(entry({ status: "failed", error: sensitive }), {
        paseoHome: home,
      });
      const parsed = JSON.parse((await readFile(filePath, "utf8")).trim()) as DeletionAuditEntry;
      expect(parsed.error).not.toContain("user@example.com");
      expect(parsed.error).not.toContain("abc123secret");
      expect(parsed.error).not.toContain("eyJhbGciOi.verylongtoken");
      expect(parsed.error).toContain("<EMAIL>");
      expect(parsed.error).toContain("<REDACTED>");
      // The structured fields are untouched.
      expect(parsed.status).toBe("failed");
      expect(parsed.targetId).toBe("shell-1");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("G1-16: sanitizeAuditError redacts URL-embedded credentials but keeps the host", () => {
    const out = sanitizeAuditError("dial https://user:pass123@host.example:6767/ws failed")!;
    expect(out).not.toContain("pass123");
    expect(out).not.toContain("user:pass123");
    expect(out).toContain("host.example");
    expect(out).toContain("<REDACTED>");
  });

  test("sanitizeAuditError preserves null and short clean messages", () => {
    expect(sanitizeAuditError(null)).toBeNull();
    expect(sanitizeAuditError("locked")).toBe("locked");
    expect(sanitizeAuditError("codex timed out after 30000ms and was terminated")).toBe(
      "codex timed out after 30000ms and was terminated",
    );
  });

  test("caps a very long error so a stderr dump cannot bloat the trail", () => {
    const long = "word ".repeat(400);
    const out = sanitizeAuditError(long)!;
    expect(out).toContain("[truncated]");
    expect(out.length).toBeLessThanOrEqual(AUDIT_ERROR_MAX_LENGTH + 20);
  });
});
