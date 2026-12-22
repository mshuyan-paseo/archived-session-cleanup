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

/** Escape a string for literal use inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * ASC-A2 (dispatch 140-B): normalize a private home-directory prefix to `~`
 * (fleet `local-daemon-connection.ts` redactHomePaths / dsh-orchestrator
 * redactHomePath parity). PURE and client-safe: the home directory is an
 * injectable parameter (server callers pass `os.homedir()` / the injected
 * sandbox home), so this module keeps zero `node:` imports.
 *
 * Matching rules:
 *  - the given home matches only as a FULL prefix (followed by a separator or
 *    end-of-string, so `Alice` never partially matches `Alice2`);
 *  - `\` and `/` separators are interchangeable;
 *  - Windows-shaped homes (drive letter or UNC) match case-insensitively,
 *    POSIX homes keep their case;
 *  - other users' home segments are redacted too: `X:\Users\<name>`,
 *    `/home/<name>`, `/Users/<name>`.
 * Non-home text is untouched. Run BEFORE any length cap so a path fragment can
 * never ride above the cap. Functional data (ids / paths used for operations)
 * must NOT be passed through this — it is for diagnostic text only.
 */
export function redactHomePath(text: string, homeDir: string): string {
  const home = homeDir.replace(/[\\/]+$/, "");
  let out = text;
  if (home) {
    const winStyle = /^[A-Za-z]:[\\/]/.test(home) || home.startsWith("\\\\");
    const pattern = home.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
    out = out.replace(new RegExp(pattern + "(?=[\\\\/]|$)", winStyle ? "gi" : "g"), "~");
  }
  return out
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>|]+(?=[\\/]|$)/gi, "~")
    .replace(/\/home\/[^/\s"'<>|]+(?=\/|$)/g, "~")
    .replace(/\/Users\/[^/\s"'<>|]+(?=\/|$)/g, "~");
}

/**
 * ASC-A2 supplement (dispatch 140-B / 139 §5): redact ALL absolute paths from
 * diagnostic text — not only home paths. Pure and client-safe (pattern-based,
 * zero `node:` imports), so it converges the display / log / RPC-return funnels.
 *
 * Coverage (accepted against path-redaction-vectors.json, 20 synthetic samples):
 *  - quoted absolute paths: the WHOLE quoted segment is masked (spaces / CJK
 *    inside included), single or double quotes;
 *  - Windows drive paths (back or forward slash), UNC `\\srv\share`, extended
 *    `\\?\C:\...`, and `file:///` URLs;
 *  - POSIX absolute paths (`/home/...`, `/Users/...`, `/opt/...`, `/srv/...`);
 *  - unquoted paths containing spaces are consumed greedily up to a HARD
 *    boundary (full-width CJK punctuation, quotes, control chars) — when the
 *    boundary is unclear we over-mask rather than leave a fragment;
 *  - normal URLs (`https://...`), MIME types (`audio/mpeg`), slash words
 *    (`and/or`, `n/a`) and commands are NOT paths and stay intact (negative
 *    lookbehind guards the path-start position).
 *
 * The placeholder carries a Chinese note so a processed English warning keeps
 * its readable detail plus a Chinese explanation of the redaction. Functional
 * data (ids / paths used for operations) must NOT be passed through this.
 * Idempotent: the placeholder contains no path start, so a second pass is a
 * no-op. Run BEFORE the length cap so no path fragment can ride above the cap.
 */
const PATH_PLACEHOLDER = "〔路径已脱敏〕";
// Hard boundaries that end an unquoted path tail: control chars, quotes, angle
// brackets / pipe, and full-width CJK punctuation (incl. the placeholder's own
// brackets so a second pass never re-consumes it).
const PATH_TAIL = "[^\\u0000-\\u001f'\"<>|，。；：！？、（）【】《》「」『』…—·〔〕]*";
const ABS_START = /(?:[A-Za-z]:[\\/])|(?:\\\\)|(?:^\/)|(?:file:\/\/)/;

export function redactAbsolutePaths(text: string): string {
  let out = text;
  // 1. file:// URLs (encoded spaces, no literal whitespace).
  out = out.replace(/file:\/\/[^\s'"<>|]+/gi, PATH_PLACEHOLDER);
  // 2. Quoted spans whose content is an absolute path: mask the whole segment.
  out = out.replace(/(['"])((?:(?!\1)[\s\S])*)\1/g, (match, _quote, content: string) =>
    ABS_START.test(content) ? PATH_PLACEHOLDER : match,
  );
  // 3. UNC / extended-length prefixes (before the drive rule so `\\?\C:` is whole).
  out = out.replace(new RegExp("\\\\\\\\(?:\\?\\\\)?" + PATH_TAIL, "g"), PATH_PLACEHOLDER);
  // 4. Windows drive paths; the drive letter must not be part of a larger word
  //    (so `https:` is never read as a drive).
  out = out.replace(new RegExp("(?<![A-Za-z0-9_])[A-Za-z]:[\\\\/]" + PATH_TAIL, "g"), PATH_PLACEHOLDER);
  // 5. POSIX absolute paths; the leading `/` must sit at a path-start position
  //    (not after a word char / colon / slash, so URLs and `audio/mpeg` survive).
  out = out.replace(new RegExp("(?<![A-Za-z0-9_:/])/" + PATH_TAIL, "g"), PATH_PLACEHOLDER);
  return out;
}

/** Composed diagnostic redaction: absolute paths first, then credential material. */
export function redactPathsAndSecrets(text: string): string {
  return redactSecretText(redactAbsolutePaths(text));
}

/**
 * Sanitized, length-capped error text for a LOG call: message only (never a raw object/stack),
 * redacted before capping. Pass the RESULT to console/log — never the raw error itself.
 */
export function sanitizeErrorForLog(error: unknown, maxLen = 500): string {
  return capText(redactPathsAndSecrets(errorToMessage(error)), maxLen);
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
  return capText(redactPathsAndSecrets(message), 500);
}

/**
 * Dispatch 89-A R3-G1-03: redact + cap an already-built display string (e.g. an adapter scan
 * warning or a batch item error) before it reaches a user-visible warning/result surface.
 */
export function sanitizeDisplayText(text: string): string {
  return capText(redactPathsAndSecrets(text), 500);
}
