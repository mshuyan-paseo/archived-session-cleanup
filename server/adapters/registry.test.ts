import { describe, expect, test } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import { allAdapters, deleteProviderSession, extractNativeSessionId, getAdapter } from "./registry";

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
    ["antigravity-forms", "antigravity"],
    ["devin", "devin"],
  ])("matches provider %s to adapter %s", (provider, adapterId) => {
    expect(getAdapter(provider)?.id).toBe(adapterId);
  });

  test("unknown providers have no adapter", () => {
    expect(getAdapter("vscode-codex")).toBeNull();
    expect(getAdapter("")).toBeNull();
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
      provider: "antigravity-forms",
      cwd: "C:\\project",
      archivedAt: null,
      persistence: {
        provider: "antigravity-forms",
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