import { describe, expect, test } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import { extractNativeSessionId, unwrapNativeSessionId } from "./extract";

function record(persistence: ArchivedAgentRecord["persistence"], runtimeInfoSessionId?: string | null): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider: "dsh-managed",
    cwd: "C:\\project",
    archivedAt: null,
    persistence,
    runtimeInfo: runtimeInfoSessionId !== undefined ? { sessionId: runtimeInfoSessionId } : null,
  };
}

describe("unwrapNativeSessionId", () => {
  test("passes plain ids through unchanged", () => {
    expect(unwrapNativeSessionId("private-parsnip")).toBe("private-parsnip");
    expect(unwrapNativeSessionId("015fc830-bdd2-417d-b72e-8a018397e1f2")).toBe(
      "015fc830-bdd2-417d-b72e-8a018397e1f2",
    );
  });

  test("unwraps the plugin envelope used by DSH-managed and Antigravity", () => {
    const wrapped = 'plugin:{"version":1,"data":{"sessionId":"b76a3f0e-712a-4f3e-a6a2-e28f0674c532"}}';
    expect(unwrapNativeSessionId(wrapped)).toBe("b76a3f0e-712a-4f3e-a6a2-e28f0674c532");
    const legacyWrapped = 'plugin:{"version":1,"data":{"conversationId":"16a87fb0-6816-4c68-816e-7e6de597055f"}}';
    expect(unwrapNativeSessionId(legacyWrapped)).toBe("16a87fb0-6816-4c68-816e-7e6de597055f");
  });

  test("unwraps nested plugin envelopes recursively", () => {
    const inner = 'plugin:{"version":1,"data":{"sessionId":"nested-id"}}';
    const outer = `plugin:${JSON.stringify({ version: 1, data: { sessionId: inner } })}`;
    expect(unwrapNativeSessionId(outer)).toBe("nested-id");
  });

  test("accepts the object form (metadata.pluginProviderPersistence)", () => {
    expect(
      unwrapNativeSessionId({ version: 1, data: { sessionId: "object-form-id" } }),
    ).toBe("object-form-id");
  });

  test("rejects malformed envelopes and empty values", () => {
    expect(unwrapNativeSessionId("plugin:{broken")).toBeNull();
    expect(unwrapNativeSessionId("plugin:{}")).toBeNull();
    expect(unwrapNativeSessionId("")).toBeNull();
    expect(unwrapNativeSessionId("   ")).toBeNull();
    expect(unwrapNativeSessionId(null)).toBeNull();
    expect(unwrapNativeSessionId(undefined)).toBeNull();
    expect(unwrapNativeSessionId(42)).toBeNull();
  });

  test("stops runaway recursion", () => {
    let value = "deep-id";
    for (let i = 0; i < 12; i++) {
      value = `plugin:${JSON.stringify({ version: 1, data: { sessionId: value } })}`;
    }
    expect(unwrapNativeSessionId(value)).toBeNull();
  });
});

describe("extractNativeSessionId", () => {
  test("prefers nativeHandle, then sessionId, then runtimeInfo.sessionId", () => {
    expect(
      extractNativeSessionId(
        record({ provider: "codex", sessionId: "session-id", nativeHandle: "native-id" }),
      ),
    ).toBe("native-id");
    expect(extractNativeSessionId(record({ provider: "dsh", sessionId: "session-id" }))).toBe(
      "session-id",
    );
    expect(extractNativeSessionId(record(null, "runtime-id"))).toBe("runtime-id");
  });

  test("unwraps plugin-wrapped persistence from dsh-managed records", () => {
    expect(
      extractNativeSessionId(
        record({
          provider: "dsh-managed",
          sessionId: 'plugin:{"version":1,"data":{"sessionId":"61f80fd0-3764-4f7e-8106-7111bd147a96"}}',
        }),
      ),
    ).toBe("61f80fd0-3764-4f7e-8106-7111bd147a96");
  });

  test("falls through unusable candidates to runtimeInfo", () => {
    expect(
      extractNativeSessionId(record({ provider: "antigravity", sessionId: "plugin:{bad" }, "runtime-fallback")),
    ).toBe("runtime-fallback");
  });

  test("returns null when nothing usable exists", () => {
    expect(extractNativeSessionId(record(null))).toBeNull();
  });
});