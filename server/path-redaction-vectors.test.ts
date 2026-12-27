/**
 * Unified path/credential/e-mail acceptance for archived-session-cleanup.
 *
 * Dispatch 140-B (ASC-A2 supplement) copied the fleet's 20 synthetic path samples
 * into this repo. Dispatch 144-M synced the fleet fixture; dispatch 215-A (213-M
 * master) advanced it, and dispatch 220-A stage 2 (220-M master) advanced it to 444; dispatch
 * 224-M advanced it to 475 (31 new d224-* e-mail/IDN/version-prefix vectors); dispatch
 * 228-B stage 2 synced the 228-M master and advanced it to 487 (12 new d228m-* PEM
 * private-key whole-block / preserved public-block vectors). The 232 final closeout
 * synced the approved 229-1 master (`70c3f6ab…`) and its 560-vector fixture (73 new
 * d229-* U1/U2/P2/network/cap vectors); R141 r15 advanced the fixture to 1,892 vectors
 * (r141-* / r141r2..r15 URL-credential, quoted-local/e-mail and release-gate vectors).
 * Every privacy mustNotContain assertion is kept verbatim and shared parity additionally
 * checks each vector's `expectedOutput`.
 * `shared/private-text-redaction.ts` is the single authority for path, credential and
 * e-mail redaction (including whole PEM private-key blocks). This repo's funnels
 * (`shared/sanitize.ts`) delegate to it with the repo's own placeholders and no
 * `network` declaration (network masking stays default-off for this repo):
 *   path → `〔路径已脱敏〕` (home-class paths included), credential → `<REDACTED>`,
 *   e-mail → `<EMAIL>`, strict 500 cap with `…[truncated]`.
 *
 * Coverage:
 *  1. fixture integrity (1,892 unique vectors copied inside the repo);
 *  2. shared-authority parity: `redactPrivateText(input, vector.options)` satisfies
 *     every vector's mustNotContain / mustContain / expectedOutput / idempotency;
 *  3. repo pure `redactAbsolutePaths` over the path-only vectors;
 *  4. repo display funnel (`sanitizeDisplayText`), log funnel (`sanitizeErrorForLog`)
 *     and RPC diagnostic boundary (`redactDiagnosticFields`) over the vectors that do
 *     not require an explicit non-default `network` policy or a custom e-mail
 *     placeholder (those stay covered by shared parity above); fixture placeholders
 *     map to this repo's placeholders, and this repo ALWAYS redacts e-mail addresses;
 *  5. long prefixes pushing the input across the 500-char cap leave no fragment
 *     (redact BEFORE cap), plus the literal anchor tests bound by REQUIREMENTS.
 *
 * No sample-specific special-casing beyond the documented placeholder mapping and
 * the repo's stricter always-redact-e-mail policy.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  redactAbsolutePaths,
  sanitizeDisplayText,
  sanitizeErrorForLog,
} from "../shared/sanitize";
import { redactPrivateText, type RedactPrivateTextOptions } from "../shared/private-text-redaction";
import { redactDiagnosticFields } from "./rpc-sanitize";

interface Vector {
  id: string;
  input: string;
  mustNotContain: string[];
  mustContain: string[];
  expectedOutput?: string;
  options?: RedactPrivateTextOptions;
}
const fixture = JSON.parse(
  readFileSync(new URL("./__fixtures__/path-redaction-vectors.json", import.meta.url), "utf8"),
) as { vectors: Vector[] };
const vectors = fixture.vectors;
const EXPECTED_VECTORS = 1892;

// This repo's placeholders differ from the shared defaults used in the fixture's
// mustContain expectations. Only placeholder spellings are mapped; secret/path
// fragments are never rewritten.
const REPO_PLACEHOLDER_MAP: ReadonlyArray<readonly [string, string]> = [
  ["[REDACTED]", "<REDACTED>"],
  ["[邮箱已隐藏]", "<EMAIL>"],
];

function repoMustContain(vector: Vector): string[] {
  return vector.mustContain.map((fragment) =>
    REPO_PLACEHOLDER_MAP.reduce((text, [from, to]) => text.split(from).join(to), fragment),
  );
}

// 229-1: declarative network identifiers are per-repo opt-in and this repo keeps
// them OFF; custom e-mail placeholders are likewise a caller option the repo
// funnels do not pass. Those vectors are exercised verbatim in shared parity.
const REPO_FUNNEL_VECTORS = vectors.filter(
  (vector) => !vector.options?.network && vector.options?.emailPlaceholder === undefined,
);

// Vectors that are EXCLUSIVELY credentials / e-mail / mixed sentinels (not pure
// path samples) are out of scope for the path-only `redactAbsolutePaths`.
// Dispatch 218-A / 217-M added 61 exclusively-email `d217-*` vectors, dispatch 220-M added 91
// exclusively-email/resource `d220m-*` vectors, and dispatch 224-M added 31 exclusively-email
// `d224-*` vectors (mixed-script IDN, punycode, version-prefixed labels, rollbacks), and
// dispatch 228-M added 12 `d228m-*` PEM credential/public-material vectors, and
// 229-1 added 73 `d229-*` e-mail/network/cap vectors plus reversed the d213-nonemail
// asset expectations to masking; they are covered by shared parity and the applicable
// display/log/RPC funnels, never by the path-only function.
const NON_PATH_VECTOR = /^(?:cred-|rw1-|d144-|email-|m03-|d213-email-|d213-nonemail-|d217-|d220m-|d224-|d228m-|d229-|r141)/;

// A long CJK prefix (not a secret-like ASCII run, no path start) so the path
// straddles the 500-char display cap. Two offsets bracket the boundary.
const PREFIXES = ["前置文本".repeat(120), "前置文本".repeat(124)];

function expectNoFragments(text: string, vector: Vector, label = ""): void {
  for (const fragment of vector.mustNotContain) {
    expect(text, `${vector.id}${label}: fragment "${fragment}" must be redacted`).not.toContain(fragment);
  }
}
function expectKept(text: string, expected: string[], vector: Vector, label = ""): void {
  for (const fragment of expected) {
    expect(text, `${vector.id}${label}: fragment "${fragment}" must survive`).toContain(fragment);
  }
}

describe("path-redaction vectors: fixture integrity", () => {
test("the copied fixture carries all 1892 shared vectors", () => {
    expect(vectors).toHaveLength(EXPECTED_VECTORS);
    expect(new Set(vectors.map((vector) => vector.id)).size).toBe(EXPECTED_VECTORS);
    // The first 20 synthetic samples from dispatch 139/140-B are the stable prefix.
    expect(vectors.slice(0, 20).map((vector) => vector.id)).toEqual([
      "win-quoted",
      "win-quoted-space-cjk",
      "win-home-quoted-cjk",
      "win-unquoted-space",
      "win-unquoted-nonhome-space",
      "win-forward-slash",
      "win-cjk-guidance",
      "win-two-paths",
      "win-extended",
      "unc-unquoted",
      "unc-quoted-space",
      "file-url",
      "posix-home-space",
      "posix-mac",
      "posix-other",
      "posix-quoted-space-cjk",
      "keep-url",
      "keep-mime",
      "keep-command",
      "keep-cjk",
    ]);
  });
});

describe("path-redaction vectors: shared authority parity (redactPrivateText + vector options)", () => {
  for (const vector of vectors) {
    test(`${vector.id}: shared redactPrivateText satisfies mustNotContain / mustContain / idempotent`, () => {
      const options = vector.options ?? {};
      const once = redactPrivateText(vector.input, options);
      expectNoFragments(once, vector);
      expectKept(once, vector.mustContain, vector);
      if (vector.expectedOutput !== undefined) expect(once).toBe(vector.expectedOutput);
      expect(redactPrivateText(once, options)).toBe(once);
    });
  }
});

describe("path-redaction vectors: repo pure redactAbsolutePaths over path vectors", () => {
  const pathVectors = vectors.filter((vector) => !NON_PATH_VECTOR.test(vector.id));
  test("the path-only vector subset is non-trivial", () => {
    expect(pathVectors.length).toBeGreaterThanOrEqual(40);
    expect(pathVectors.length).toBeLessThan(EXPECTED_VECTORS);
  });
  for (const vector of pathVectors) {
    test(`${vector.id}: redactAbsolutePaths redacts / keeps / idempotent`, () => {
      const once = redactAbsolutePaths(vector.input);
      expectNoFragments(once, vector);
      expectKept(once, vector.mustContain, vector);
      expect(redactAbsolutePaths(once)).toBe(once);
    });
  }
});

describe("path-redaction vectors: display funnel (UI) redact-then-cap", () => {
  for (const vector of REPO_FUNNEL_VECTORS) {
    const mustContain = repoMustContain(vector);
    test(`${vector.id}: display funnel keeps detail, redacts, idempotent`, () => {
      const once = sanitizeDisplayText(vector.input);
      expectNoFragments(once, vector);
      expectKept(once, mustContain, vector);
      expect(sanitizeDisplayText(once)).toBe(once);
    });
    test(`${vector.id}: long prefix across the 500 cap leaves no forbidden fragment`, () => {
      for (const prefix of PREFIXES) {
        const capped = sanitizeDisplayText(prefix + vector.input);
        expectNoFragments(capped, vector, " (long prefix)");
        expect(capped.length).toBeLessThanOrEqual(500);
      }
    });
  }
});

describe("path-redaction vectors: log funnel (all absolute paths + credentials + e-mail)", () => {
  for (const vector of REPO_FUNNEL_VECTORS) {
    const mustContain = repoMustContain(vector);
    test(`${vector.id}: log funnel redacts, keeps detail and stays idempotent`, () => {
      const once = sanitizeErrorForLog(new Error(vector.input));
      expectNoFragments(once, vector);
      expectKept(once, mustContain, vector);
      expect(sanitizeErrorForLog(new Error(once))).toBe(once);
    });
  }
});

describe("path-redaction vectors: RPC diagnostic boundary", () => {
  for (const vector of REPO_FUNNEL_VECTORS) {
    const mustContain = repoMustContain(vector);
    test(`${vector.id}: RPC error/warning diagnostic fields are redacted; functional id survives`, () => {
      const out = redactDiagnosticFields({
        error: vector.input,
        warnings: [vector.input],
        agentId: "ag-1",
      }) as { error: string; warnings: string[]; agentId: string };
      expectNoFragments(out.error, vector, " (error)");
      expectNoFragments(out.warnings[0]!, vector, " (warnings[0])");
      expectKept(out.error, mustContain, vector, " (error)");
      expectKept(out.warnings[0]!, mustContain, vector, " (warnings[0])");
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
