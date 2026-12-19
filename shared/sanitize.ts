/**
 * Single authoritative error-text redaction + length-cap for archived-session-cleanup
 * (dispatch 65-A R2-G1-04 / ledger C2). Pure, zero-dependency, safe for BOTH the server and
 * client bundles (no `node:` imports). Every error-log exit AND the durable audit trail converge
 * here so a raw Error object / unredacted credential can never reach a log call or the trail.
 *
 * The rule set is kept identical to the former inline `sanitizeAuditError` so the audit-trail
 * contract is unchanged: ANSI/control strip, URL userinfo, email, Bearer, credential key=value,
 * long secret-like runs; then a length cap with a truncation marker. Redaction runs BEFORE the
 * cap so a secret straddling the slice boundary can never leak a partial token.
 */

/** Redact credential material / PII from free-form text (no length cap here). */
export function redactSecretText(text: string): string {
  let clean = text;
  // ANSI escape sequences and non-printable control characters.
  clean = clean.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  clean = clean.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  // URL-embedded credentials `scheme://user:pass@host`: redact the userinfo, keep the host. Runs
  // BEFORE the email rule, which would otherwise eat `pass@host` and hide the host.
  clean = clean.replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://<REDACTED>@");
  // Email addresses.
  clean = clean.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<EMAIL>");
  // Bearer tokens and explicit credential key=value / key: value pairs.
  clean = clean.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>");
  clean = clean.replace(
    /\b(token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization)\s*[=:]\s*\S+/gi,
    "$1=<REDACTED>",
  );
  // Long secret-like runs (hex/base64 tokens, hashes) — never human diagnostics.
  clean = clean.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, "<REDACTED>");
  return clean;
}

/** Cap text to maxLen with the audit-trail truncation marker. */
export function capText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen)}…[truncated]` : text;
}

/** Message-only extraction (no stack/objects), mirroring the fleet describeError convention. */
export function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sanitized, length-capped error text for a LOG call: message only (never a raw object/stack),
 * redacted before capping. Pass the RESULT to console/log — never the raw error itself.
 */
export function sanitizeErrorForLog(error: unknown, maxLen = 500): string {
  return capText(redactSecretText(errorToMessage(error)), maxLen);
}
