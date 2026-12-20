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

/**
 * Truncation marker appended when capping. Dispatch 93 (R4-A-01): the marker is counted
 * WITHIN maxLen so every funnel output (log / audit trail / display) is STRICTLY <= maxLen
 * chars — the former slice-then-append form produced maxLen+12 and let prefix-concatenated
 * display strings ride above the cap.
 */
const TRUNCATION_MARKER = "…[truncated]";

/** Cap text to strictly <= maxLen chars, marker included; short text passes unchanged. */
export function capText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const keep = Math.max(0, maxLen - TRUNCATION_MARKER.length);
  return `${text.slice(0, keep)}${TRUNCATION_MARKER}`;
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

/**
 * Dispatch 89-A R3-G1-03 (C2 display convergence): sanitized, length-capped error text for a
 * USER-VISIBLE surface — a cleanup/repair result row, an operation snapshot error, a toast or an
 * audit/gateway warning rendered by the client. Uses the SAME redaction core as the durable audit
 * trail (sanitizeAuditError) so a secret-bearing provider CLI stderr can never reach the UI raw,
 * while a readable diagnostic summary survives. Mirrors the errorMessage selection (an Error's
 * non-blank message wins, else the fallback) then redacts BEFORE capping.
 */
export function sanitizeDisplayError(error: unknown, fallback: string): string {
  const message = error instanceof Error && error.message.trim() ? error.message : fallback;
  return capText(redactSecretText(message), 500);
}

/**
 * Dispatch 89-A R3-G1-03: redact + cap an already-built display string (e.g. an adapter scan
 * warning or a batch item error) before it reaches a user-visible warning/result surface.
 */
export function sanitizeDisplayText(text: string): string {
  return capText(redactSecretText(text), 500);
}
