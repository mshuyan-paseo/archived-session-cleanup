import { rmSync } from "node:fs";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { claudeAdapter } from "./claude";

/**
 * 232 final: the legacy tri-state Claude delete suite was retired together
 * with that interface; the frozen 229-5 lifecycle suite (asc232-claude) owns
 * the general inspect/purge regressions. This file preserves the one unique
 * failure-ordering regression previously bound as ASC-Z2-04: a failed sibling
 * rm must keep the unique transcript anchor on disk so the retry can locate
 * the residue and remove sibling + byproducts + transcript.
 *
 * Only `rm` is mocked (delegating to the real implementation unless a test
 * injects a one-shot failure); every fixture operation is real filesystem I/O.
 */
const rmMock = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: rmMock };
});

let configDir: string;

async function makeTranscript(projectDir: string, sessionId: string): Promise<{ transcript: string; sibling: string }> {
  const dir = path.join(configDir, "projects", projectDir);
  await mkdir(path.join(dir, sessionId, "subagents"), { recursive: true });
  const transcript = path.join(dir, `${sessionId}.jsonl`);
  await writeFile(transcript, '{"type":"summary"}\n', "utf8");
  const sibling = path.join(dir, sessionId);
  await writeFile(path.join(sibling, "subagents", "agent-1.jsonl"), "{}\n", "utf8");
  return { transcript, sibling };
}

function purge(sessionId: string, cwd: string) {
  return claudeAdapter.purge(
    { provider: "claude", nativeSessionId: sessionId, cwd },
    { env: { CLAUDE_CONFIG_DIR: configDir } },
  );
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

describe("claude lifecycle purge failure ordering (migrated 232 final)", () => {
  test("ASC-Z2-04 (218-A): sibling rm failure keeps the unique transcript anchor so the retry finds it and cleans sibling + byproducts + transcript", async () => {
    const cwd = "/tmp/paseo-plugin-project";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const sessionId = "session-retry-order";
    const { transcript, sibling } = await makeTranscript(encoded, sessionId);
    const byproductDirs: string[] = [];
    for (const rootName of ["file-history", "tasks"]) {
      const victim = path.join(configDir, rootName, sessionId);
      await mkdir(victim, { recursive: true });
      await writeFile(path.join(victim, "payload.bin"), "synthetic\n", "utf8");
      byproductDirs.push(victim);
    }
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let siblingFailedOnce = false;
    rmMock.mockImplementation(async (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (!siblingFailedOnce && path.resolve(String(target)) === path.resolve(sibling)) {
        siblingFailedOnce = true;
        throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir sibling"), { code: "EBUSY" });
      }
      return actual.rm(target, options);
    });

    // First purge fails on the sibling step: the unique transcript MUST still be present.
    await expect(purge(sessionId, cwd)).rejects.toThrow(/EBUSY/);
    expect(siblingFailedOnce).toBe(true);
    await expect(access(transcript)).resolves.toBeUndefined();
    await expect(access(path.join(sibling, "subagents", "agent-1.jsonl"))).resolves.toBeUndefined();

    // Retry (rm healthy again) still locates the transcript anchor and removes EVERYTHING.
    rmMock.mockImplementation(actual.rm);
    await expect(purge(sessionId, cwd)).resolves.toEqual({});
    await expect(access(transcript)).rejects.toThrow();
    await expect(access(sibling)).rejects.toThrow();
    for (const victim of byproductDirs) {
      await expect(access(victim)).rejects.toThrow();
    }
  });
});
