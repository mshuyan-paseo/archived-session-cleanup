/**
 * Dispatch 218-A — ASC carries the shared redaction master (353 vectors at 217-M; 444 at 220-M). Covers the
 * hyphen-suffix, ASCII+IDN domain, RFC 5322 atext and quoted-string local-part regressions
 * through the repo's production exits (display/log/audit/RPC diagnostic funnel).
 */
import { describe, expect, test } from "vitest";

import {
  sanitizeDisplayError,
  sanitizeDisplayText,
  sanitizeErrorForLog,
} from "../shared/sanitize";
import { sanitizeAuditError } from "./audit/audit-log";
import { redactDiagnosticFields } from "./rpc-sanitize";

const CASES: Array<[string, string]> = [
  ["SMTP rejected alice@example.com-please", "SMTP rejected <EMAIL>-please"],
  ["SMTP rejected alice@example.com-please.", "SMTP rejected <EMAIL>-please."],
  ["user@example.com-oncall", "<EMAIL>-oncall"],
  ["alice@example.com-2fa", "<EMAIL>-2fa"],
  ["contact alice@example.com--retry", "contact <EMAIL>--retry"],
  ["contact alice@example.中国 now", "contact <EMAIL> now"],
  ["alice@example.中国移动", "<EMAIL>移动"],
  ["联系 alice@example.中国失败", "联系 <EMAIL>失败"],
  ["contact alice@sub.例子.公司 now", "contact <EMAIL> now"],
  ["alice&bob@example.com", "<EMAIL>"],
  ["alice#tag@example.com", "<EMAIL>"],
  ["alice/tag@example.com", "<EMAIL>"],
  ["alice=tag@example.com", "<EMAIL>"],
  ["alice~tag@example.com", "<EMAIL>"],
  ['"alice ops"@example.com', "<EMAIL>"],
  ["alice!!@example.com", "<EMAIL>"],
];

describe("218-A (217-M master): ASC production exits mask hyphen/IDN/atext/quoted emails whole", () => {
  test("display, display-error, log, audit and RPC diagnostic funnels", () => {
    for (const [raw, expected] of CASES) {
      const outputs: Array<[string, string | null]> = [
        ["sanitizeDisplayText", sanitizeDisplayText(raw)],
        ["sanitizeDisplayError", sanitizeDisplayError(new Error(raw), "fallback")],
        ["sanitizeErrorForLog", sanitizeErrorForLog(new Error(raw))],
        ["sanitizeAuditError", sanitizeAuditError(raw)],
      ];
      for (const [label, out] of outputs) {
        expect(out, `${label}: ${raw}`).toBe(expected);
        expect(sanitizeDisplayText(out!), `${label} idempotent: ${raw}`).toBe(out);
        for (const fragment of ["alice", "bob@", "example.com", "example.中国", "user@"]) {
          expect(out, `${label} leaked ${fragment}: ${raw}`).not.toContain(fragment);
        }
        expect(out).not.toContain("[REDACTED]@");
      }
      const rpc = redactDiagnosticFields({ error: raw, message: raw, detail: raw }) as Record<string, unknown>;
      for (const value of Object.values(rpc)) {
        if (typeof value !== "string") continue;
        expect(value, `rpc: ${raw}`).toBe(expected);
      }
    }
  });

  test("asset multipliers and semver package coordinates stay readable", () => {
    for (const raw of [
      "Cannot decode icon@2x.webp or sprite@3x.png",
      "Cannot decode assets/icon@2x.png",
      "Cannot resolve package left-pad@1.3.0-rc from registry",
      "mypkg@1.2.3-rc.1",
    ]) {
      expect(sanitizeDisplayText(raw)).toBe(raw);
      expect((redactDiagnosticFields({ error: raw }) as { error?: unknown }).error).toBe(raw);
    }
  });
});

describe("220-M (444 vectors): ASC production exits mask quoted-@, domain-literal, Chinese-suffix and .mov exactly, keep clip@2x.mov readable", () => {
  test("220-M display, display-error, log, audit and RPC diagnostic funnels mask quoted-@, domain-literal, Chinese-suffix and .mov exactly", () => {
    const cases220M: Array<[string, string]> = [
      ['"alice@example.com"@example.org', "<EMAIL>"],
      ["user@[192.168.1.1]", "<EMAIL>"],
      ["alice@example.网站优化", "<EMAIL>优化"],
      ["alice@example.mov", "<EMAIL>"],
      ["clip@2x.mov", "clip@2x.mov"],
    ];
    for (const [raw, expected] of cases220M) {
      const outputs: Array<[string, string | null]> = [
        ["sanitizeDisplayText", sanitizeDisplayText(raw)],
        ["sanitizeDisplayError", sanitizeDisplayError(new Error(raw), "fallback")],
        ["sanitizeErrorForLog", sanitizeErrorForLog(new Error(raw))],
        ["sanitizeAuditError", sanitizeAuditError(raw)],
      ];
      for (const [label, out] of outputs) {
        expect(out, `220-M ${label}: ${raw}`).toBe(expected);
        expect(sanitizeDisplayText(out!), `220-M ${label} idempotent: ${raw}`).toBe(out);
      }
      const rpc = redactDiagnosticFields({ error: raw, message: raw, detail: raw }) as Record<string, unknown>;
      for (const value of Object.values(rpc)) {
        if (typeof value !== "string") continue;
        expect(value, `220-M rpc: ${raw}`).toBe(expected);
        expect(sanitizeDisplayText(value), `220-M rpc idempotent: ${raw}`).toBe(value);
      }
    }
    for (const raw of ['"alice@example.com"@example.org', "user@[192.168.1.1]", "alice@example.网站优化", "alice@example.mov"]) {
      for (const out of [sanitizeDisplayText(raw), sanitizeDisplayError(new Error(raw), "fallback"), sanitizeErrorForLog(new Error(raw)), sanitizeAuditError(raw)]) {
        for (const fragment of ["alice@", "example.com", "example.org", "192.168.1.1", "example.网站", "example.mov"]) {
          expect(out, `220-M leaked ${fragment} from ${raw}`).not.toContain(fragment);
        }
      }
    }
  });
});
