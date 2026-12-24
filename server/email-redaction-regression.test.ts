import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { cleanupArchivedSessions, listArchivedSessions } from "../shared/contracts";
import {
  sanitizeDisplayError,
  sanitizeDisplayText,
  sanitizeErrorForLog,
} from "../shared/sanitize";
import { appendDeletionAuditEntry, sanitizeAuditError } from "./audit/audit-log";
import { handleSanitized } from "./rpc-sanitize";
import { createPendingNativeCleanupStore } from "./state/pending-native-cleanup-store";

/**
 * Dispatch 207-D (ASC-04 / REQ-04 production email funnel regression):
 * `shared/sanitize.ts` already enables email redaction in production; this
 * suite locks the ordinary address form `alice@example.com` (not only a
 * credential/URL-embedded shape) through every production diagnostic exit:
 * display/result rows, log lines, durable audit trail, queued residual errors
 * and the sanitized RPC registration boundary. No assertion weakens the
 * existing redaction contract: the address must be absent and `<EMAIL>` present.
 */

const ADDRESS = "alice@example.com";
const MESSAGE = `sync failed for ${ADDRESS} while saving notes`;

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-asc-email-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("production diagnostic funnels redact ordinary email addresses", () => {
  test("display error/text and log funnels replace alice@example.com with <EMAIL> and stay idempotent", () => {
    for (const output of [
      sanitizeDisplayError(new Error(MESSAGE), "fallback"),
      sanitizeDisplayText(MESSAGE),
      sanitizeErrorForLog(new Error(MESSAGE)),
    ]) {
      expect(output).not.toContain(ADDRESS);
      expect(output).toContain("<EMAIL>");
      // Idempotent: a second pass never re-mangles the placeholder.
      expect(sanitizeDisplayText(output)).toBe(output);
      expect(output.length).toBeLessThanOrEqual(500);
    }
    // The reason stays readable around the masked address.
    expect(sanitizeDisplayError(new Error(MESSAGE), "fallback")).toContain("sync failed for");
  });

  test("a durable audit entry and the residual queue setError redact alice@example.com before persisting", async () => {
    expect(sanitizeAuditError(MESSAGE)).toBe("sync failed for <EMAIL> while saving notes");
    await appendDeletionAuditEntry(
      {
        timestamp: "2026-12-23T00:00:00.000Z",
        source: "cleanup_rpc",
        category: "archivedSessions",
        targetId: "agent-1",
        provider: "codex",
        nativeSessionId: "native-1",
        status: "failed",
        error: MESSAGE,
      },
      { paseoHome: home },
    );
    const auditRaw = await readFile(
      path.join(home, "plugin-data", "archived-session-cleanup", "audit-log.jsonl"),
      "utf8",
    );
    expect(auditRaw).not.toContain(ADDRESS);
    expect(JSON.parse(auditRaw.trim()).error).toContain("<EMAIL>");

    const store = createPendingNativeCleanupStore({ paseoHome: home, logger: { warn: () => {} } });
    await store.load();
    await store.add({
      agentId: "agent-2",
      provider: "codex",
      nativeSessionId: "native-2",
      cwd: "C:\\project",
      detectedAt: "2026-12-23T00:00:00.000Z",
      lastError: null,
    });
    await store.setError("agent-2", MESSAGE);
    expect(store.get("agent-2")?.lastError).toBe("sync failed for <EMAIL> while saving notes");
    const queueRaw = await readFile(store.filePath, "utf8");
    expect(queueRaw).not.toContain(ADDRESS);
    expect(queueRaw).toContain("<EMAIL>");
  });

  test("the sanitized RPC registration boundary masks alice@example.com on thrown errors and returned diagnostic fields", async () => {
    const registered: Array<{ handler: (input: unknown, context: unknown) => unknown }> = [];
    const server = {
      handle(_contract: unknown, handler: (input: unknown, context: unknown) => unknown) {
        registered.push({ handler });
      },
    };
    handleSanitized(server as never, listArchivedSessions, async () => {
      throw new Error(MESSAGE);
    });
    await expect(registered[0]!.handler({}, {})).rejects.toSatisfy((error: Error) => {
      expect(error.message).not.toContain(ADDRESS);
      expect(error.message).toContain("<EMAIL>");
      return true;
    });

    handleSanitized(server as never, cleanupArchivedSessions, async () => ({
      results: [
        {
          agentId: "agent-1",
          status: "provider_failed" as const,
          providerDeleted: false,
          paseoDeleted: false,
          error: MESSAGE,
          provider: "codex",
          nativeSessionId: "native-1",
        },
      ],
      truncated: false,
      remainingIds: [],
    }));
    const output = (await registered[1]!.handler({}, {})) as {
      results: Array<{ error: string; agentId: string }>;
    };
    expect(output.results[0]!.error).not.toContain(ADDRESS);
    expect(output.results[0]!.error).toContain("<EMAIL>");
    // Functional fields survive the diagnostic redaction.
    expect(output.results[0]!.agentId).toBe("agent-1");
  });

  test("EMAIL-01 (215-A): sentence-final/dash/ellipsis/Markdown/CJK-adjacent and long-label addresses are fully masked by every shared funnel", () => {
    const longLocal = `${"a".repeat(36)}@example.com`;
    const longLabel = `alice@${"d".repeat(40)}.example.com`;
    const cases: Array<[string, string]> = [
      ["contact alice@example.com.", "contact <EMAIL>."],
      ["contact alice@example.com-", "contact <EMAIL>-"],
      ["contact alice@example.com...", "contact <EMAIL>..."],
      ["**alice@example.com.**", "**<EMAIL>.**"],
      ["`alice@example.com.`", "`<EMAIL>.`"],
      ["联系 alice@example.com.谢谢", "联系 <EMAIL>.谢谢"],
      ['"alice@example.com."', '"<EMAIL>."'],
      ["first alice@example.com. second bob@example.org- done", "first <EMAIL>. second <EMAIL>- done"],
      ["numeric domain user@163.com.", "numeric domain <EMAIL>."],
      [`contact ${longLocal}.`, "contact <EMAIL>."],
      [`contact ${longLabel}.`, "contact <EMAIL>."],
    ];
    for (const [raw, expected] of cases) {
      expect(sanitizeDisplayText(raw)).toBe(expected);
      expect(sanitizeErrorForLog(new Error(raw))).toBe(expected);
      expect(sanitizeDisplayError(new Error(raw), "fallback")).toBe(expected);
      expect(sanitizeAuditError(raw)).toBe(expected);
      for (const fragment of ["alice", "bob@", "example.com", "example.org", "163.com", "aaaa", "dddddddd", "first.last"]) {
        expect(sanitizeDisplayText(raw)).not.toContain(fragment);
        expect(sanitizeErrorForLog(raw)).not.toContain(fragment);
      }
    }
  });

  test("EMAIL-01 (215-A): redaction precedes the strict 500-char cap for display/log/audit exits at every straddling boundary", () => {
    const filler = "neutral ".repeat(80);
    for (let prefixLength = 0; prefixLength <= 540; prefixLength += 1) {
      const raw = `${filler.slice(0, prefixLength)}alice@example.com.`;
      for (const out of [
        sanitizeDisplayText(raw),
        sanitizeErrorForLog(new Error(raw)),
        sanitizeDisplayError(new Error(raw), "fallback"),
        sanitizeAuditError(raw)!,
      ]) {
        expect(out.length).toBeLessThanOrEqual(500);
        for (const fragment of ["alice", "example.com", "example.co", "@ex", "lice@", "e.com"]) {
          expect(out).not.toContain(fragment);
        }
      }
    }
    expect(sanitizeDisplayText("SMTP rejected alice@example.com.")).toBe("SMTP rejected <EMAIL>.");
  });

  test("EMAIL-01 (215-A): asset multipliers and semver coordinates are not misread as email by the shared funnel", () => {
    for (const raw of [
      "Cannot decode icon@2x.webp or sprite@3x.png",
      "Cannot decode assets/icon@2x.png",
      "Cannot resolve package left-pad@1.3.0-rc from registry",
      "mypkg@1.2.3-rc.1",
    ]) {
      expect(sanitizeDisplayText(raw)).toBe(raw);
      expect(sanitizeErrorForLog(new Error(raw))).toBe(raw);
      expect(sanitizeDisplayText(raw)).not.toContain("<EMAIL>");
    }
  });
});
