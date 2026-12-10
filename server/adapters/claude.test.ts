import { rmSync } from "node:fs";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ArchivedAgentRecord } from "../cleanup";
import { claudeAdapter } from "./claude";

/**
 * P1-B regression: Claude deletion must locate the transcript by its globally
 * unique session id (enumerating opaque project directories, never computing the
 * encoded-cwd name), distinguish missing/deleted/ambiguous, and verify the real
 * on-disk effect before reporting success.
 *
 * Only `rm` is mocked so the "deletion did not take effect" path can be exercised
 * deterministically; readdir/stat and all fixture writes use the real filesystem.
 */
const rmMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: rmMock };
});

let configDir: string;

function record(sessionId: string, cwd = "/tmp/paseo-plugin-project"): ArchivedAgentRecord {
  return {
    id: "agent-1",
    provider: "claude",
    cwd,
    archivedAt: "2026-10-22T00:00:00.000Z",
    persistence: { provider: "claude", sessionId },
  };
}

async function deleteNative(sessionId: string, cwd?: string) {
  return claudeAdapter.deleteNative(
    { record: record(sessionId, cwd), nativeSessionId: sessionId },
    { env: { CLAUDE_CONFIG_DIR: configDir } },
  );
}

/** Create projects/<projectDir>/<sessionId>.jsonl (+ optional sibling dir). */
async function makeTranscript(
  projectDir: string,
  sessionId: string,
  withSibling = false,
): Promise<{ transcript: string; sibling: string }> {
  const dir = path.join(configDir, "projects", projectDir);
  await mkdir(dir, { recursive: true });
  const transcript = path.join(dir, `${sessionId}.jsonl`);
  await writeFile(transcript, '{"type":"summary"}\n', "utf8");
  const sibling = path.join(dir, sessionId);
  if (withSibling) {
    await mkdir(path.join(sibling, "subagents"), { recursive: true });
    await writeFile(path.join(sibling, "subagents", "agent-1.jsonl"), "{}\n", "utf8");
  }
  return { transcript, sibling };
}

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), "paseo-claude-adapter-"));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  rmMock.mockImplementation(actual.rm);
  rmMock.mockClear();
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe("claude deleteNative (P1-B)", () => {
  test("deletes a short-cwd transcript and its sibling directory, verifying both are gone", async () => {
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const { transcript, sibling } = await makeTranscript(encoded, "session-1", true);

    expect(await deleteNative("session-1", cwd)).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
  });

  test("finds the transcript by session id even when the cwd is >200 chars and the project dir name is opaque", async () => {
    // A long cwd whose Claude-encoded directory name this plugin cannot reproduce.
    const longCwd = `C:\\${"a".repeat(260)}`;
    // On-disk project dir is an opaque truncated+hashed name, NOT the simple encoding.
    const opaqueDir = `${"b".repeat(200)}-deadbeef`;
    const { transcript, sibling } = await makeTranscript(opaqueDir, "session-long", true);

    expect(await deleteNative("session-long", longCwd)).toBe("deleted");
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
  });

  test("returns missing when no transcript exists for the session id", async () => {
    await mkdir(path.join(configDir, "projects", "some-project"), { recursive: true });
    expect(await deleteNative("session-absent")).toBe("missing");
  });

  test("returns missing when the projects root does not exist at all", async () => {
    expect(await deleteNative("session-absent")).toBe("missing");
  });

  test("returns missing when only the sibling directory exists (no transcript)", async () => {
    const dir = path.join(configDir, "projects", "some-project");
    await mkdir(path.join(dir, "session-only-dir", "subagents"), { recursive: true });
    expect(await deleteNative("session-only-dir")).toBe("missing");
    // The orphan sibling directory is left untouched (no transcript to anchor a delete).
    await expect(access(path.join(dir, "session-only-dir"))).resolves.toBeUndefined();
  });

  test("refuses to delete and throws when the session id matches multiple transcripts", async () => {
    const first = await makeTranscript("project-one", "session-dup");
    const second = await makeTranscript("project-two", "session-dup");

    await expect(deleteNative("session-dup")).rejects.toThrow(
      /Refusing to delete Claude session session-dup: 2 transcripts found/,
    );
    // Neither copy may be removed when the target is ambiguous.
    await expect(access(first.transcript)).resolves.toBeUndefined();
    await expect(access(second.transcript)).resolves.toBeUndefined();
  });

  test("throws (never reports deleted) when the transcript still exists after rm", async () => {
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const { transcript } = await makeTranscript(encoded, "session-stuck");
    // Simulate an rm that silently fails to remove the file.
    rmMock.mockImplementation(async () => {});

    await expect(deleteNative("session-stuck", cwd)).rejects.toThrow(
      /deletion did not take effect on disk/,
    );
    await expect(access(transcript)).resolves.toBeUndefined();
  });

  test("refuses an unsafe session id before touching the filesystem", async () => {
    const encoded = "/tmp/paseo-plugin-project".replace(/[^a-zA-Z0-9]/g, "-");
    const { transcript } = await makeTranscript(encoded, "keep");
    await expect(deleteNative("../keep")).rejects.toThrow(/Refusing unsafe Claude session ID/);
    await expect(access(transcript)).resolves.toBeUndefined();
    expect(rmMock).not.toHaveBeenCalled();
  });

  test("never deletes a same-named transcript outside the projects root", async () => {
    // A stray file directly under configDir (not under projects/) must be ignored.
    await writeFile(path.join(configDir, "session-stray.jsonl"), "{}\n", "utf8");
    expect(await deleteNative("session-stray")).toBe("missing");
    await expect(access(path.join(configDir, "session-stray.jsonl"))).resolves.toBeUndefined();
  });
});