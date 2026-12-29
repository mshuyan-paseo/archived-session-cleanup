/**
 * ASC-A2 (dispatch 140-B, rules unified by 144-M): the ONE RPC registration
 * boundary that sanitizes diagnostic text before anything leaves the plugin
 * server for the host / client.
 *
 * Unified approach (dispatch 140-B 脱敏类立项统一做法):
 *  - throws are wrapped HERE at the registration boundary, not per handler;
 *    the error instance / name / code and any fixed wording (e.g. the Chinese
 *    single-flight conflict message) are preserved, and a cancellation-type
 *    error keeps its class (never downgraded to a generic failure);
 *  - success returns have their DIAGNOSTIC string fields redacted (error /
 *    detail / lastError / message / reason / warnings — including `reason`
 *    nested inside RecordReceipt, RepairResult or residual audit rows) while
 *    FUNCTIONAL fields (ids, cwd, title, paths used for operations) are passed
 *    through verbatim;
 *  - redaction runs BEFORE the length cap (secret straddling the boundary can
 *    never leak a fragment).
 *
 * Redaction rules live in the fleet shared module `shared/private-text-redaction.ts`
 * (via the repo facade `shared/sanitize.ts`): every absolute path (apostrophe /
 * space / colon forms included), credentials and e-mail addresses are masked with
 * the repo placeholders; no repo-local path/credential regex remains.
 *
 * Every RPC in index.server.ts MUST be registered through `handleSanitized`.
 * The wrapped handler carries the `SANITIZED_RPC` symbol so the contract test
 * can prove every registration is wrapped — a future bare `server.handle`
 * registration turns that test red automatically.
 */
import type {
  PluginRpcContract,
  PluginSubscriptionContract,
  RpcInput,
  RpcOutput,
  SubscriptionEvent,
  SubscriptionInput,
} from "@getpaseo/plugin";
import type {
  PluginHandlerContext,
  PluginServerContext,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";

import { sanitizeDisplayText } from "../shared/sanitize";

/** Marks a handler registered through the sanitizing boundary. */
export const SANITIZED_RPC = Symbol("archived-session-cleanup.sanitized-rpc");
/** Marks a subscription handler registered through the sanitizing boundary. */
export const SANITIZED_SUBSCRIPTION = Symbol("archived-session-cleanup.sanitized-subscription");

/**
 * Diagnostic free-text fields that may carry upstream failure text / paths.
 * 229-5 added `reason` to RecordReceipt / RepairResult / residual audit rows:
 * machine tokens such as "provider_shared" pass through unchanged, while
 * adapter refusal / unknown-schema text containing absolute paths or
 * credentials is redacted and capped at the same boundary as the other keys.
 */
const DIAGNOSTIC_STRING_KEYS = new Set(["error", "detail", "lastError", "message", "reason"]);
/** Diagnostic string-array fields (e.g. audit/scan warnings rendered verbatim). */
const DIAGNOSTIC_ARRAY_KEYS = new Set(["warnings"]);

function sanitizeDiagnosticText(text: string): string {
  return sanitizeDisplayText(text);
}

/**
 * Redact a thrown error's message in place, preserving the instance, name,
 * code and stack (so host/client error-type checks and fixed wording survive).
 * Non-Error throws become a sanitized Error.
 */
export function sanitizeThrownError(err: unknown): unknown {
  if (err instanceof Error) {
    err.message = sanitizeDiagnosticText(err.message);
    return err;
  }
  return new Error(sanitizeDiagnosticText(String(err)));
}

/**
 * Recursively redact the diagnostic string fields of an RPC success value.
 * Functional fields (any key not in the diagnostic sets) are preserved exactly,
 * including ids / cwd / title / operation paths the caller uses for operations.
 */
export function redactDiagnosticFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnosticFields(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DIAGNOSTIC_STRING_KEYS.has(key) && typeof item === "string") {
        out[key] = sanitizeDiagnosticText(item);
      } else if (DIAGNOSTIC_ARRAY_KEYS.has(key) && Array.isArray(item)) {
        out[key] = item.map((entry) =>
          typeof entry === "string" ? sanitizeDiagnosticText(entry) : redactDiagnosticFields(entry),
        );
      } else {
        out[key] = redactDiagnosticFields(item);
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
  const wrapped = async (input: unknown, context: PluginHandlerContext): Promise<unknown> => {
    let result: unknown;
    try {
      result = await handler(input as RpcInput<C>, context);
    } catch (err) {
      throw sanitizeThrownError(err);
    }
    return redactDiagnosticFields(result);
  };
  Object.defineProperty(wrapped, SANITIZED_RPC, { value: true, enumerable: false });
  // The loose registration signature accepts the unknown-typed wrapper; the
  // handler above keeps the precise contract input/output types.
  (server.handle as (c: PluginRpcContract, h: (i: unknown, ctx: PluginHandlerContext) => unknown) => void)(
    contract,
    wrapped,
  );
}

/**
 * Register a read-only plugin subscription through the same diagnostic
 * redaction funnel. Pushed events have diagnostic fields redacted/capped before
 * leaving the plugin; thrown/rejected handler errors are sanitized while
 * preserving the cleanup function contract. Subscriptions never authorize
 * mutations; the recovery signal only asks the client to refresh op.status.
 */
export function handleSanitizedSubscription<C extends PluginSubscriptionContract>(
  server: PluginServerContext,
  contract: C,
  handler: (
    input: SubscriptionInput<C>,
    context: PluginSubscriptionContext<SubscriptionEvent<C>>,
  ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>,
): void {
  const wrapped = (
    input: unknown,
    context: PluginSubscriptionContext<unknown>,
  ): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)> => {
    // R218 / D-A6: forward the host context LOSSLESSLY (spread), overriding
    // only the sanitizing `push` wrapper. Hand-writing `{ paseo, signal, push }`
    // dropped 0.23.0's required `account` and `origin` (and any future host
    // fields). The spread is valid under the 0.22.4 typings too because all
    // known members are carried over; extra runtime fields survive untouched.
    const safeContext: PluginSubscriptionContext<SubscriptionEvent<C>> = {
      ...context,
      push: async (event: SubscriptionEvent<C>) => {
        await context.push(redactDiagnosticFields(event));
      },
    };
    try {
      const result = handler(input as SubscriptionInput<C>, safeContext);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(result).catch((err) => {
          throw sanitizeThrownError(err);
        });
      }
      return result;
    } catch (err) {
      throw sanitizeThrownError(err);
    }
  };
  Object.defineProperty(wrapped, SANITIZED_SUBSCRIPTION, { value: true, enumerable: false });
  (server.handle as (
    c: PluginSubscriptionContract,
    h: (i: unknown, ctx: PluginSubscriptionContext<unknown>) => unknown,
  ) => void)(contract, wrapped);
}
