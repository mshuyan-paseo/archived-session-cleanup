import type { ArchivedAgentRecord } from "../cleanup";

const PLUGIN_ENVELOPE_PREFIX = "plugin:";
const MAX_UNWRAP_DEPTH = 5;

/**
 * Recursively unwrap plugin persistence envelopes.
 *
 * DSH-managed and Antigravity providers store their native session id as
 * `plugin:{"version":1,"data":{"sessionId":"..."}}` (sometimes nested). Plain
 * ids pass through unchanged. Objects of the same shape are accepted too, so
 * `persistence.metadata.pluginProviderPersistence` works as a fallback.
 */
export function unwrapNativeSessionId(value: unknown, depth = 0): string | null {
  if (depth > MAX_UNWRAP_DEPTH) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith(PLUGIN_ENVELOPE_PREFIX)) {
      try {
        return unwrapNativeSessionId(
          JSON.parse(trimmed.slice(PLUGIN_ENVELOPE_PREFIX.length)),
          depth + 1,
        );
      } catch {
        return null;
      }
    }
    return trimmed;
  }
  if (value && typeof value === "object") {
    const data = (value as { data?: unknown }).data;
    if (data && typeof data === "object") {
      const dataObj = data as { sessionId?: unknown; conversationId?: unknown };
      const unwrapped = unwrapNativeSessionId(dataObj.sessionId ?? dataObj.conversationId, depth + 1);
      if (unwrapped) return unwrapped;
    }
    const obj = value as { sessionId?: unknown; conversationId?: unknown };
    return unwrapNativeSessionId(obj.sessionId ?? obj.conversationId, depth + 1);
  }
  return null;
}

/**
 * Pick the native session id from a Paseo record: `persistence.nativeHandle`,
 * then `persistence.sessionId`, then `runtimeInfo.sessionId`, unwrapping any
 * plugin envelope. Returns null when nothing usable exists.
 */
export function extractNativeSessionId(record: ArchivedAgentRecord): string | null {
  const candidates: unknown[] = [
    record.persistence?.nativeHandle,
    record.persistence?.sessionId,
    record.runtimeInfo?.sessionId,
  ];
  for (const candidate of candidates) {
    const unwrapped = unwrapNativeSessionId(candidate);
    if (unwrapped) return unwrapped;
  }
  return null;
}