/**
 * Dispatch 218-A/220-A/232 final — ASC carries the approved 229-1 shared master
 * (`70c3f6ab…`, 560 vectors). The older regression inputs are retained and their
 * exact expectations are aligned with 229-1 U1/U2: the closed delimiter set does
 * not contain "." or "-", so hyphen/IDN/CJK tails are masked whole; asset
 * multipliers and clip@2x.mov now mask by default; only P2 package coordinates
 * with an allowed final label stay readable. Covered through the repo's
 * production exits (display/log/audit/RPC diagnostic funnel).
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
  ["SMTP rejected alice@example.com-please", "SMTP rejected <EMAIL>"],
  ["SMTP rejected alice@example.com-please.", "SMTP rejected <EMAIL>"],
  ["user@example.com-oncall", "<EMAIL>"],
  ["alice@example.com-2fa", "<EMAIL>"],
  ["contact alice@example.com--retry", "contact <EMAIL>"],
  ["contact alice@example.中国 now", "contact <EMAIL> now"],
  ["alice@example.中国移动", "<EMAIL>"],
  ["联系 alice@example.中国失败", "联系 <EMAIL>"],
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

  test("asset multipliers mask whole under 229-1; allowed P2 package coordinates stay readable", () => {
    for (const [raw, expected] of [
      ["Cannot decode icon@2x.webp or sprite@3x.png", "Cannot decode <EMAIL> or <EMAIL>"],
      ["Cannot decode assets/icon@2x.png", "Cannot decode <EMAIL>"],
    ] as const) {
      expect(sanitizeDisplayText(raw)).toBe(expected);
      expect((redactDiagnosticFields({ error: raw }) as { error?: unknown }).error).toBe(expected);
      expect(sanitizeDisplayText(raw)).not.toContain("icon@2x");
      expect(sanitizeDisplayText(raw)).not.toContain("sprite@3x");
    }
    for (const raw of [
      "Cannot resolve package left-pad@1.3.0-rc from registry",
      "mypkg@1.2.3-rc.1",
      "semver+meta pkg@1.2.3+build.5",
    ]) {
      expect(sanitizeDisplayText(raw)).toBe(raw);
      expect((redactDiagnosticFields({ error: raw }) as { error?: unknown }).error).toBe(raw);
    }
  });
});

describe("229-1 (560 vectors): ASC production exits mask quoted-@, domain-literal, Chinese tail, .mov and clip@2x.mov whole", () => {
  test("229-1 display, display-error, log, audit and RPC diagnostic funnels mask quoted-@, domain-literal, Chinese tail, .mov and clip@2x.mov exactly", () => {
    const cases220M: Array<[string, string]> = [
      ['"alice@example.com"@example.org', "<EMAIL>"],
      ["user@[192.168.1.1]", "<EMAIL>"],
      ["alice@example.网站优化", "<EMAIL>"],
      ["alice@example.mov", "<EMAIL>"],
      ["clip@2x.mov", "<EMAIL>"],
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
    for (const raw of ['"alice@example.com"@example.org', "user@[192.168.1.1]", "alice@example.网站优化", "alice@example.mov", "clip@2x.mov"]) {
      for (const out of [sanitizeDisplayText(raw), sanitizeDisplayError(new Error(raw), "fallback"), sanitizeErrorForLog(new Error(raw)), sanitizeAuditError(raw)]) {
        for (const fragment of ["alice@", "example.com", "example.org", "192.168.1.1", "example.网站", "example.mov", "clip@2x", "2x.mov"]) {
          expect(out, `220-M leaked ${fragment} from ${raw}`).not.toContain(fragment);
        }
      }
    }
  });
});
