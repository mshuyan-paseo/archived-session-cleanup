import { describe, expect, test } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import {
  allAdapters,
  deleteProviderSession,
  extractNativeSessionId,
  getAdapter,
  normalizeNativeSessionId,
  sameNativeSessionId,
} from "./registry";

describe("adapter registry", () => {
  test("registers every provider adapter exactly once", () => {
    expect(allAdapters.map((adapter) => adapter.id).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "devin",
      "dsh",
      "opencode",
    ]);
  });

  test.each([
    ["codex", "codex"],
    ["opencode", "opencode"],
    ["claude", "claude"],
    ["dsh", "dsh"],
    ["dsh-managed", "dsh"],
    ["antigravity", "antigravity"],
    ["devin", "devin"],
  ])("matches provider %s to adapter %s", (provider, adapterId) => {
    expect(getAdapter(provider)?.id).toBe(adapterId);
  });

  test("unknown and retired providers have no adapter", () => {
    expect(getAdapter("vscode-codex")).toBeNull();
    expect(getAdapter("")).toBeNull();
    // v0.6.0: the legacy alias was retired after every host confirmed zero sessions.
    expect(getAdapter("antigravity-forms")).toBeNull();
  });

  test("capabilities converge to hardDelete + detectEphemeral (no soft-archive sync)", () => {
    expect(getAdapter("antigravity")?.capabilities).toEqual({
      hardDelete: true,
      detectEphemeral: true,
    });
    expect(getAdapter("devin")?.capabilities).toEqual({
      hardDelete: true,
      detectEphemeral: true,
    });
    expect(getAdapter("dsh")?.capabilities).toEqual({
      hardDelete: true,
      detectEphemeral: true,
    });
    expect(getAdapter("codex")?.capabilities).toEqual({
      hardDelete: true,
      detectEphemeral: false,
    });
  });

  test("extractNativeSessionId unwraps plugin envelopes for any provider", () => {
    const record: ArchivedAgentRecord = {
      id: "agent-1",
      provider: "antigravity",
      cwd: "C:\\project",
      archivedAt: null,
      persistence: {
        provider: "antigravity",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"05f43260-986e-46bc-b8dd-7ca9ca9d073b"}}',
      },
    };
    expect(extractNativeSessionId(record)).toBe("05f43260-986e-46bc-b8dd-7ca9ca9d073b");
  });

  test("deleteProviderSession keeps the legacy unsupported semantics", async () => {
    const base = { id: "agent-1", cwd: "C:\\project", archivedAt: null };
    expect(
      await deleteProviderSession({ ...base, provider: "codex", persistence: null }),
    ).toBe("unsupported");
    expect(
      await deleteProviderSession({
        ...base,
        provider: "unknown-provider",
        persistence: { provider: "unknown-provider", sessionId: "x" },
      }),
    ).toBe("unsupported");
  });
});

describe("native session id normalization (F2: one authoritative sharing comparison)", () => {
  const uuid = "05f43260-986e-46bc-b8dd-7ca9ca9d073b";

  test("dsh and dsh-managed strip the optional session- prefix", () => {
    expect(normalizeNativeSessionId("dsh", `session-${uuid}`)).toBe(uuid);
    expect(normalizeNativeSessionId("dsh-managed", `session-${uuid}`)).toBe(uuid);
    expect(normalizeNativeSessionId("dsh", uuid)).toBe(uuid);
    const orchestrator = "orchestrator-0123456789abcdef0123456789abcdef";
    expect(normalizeNativeSessionId("dsh", orchestrator)).toBe(orchestrator);
  });

  test("providers without id duality keep the id verbatim", () => {
    expect(normalizeNativeSessionId("codex", "session-x")).toBe("session-x");
    expect(normalizeNativeSessionId("opencode", "session-x")).toBe("session-x");
    expect(normalizeNativeSessionId("unknown-provider", "session-x")).toBe("session-x");
  });

  test("sameNativeSessionId equates both cross-form spellings in both directions", () => {
    expect(sameNativeSessionId("dsh", uuid, `session-${uuid}`)).toBe(true);
    expect(sameNativeSessionId("dsh", `session-${uuid}`, uuid)).toBe(true);
    expect(sameNativeSessionId("dsh-managed", `session-${uuid}`, uuid)).toBe(true);
    expect(sameNativeSessionId("dsh", `session-${uuid}`, `session-${uuid}`)).toBe(true);
    expect(sameNativeSessionId("dsh", uuid, uuid)).toBe(true);
  });

  test("different sessions are never equated, with or without the prefix", () => {
    const other = "11111111-2222-3333-4444-555555555555";
    expect(sameNativeSessionId("dsh", uuid, `session-${other}`)).toBe(false);
    expect(sameNativeSessionId("dsh", `session-${uuid}`, other)).toBe(false);
    expect(sameNativeSessionId("dsh", `session-${uuid}`, `session-${other}`)).toBe(false);
  });

  test("normalization is dsh-specific: codex ids compare verbatim", () => {
    expect(sameNativeSessionId("codex", "session-x", "x")).toBe(false);
    expect(sameNativeSessionId("codex", "x", "x")).toBe(true);
    expect(sameNativeSessionId("unknown-provider", "session-x", "x")).toBe(false);
  });

  test("the dsh adapter exposes the normalizer through the registry contract", () => {
    const adapter = getAdapter("dsh");
    expect(typeof adapter?.normalizeNativeSessionId).toBe("function");
    expect(adapter?.normalizeNativeSessionId?.(`session-${uuid}`)).toBe(uuid);
  });
});