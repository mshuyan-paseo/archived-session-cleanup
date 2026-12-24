// Shared helpers for the 229-5 lifecycle surface (`inspect` / `purge`).
//
// Dispatch 232-A: every path-building adapter validates the session id FIRST.
// Transient resource contention (SQLite busy/locked, EBUSY/EAGAIN, lock-like
// messages) is a retryable unknown (`terminal: false`); missing directories,
// unrecognised structures and other unreadable states are terminal unknown
// (`terminal: true`) — never `clean`.

import { redactAbsolutePaths } from "../../shared/sanitize";
import type { NativeInspection, ResidueView } from "../cleanup/types";

/** The unknown branch of the frozen inspection result. */
export type UnknownInspection = Extract<NativeInspection, { verdict: "unknown" }>;

/**
 * Plain provider session identifiers (Claude `session-…`/UUIDs, OpenCode
 * `ses_…`). Mirrors `assertSafeId` and additionally refuses any id containing
 * a `..` substring.
 */
const PLAIN_SESSION_ID = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

/** Plain UUID text used by Antigravity conversation ids and Codex threads. */
export const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `value` is a legal plain provider session id (no `..`). */
export function isPlainSessionId(value: unknown): value is string {
  return typeof value === "string" && PLAIN_SESSION_ID.test(value);
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_ONLY.test(value);
}

export function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** ENOENT/ENOTDIR: the probed entry itself is absent. */
export function isAbsentError(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * SQLITE_BUSY / SQLITE_LOCKED (primary result codes 5 / 6, including extended
 * codes such as SQLITE_BUSY_SNAPSHOT) and the equivalent engine messages.
 */
export function isBusySqliteError(error: unknown): boolean {
  const value = error as { message?: unknown; errcode?: unknown; code?: unknown } | null;
  const text = value && typeof value.message === "string" ? value.message : String(error);
  if (
    /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|database is busy|database schema is locked/i.test(
      text,
    )
  ) {
    return true;
  }
  const code = value?.errcode;
  if (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  if (typeof value?.code === "string" && /^SQLITE_(BUSY|LOCKED)/i.test(value.code)) return true;
  return false;
}

const TRANSIENT_IO_CODES = new Set(["EBUSY", "EAGAIN", "EWOULDBLOCK", "ETXTBSY", "EDEADLK"]);
const TRANSIENT_TEXT = /busy|locked|lock file|in use|being used|another process|temporarily unavailable|resource temporarily/i;

/**
 * Transient contention while probing/removing filesystem entries. Pure
 * permission/IO failures stay terminal (not silently retried forever), except
 * Windows EPERM which is how a held file handle is commonly reported.
 */
export function isTransientIoError(error: unknown): boolean {
  if (isBusySqliteError(error)) return true;
  const code = errnoCode(error);
  if (code && TRANSIENT_IO_CODES.has(code)) return true;
  if (process.platform === "win32" && code === "EPERM") return true;
  return TRANSIENT_TEXT.test(textOf(error));
}

export function cleanUnknown(reason: string, locations?: ResidueView[]): UnknownInspection {
  return {
    verdict: "unknown",
    terminal: true,
    reason: redactAbsolutePaths(reason),
    ...(locations ? { locations } : {}),
  };
}

export function retryableUnknown(reason: string, locations?: ResidueView[]): UnknownInspection {
  return {
    verdict: "unknown",
    terminal: false,
    reason: redactAbsolutePaths(reason),
    ...(locations ? { locations } : {}),
  };
}

/** Classify an unexpected probe error as terminal vs retryable unknown. */
export function unknownFromError(
  context: string,
  error: unknown,
  locations?: ResidueView[],
): UnknownInspection {
  const message = `${context}: ${textOf(error)}`;
  return isTransientIoError(error)
    ? retryableUnknown(`${message}（临时占用，可重试）`, locations)
    : cleanUnknown(message, locations);
}

export function invalidIdInspection(
  providerLabel: string,
  category: string,
  location: string,
): UnknownInspection {
  return cleanUnknown(`${providerLabel} 会话 ID 为空、含路径分隔符/..或不是合法格式，拒绝拼路径/清理`, [
    { category, location },
  ]);
}

export function invalidIdRefusal(providerLabel: string): { refused: { reason: string } } {
  return { refused: { reason: `${providerLabel} 会话 ID 非法，拒绝执行任何清理` } };
}
