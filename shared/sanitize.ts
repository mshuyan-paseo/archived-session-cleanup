/**
 * Single authoritative diagnostic-redaction + length-cap facade for
 * archived-session-cleanup (dispatch 65-A R2-G1-04, extended by dispatch 144-M).
 *
 * Dispatch 144-M: ALL path, credential and e-mail rules now come from the fleet's
 * single shared authority `./private-text-redaction.ts` (synced verbatim from
 * `scripts/templates/private-text-redaction.ts`). This module keeps ONLY the
 * repo's presentation contract around it:
 *  - ANSI escape / non-printable control pre-cleanup before the shared scanner;
 *  - placeholders: paths `〔路径已脱敏〕`, credentials `<REDACTED>`, e-mail `<EMAIL>`;
 *  - the 500-char diagnostic cap with `…[truncated]` counted INSIDE the cap;
 *  - Error -> message extraction and the repo's exported funnel names.
 * No repo-local path or credential regex remains here.
 *
 * Pure, zero-dependency and client-safe: neither this file nor the shared module
 * imports `node:*`, so the server bundle, the client bundle and the durable audit
 * trail all converge on the same rules. Redaction always runs BEFORE the cap so a
 * secret or path straddling the slice boundary can never leak a partial token.
 * Functional data (ids / paths used for operations / cwd) must NOT be passed here.
 */

import { redactPaths, redactPrivateText } from "./private-text-redaction.ts";

/** Placeholder for every absolute path (home-class paths included: stricter repo policy). */
export const PATH_PLACEHOLDER = "〔路径已脱敏〕";
/** Placeholder for credential material (repo's existing display/log wording). */
export const CREDENTIAL_PLACEHOLDER = "<REDACTED>";
/** Placeholder for e-mail addresses (repo's existing audit/display wording). */
export const EMAIL_PLACEHOLDER = "<EMAIL>";
/** Truncation marker counted inside every diagnostic cap. */
const TRUNCATION_MARKER = "…[truncated]";
/** Strict display / audit / log cap (dispatch 93 R4-A-01). */
const DIAGNOSTIC_CAP = 500;

/**
 * Strip ANSI CSI escape sequences and non-printable control characters before the
 * shared redaction scanner (keeps TAB / LF / CR). The shared module intentionally
 * treats control characters as hard boundaries; removing them first keeps the
 * repo's former terminal-safety contract and lets a path/secret next to an escape
 * sequence still be scanned.
 */
function precleanTerminalControl(text: string): string {
  return text
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

/** Shared funnel options for every diagnostic exit of this repo. */
const DIAGNOSTIC_REDACTION = {
  mode: "all",
  placeholder: PATH_PLACEHOLDER,
  homePlaceholder: PATH_PLACEHOLDER,
  credentialPlaceholder: CREDENTIAL_PLACEHOLDER,
  redactEmails: true,
  emailPlaceholder: EMAIL_PLACEHOLDER,
} as const;

/**
 * Truncation marker appended when capping. Dispatch 93 (R4-A-01): the marker is counted
 * WITHIN maxLen so every funnel output (log / audit trail / display) is STRICTLY <= maxLen
 * chars — the former slice-then-append form produced maxLen+12 and let prefix-concatenated
 * display strings ride above the cap. Kept repo-local: it is truncation-only, not a sanitizer.
 */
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
 * Redact ALL absolute paths (diagnostic text only), delegated to the shared
 * character-scanner (`redactPaths`, mode "all"). Home-class paths use the same
 * placeholder as every other absolute path. ANSI/control sequences are stripped
 * first; normal URLs, MIME types and slash words stay intact.
 */
export function redactAbsolutePaths(text: string): string {
  return redactPaths(precleanTerminalControl(String(text ?? "")), {
    mode: "all",
    placeholder: PATH_PLACEHOLDER,
    homePlaceholder: PATH_PLACEHOLDER,
  });
}

/**
 * Home-class path normalization to `~` for callers that need ONLY home-class
 * redaction (delegated to shared `redactPaths`, mode "home"). The shared strong
 * contract replaces the WHOLE home-class path span with `~` (no trailing path
 * fragments); non-home absolute text is left untouched.
 */
export function redactHomePath(text: string, homeDir: string): string {
  return redactPaths(precleanTerminalControl(String(text ?? "")), {
    mode: "home",
    homeDirs: homeDir ? [homeDir] : [],
    homePlaceholder: "~",
  });
}

/**
 * Full shared diagnostic funnel without a length cap: all absolute paths, then
 * credentials, then e-mail. Used where the caller applies its own cap or only
 * needs the redacted string.
 */
export function redactPathsAndSecrets(text: string): string {
  return redactPrivateText(precleanTerminalControl(String(text ?? "")), DIAGNOSTIC_REDACTION);
}

/**
 * @deprecated 144-M: retained only as a legacy alias so older call sites keep
 * compiling. It now runs the FULL shared funnel (paths + credentials + e-mail),
 * never a credential-only regex; new code should call sanitizeErrorForLog /
 * sanitizeDisplayText / sanitizeDisplayError / sanitizeAuditError.
 */
export function redactSecretText(text: string): string {
  return redactPathsAndSecrets(text);
}

/**
 * Sanitized, length-capped error text for a LOG call: message only (never a raw object/stack),
 * redacted before capping. Pass the RESULT to console/log — never the raw error itself.
 */
export function sanitizeErrorForLog(error: unknown, maxLen = DIAGNOSTIC_CAP): string {
  const message = precleanTerminalControl(errorToMessage(error));
  return redactPrivateText(message, {
    ...DIAGNOSTIC_REDACTION,
    maxLength: maxLen,
    truncationMarker: TRUNCATION_MARKER,
  });
}

/**
 * Redact + cap an already-built display string (e.g. an adapter scan warning or a
 * batch item error) before it reaches a user-visible warning/result surface.
 */
export function sanitizeDisplayText(text: string): string {
  const message = precleanTerminalControl(String(text ?? ""));
  return redactPrivateText(message, {
    ...DIAGNOSTIC_REDACTION,
    maxLength: DIAGNOSTIC_CAP,
    truncationMarker: TRUNCATION_MARKER,
  });
}

/**
 * Dispatch 89-A R3-G1-03 (C2 display convergence): sanitized, length-capped error text for a
 * USER-VISIBLE surface — a cleanup/repair result row, an operation snapshot error, a toast or an
 * audit/gateway warning rendered by the client. Mirrors the errorMessage selection (an Error's
 * non-blank message wins, else the fallback) then delegates to the full shared funnel.
 */
export function sanitizeDisplayError(error: unknown, fallback: string): string {
  const message = error instanceof Error && error.message.trim() ? error.message : fallback;
  return sanitizeDisplayText(message);
}
