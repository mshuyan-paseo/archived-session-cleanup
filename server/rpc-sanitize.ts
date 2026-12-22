/**
 * ASC-A2 (dispatch 140-B): the ONE RPC registration boundary that sanitizes
 * private home-directory paths and credential material before anything leaves
 * the plugin server for the host / client.
 *
 * Unified approach (dispatch 140-B 脱敏类立项统一做法):
 *  - throws are wrapped HERE at the registration boundary, not per handler;
 *    the error instance / name / code and any fixed wording (e.g. the Chinese
 *    single-flight conflict message) are preserved, and a cancellation-type
 *    error keeps its class (never downgraded to a generic failure);
 *  - success returns have their DIAGNOSTIC string fields redacted (error /
 *    detail / lastError / message / warnings) while FUNCTIONAL fields (ids,
 *    cwd, title, paths used for operations) are passed through verbatim;
 *  - redaction runs BEFORE the length cap (secret straddling the boundary can
 *    never leak a fragment).
 *
 * Server-only: os.homedir() is available here. The shared client-safe sanitize
 * core stays node-import-free; this module is the server-side home authority.
 *
 * Every RPC in index.server.ts MUST be registered through `handleSanitized`.
 * The wrapped handler carries the `SANITIZED_RPC` symbol so the contract test
 * can prove every registration is wrapped — a future bare `server.handle`
 * registration turns that test red automatically.
 */
import { homedir } from "node:os";

import type { PluginRpcContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

import { capText, redactHomePath, redactSecretText } from "../shared/sanitize";

/** Marks a handler registered through the sanitizing boundary. */
export const SANITIZED_RPC = Symbol("archived-session-cleanup.sanitized-rpc");

/** Diagnostic free-text fields that may carry upstream failure text / paths. */
const DIAGNOSTIC_STRING_KEYS = new Set(["error", "detail", "lastError", "message"]);
/** Diagnostic string-array fields (e.g. audit/scan warnings rendered verbatim). */
const DIAGNOSTIC_ARRAY_KEYS = new Set(["warnings"]);

const DISPLAY_CAP = 500;

function sanitizeDiagnosticText(text: string, home: string): string {
  return capText(redactHomePath(redactSecretText(text), home), DISPLAY_CAP);
}

/**
 * Redact a thrown error's message in place, preserving the instance, name,
 * code and stack (so host/client error-type checks and fixed wording survive).
 * Non-Error throws become a sanitized Error.
 */
export function sanitizeThrownError(err: unknown): unknown {
  const home = homedir();
  if (err instanceof Error) {
    err.message = sanitizeDiagnosticText(err.message, home);
    return err;
  }
  return new Error(sanitizeDiagnosticText(String(err), home));
}

/**
 * Recursively redact the diagnostic string fields of an RPC success value.
 * Functional fields (any key not in the diagnostic sets) are preserved exactly,
 * including ids / cwd / title / operation paths the caller uses for operations.
 */
export function redactDiagnosticFields(value: unknown, home: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnosticFields(item, home));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DIAGNOSTIC_STRING_KEYS.has(key) && typeof item === "string") {
        out[key] = sanitizeDiagnosticText(item, home);
      } else if (DIAGNOSTIC_ARRAY_KEYS.has(key) && Array.isArray(item)) {
        out[key] = item.map((entry) =>
          typeof entry === "string" ? sanitizeDiagnosticText(entry, home) : redactDiagnosticFields(entry, home),
        );
      } else {
        out[key] = redactDiagnosticFields(item, home);
      }
    }
    return out;
  }
  return value;
}

/**
 * Register an RPC handler through the sanitizing boundary. The handler keeps
 * its full contract typing; the wrapper redacts thrown errors and returned
 * diagnostic fields and is marked with SANITIZED_RPC.
 */
export function handleSanitized<C extends PluginRpcContract>(
  server: PluginServerContext,
  contract: C,
  handler: (input: RpcInput<C>, context: PluginHandlerContext) => RpcOutput<C> | Promise<RpcOutput<C>>,
): void {
  const home = homedir();
  const wrapped = async (input: unknown, context: PluginHandlerContext): Promise<unknown> => {
    let result: unknown;
    try {
      result = await handler(input as RpcInput<C>, context);
    } catch (err) {
      throw sanitizeThrownError(err);
    }
    return redactDiagnosticFields(result, home);
  };
  Object.defineProperty(wrapped, SANITIZED_RPC, { value: true, enumerable: false });
  // The loose registration signature accepts the unknown-typed wrapper; the
  // handler above keeps the precise contract input/output types.
  (server.handle as (c: PluginRpcContract, h: (i: unknown, ctx: PluginHandlerContext) => unknown) => void)(
    contract,
    wrapped,
  );
}
