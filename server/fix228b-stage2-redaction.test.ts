import { describe, expect, test } from "vitest";

import { sanitizeDisplayError, sanitizeDisplayText, sanitizeErrorForLog } from "../shared/sanitize";
import { createSanitizedSdkLogger, redactAndCapLog } from "./local-daemon-connection";

/**
 * Dispatch 228-B stage 2: the synced 228-M master masks a complete PEM
 * private-key block as one `<REDACTED>` through ASC's production funnels, and
 * the SDK diagnostics logger hides every non-home absolute path by default
 * (`mode:"all"`) while the legacy direct `redactAndCapLog` export keeps its
 * documented diagnostics-only contract. Every key/body below is a synthetic
 * fake fixture decoding to "NOT a real private key".
 */

const FAKE_RSA_PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtQiBzdGFnZTI7",
  "IE5PVCBhIHJlYWwgcHJpdmF0ZSBrZXk7IHRlc3Qtb25seSBwbGFjZWhvbGRlciBt",
  "YXRlcmlhbC4=",
  "-----END RSA PRIVATE KEY-----",
].join("\n");
const FORBIDDEN_PEM = [
  "BEGIN RSA PRIVATE KEY",
  "END RSA PRIVATE KEY",
  "U3ludGhldGljIFBFTS",
  "IE5PVCBhIHJlYWw",
  "YXRlcmlhbC4=",
];

function expectNoPem(out: string, label: string): void {
  for (const fragment of FORBIDDEN_PEM) {
    expect(out, `${label}: leaked PEM fragment ${fragment}: ${out}`).not.toContain(fragment);
  }
  expect(out.split("<REDACTED>").length - 1, `${label}: whole block becomes exactly one placeholder`).toBe(1);
}

describe("228-B stage2 ASC: PEM private-key blocks are masked whole by every production diagnostic funnel", () => {
  test("display, display-error, log and legacy redactAndCapLog replace header/body/short final line/footer with one <REDACTED>", () => {
    const raw = `before\n${FAKE_RSA_PEM}\nafter`;
    const cases: Array<[string, string, string]> = [
      ["sanitizeDisplayText", sanitizeDisplayText(raw), "before\n<REDACTED>\nafter"],
      ["sanitizeDisplayError", sanitizeDisplayError(new Error(raw), "fallback"), "before\n<REDACTED>\nafter"],
      ["sanitizeErrorForLog(string)", sanitizeErrorForLog(raw), "before\n<REDACTED>\nafter"],
      ["sanitizeErrorForLog(Error)", sanitizeErrorForLog(new Error(raw)), "before\n<REDACTED>\nafter"],
      ["redactAndCapLog", redactAndCapLog(raw), "before <REDACTED> after"],
    ];
    for (const [label, out, expected] of cases) {
      expect(out, label).toBe(expected);
      expectNoPem(out, label);
      expect(out.length, `${label}: bounded`).toBeLessThanOrEqual(500);
    }
    expect(sanitizeDisplayText(cases[0]![1]), "display idempotent").toBe(cases[0]![1]);
    expect(sanitizeErrorForLog(cases[2]![1]), "log idempotent").toBe(cases[2]![1]);
  });

  test("truncated/unclosed private-key header is fail-closed while surrounding diagnostics survive", () => {
    // The trailing non-PEM diagnostic line contains hyphens (not base64/PEM-armor shape), so fail-closed masking stops there.
    const truncated = "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nYXRlcmlhbC4=\nafter-diagnostic-kept";
    const out = sanitizeDisplayText(truncated);
    expect(out).toBe("before\n<REDACTED>\nafter-diagnostic-kept");
    for (const fragment of ["BEGIN OPENSSH", "b3BlbnNzaC1rZXktdjEAAAAA", "YXRlcmlhbC4="]) {
      expect(out).not.toContain(fragment);
    }
    const log = sanitizeErrorForLog(truncated);
    for (const fragment of ["BEGIN OPENSSH", "b3BlbnNzaC1rZXktdjEAAAAA", "YXRlcmlhbC4="]) {
      expect(log).not.toContain(fragment);
    }
    expect(log).toContain("<REDACTED>");
  });
});

describe("228-B stage2 ASC-2: createSanitizedSdkLogger hides non-home absolute paths by default", () => {
  test("POSIX /etc and /opt, C:\\ProgramData, custom-drive secrets and UNC share paths never reach the sink; home stays ~", () => {
    const lines: Array<{ line: string; level: string }> = [];
    const logger = createSanitizedSdkLogger({
      homeDir: "C:\\Users\\alice",
      sink: (line, level) => { lines.push({ line, level }); },
    });
    logger.warn({ err: new Error("open /etc/acme/ledger.db and /opt/corp/secret.env failed") }, "SDK bundle failure");
    logger.warn({ err: new Error("open C:\\ProgramData\\Paseo\\secret and D:\\CorpSecrets\\acme\\keys\\prod.json missing") }, "windows failure");
    logger.warn({ err: new Error("share \\\\fileserver\\finance\\2026\\budget.xlsx missing") }, "unc failure");
    logger.warn({ err: new Error("home C:\\Users\\alice\\project\\secret.txt denied") }, "home failure");
    expect(lines).toHaveLength(4);
    const all = lines.map((entry) => entry.line).join("\n");
    for (const forbidden of [
      "/etc/acme", "ledger.db", "/opt/corp", "secret.env", "C:\\ProgramData", "Paseo",
      "D:\\CorpSecrets", "acme", "keys\\prod.json", "ProgramData", "\\\\fileserver", "fileserver",
      "finance", "budget.xlsx", "C:\\Users", "alice", "project", "secret.txt",
    ]) {
      expect(all, `SDK diagnostics must not contain non-home/home private path fragment ${forbidden}: ${all}`).not.toContain(forbidden);
    }
    expect(lines[0]!.line).toContain("[路径已隐藏]");
    expect(lines[1]!.line).toContain("[路径已隐藏]");
    expect(lines[2]!.line).toContain("[路径已隐藏]");
    expect(lines[3]!.line).toContain("home ~");
    expect(lines[3]!.line).not.toContain("[路径已隐藏]");
    for (const entry of lines) expect(entry.level).toBe("warn");
  });

  test("SDK logger masks PEM private-key blocks whole (even inside Error.message) and keeps legacy direct redactAndCapLog diagnostics-only", () => {
    const lines: string[] = [];
    const logger = createSanitizedSdkLogger({ homeDir: "C:\\Users\\alice", sink: (line) => { lines.push(line); } });
    logger.warn({ err: new Error(`pem ${FAKE_RSA_PEM}`) }, "pem failure");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("pem <REDACTED>");
    for (const fragment of FORBIDDEN_PEM) expect(lines[0]).not.toContain(fragment);
    expect(lines[0]!.split("<REDACTED>").length - 1).toBe(1);
    // The exported direct helper is intentionally unchanged (mode "home"); only the SDK logger defaults to "all".
    expect(redactAndCapLog("legacy diagnostics path /etc/acme/ledger.db stays readable")).toContain("/etc/acme/ledger.db");
  });
});
