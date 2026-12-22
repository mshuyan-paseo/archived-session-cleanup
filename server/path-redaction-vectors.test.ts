/**
 * ASC-A2 supplement (dispatch 140-B / 139 §5): unified acceptance against the
 * 20 synthetic path-redaction vectors. The fixture is copied INTO the repo
 * (server/__fixtures__/path-redaction-vectors.json) — never referenced from
 * outside the repo at runtime.
 *
 * For every vector we assert, across the display funnel (sanitizeDisplayText),
 * the log funnel (sanitizeErrorForLog) and the RPC diagnostic boundary
 * (redactDiagnosticFields):
 *  - mustNotContain: no listed fragment survives (incl. unquoted space paths,
 *    UNC / \\?\ prefixes, quoted whole segments, full-width hard boundaries);
 *  - mustContain: required readable detail / kept non-paths survive;
 *  - idempotency: a second redaction pass changes nothing;
 *  - long-prefix: a long CJK prefix pushes the path across the repo's 500-char
 *    truncation boundary and no fragment rides above the cap (redact BEFORE cap).
 *
 * No sample-specific special-casing: the same pure redactAbsolutePaths rules
 * satisfy every vector.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  redactAbsolutePaths,
  sanitizeDisplayText,
  sanitizeErrorForLog,
} from "../shared/sanitize";
import { redactDiagnosticFields } from "./rpc-sanitize";

interface Vector {
  id: string;
  input: string;
  mustNotContain: string[];
  mustContain: string[];
}
const fixture = JSON.parse(
  readFileSync(new URL("./__fixtures__/path-redaction-vectors.json", import.meta.url), "utf8"),
) as { vectors: Vector[] };
const vectors = fixture.vectors;

// A long CJK prefix (not a secret-like ASCII run, no path start) so the path
// straddles the 500-char display cap. Two offsets bracket the boundary.
const PREFIXES = ["前置文本".repeat(120), "前置文本".repeat(124)];

function expectNoFragments(text: string, vector: Vector): void {
  for (const fragment of vector.mustNotContain) {
    expect(text, `${vector.id}: fragment "${fragment}" must be redacted`).not.toContain(fragment);
  }
}
function expectKept(text: string, vector: Vector): void {
  for (const fragment of vector.mustContain) {
    expect(text, `${vector.id}: fragment "${fragment}" must survive`).toContain(fragment);
  }
}

describe("path-redaction vectors: fixture integrity", () => {
  test("the copied fixture carries all 20 synthetic vectors", () => {
    expect(vectors).toHaveLength(20);
  });
});

describe("path-redaction vectors: pure redactAbsolutePaths", () => {
  for (const vector of vectors) {
    test(`${vector.id}: mustNotContain / mustContain / idempotent`, () => {
      const once = redactAbsolutePaths(vector.input);
      expectNoFragments(once, vector);
      expectKept(once, vector);
      expect(redactAbsolutePaths(once)).toBe(once);
    });
  }
});

describe("path-redaction vectors: display funnel (UI) redact-then-cap", () => {
  for (const vector of vectors) {
    test(`${vector.id}: display funnel keeps detail, redacts paths, idempotent`, () => {
      const once = sanitizeDisplayText(vector.input);
      expectNoFragments(once, vector);
      expectKept(once, vector);
      expect(sanitizeDisplayText(once)).toBe(once);
    });
    test(`${vector.id}: long prefix across the 500 cap leaves no path fragment`, () => {
      for (const prefix of PREFIXES) {
        const capped = sanitizeDisplayText(prefix + vector.input);
        expectNoFragments(capped, vector);
        expect(capped.length).toBeLessThanOrEqual(500);
      }
    });
  }
});

describe("path-redaction vectors: log funnel (home-type and all paths)", () => {
  for (const vector of vectors) {
    test(`${vector.id}: log funnel redacts paths and stays idempotent`, () => {
      const once = sanitizeErrorForLog(new Error(vector.input));
      expectNoFragments(once, vector);
      expect(sanitizeErrorForLog(new Error(once))).toBe(once);
    });
  }
});

describe("path-redaction vectors: RPC diagnostic boundary", () => {
  for (const vector of vectors) {
    test(`${vector.id}: RPC error/warning diagnostic fields redact paths`, () => {
      const out = redactDiagnosticFields({
        error: vector.input,
        warnings: [vector.input],
        agentId: "ag-1",
      }) as { error: string; warnings: string[]; agentId: string };
      expectNoFragments(out.error, vector);
      expectNoFragments(out.warnings[0]!, vector);
      expect(out.agentId).toBe("ag-1");
    });
  }
});

describe("path-redaction: Chinese explanation present for redacted paths", () => {
  test("a redacted English warning keeps readable detail plus a Chinese note", () => {
    const out = redactAbsolutePaths("EACCES: permission denied, open 'E:\\私有目录\\文件.txt'");
    expect(out).toContain("EACCES: permission denied, open");
    expect(out).toContain("路径已脱敏");
    expect(out).not.toContain("私有目录");
  });
});

// Literal-title anchors (bindable by check-requirements, which matches source
// test titles literally; the per-vector loop above uses generated titles).
describe("path-redaction vectors: representative literal anchors", () => {
  test("win-unquoted-space: an unquoted space path is fully redacted in the display funnel", () => {
    const out = sanitizeDisplayText("failed reading C:\\Users\\bob smith\\My Docs\\a.txt now");
    for (const f of ["bob", "smith", "My Docs", "a.txt"]) expect(out).not.toContain(f);
  });
  test("unc-quoted-space: a quoted UNC segment with spaces is fully redacted", () => {
    const out = sanitizeDisplayText("failed '\\\\srv\\共享 目录\\bob dir\\x y.txt'");
    for (const f of ["srv", "共享", "目录", "bob dir", "y.txt"]) expect(out).not.toContain(f);
  });
  test("win-home-quoted-cjk: a long prefix across the 500 cap leaves no path fragment", () => {
    const input = "custom failure at \"C:\\Users\\王 五\\我的 文档\\报 告.docx\"";
    const out = sanitizeDisplayText("前置文本".repeat(124) + input);
    for (const f of ["王", "五\\", "文档", "告.docx"]) expect(out).not.toContain(f);
    expect(out.length).toBeLessThanOrEqual(500);
  });
  test("keep-url: a remote https URL is preserved verbatim", () => {
    const out = sanitizeDisplayText("远端 https://github.com/org/repo.git 拒绝写入");
    expect(out).toContain("https://github.com/org/repo.git");
    expect(out).toContain("拒绝写入");
  });
});
