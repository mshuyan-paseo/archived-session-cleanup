/**
 * ASC-A2 (dispatch 140-B, audit-138-z1): private home-directory paths must not
 * reach the UI (adapter scan warnings) or the daemon log (pending-native-cleanup
 * queue path embeddings). These leak tests inject a marker home containing a
 * fake username and assert the username never survives in the diagnostic text.
 *
 * Red on the pre-fix code (the marker username is present verbatim); green once
 * the construction points / log embeddings redact the home prefix. The marker
 * home is a tmpdir sandbox, so no real user data is touched.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { dshAdapter } from "./adapters/dsh";
import { createResidualLedger } from "./cleanup/ledger";
import { sanitizeErrorForLog } from "../shared/sanitize";

const MARKER = "privuser-a2-marker";

describe("ASC-A2: residual ledger logs and errors redact the private home path", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), `paseo-${MARKER}-`));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("a corrupt queue isolation log never carries the home username", async () => {
    const filePath = path.join(home, "plugin-data", "archived-session-cleanup", "residual-ledger.v2.json");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "{this is not json", "utf8");
    const warn = vi.fn();
    const isolated = createResidualLedger({ filePath, logger: { warn } });
    await isolated.load();
    expect(warn).toHaveBeenCalled();
    const flat = warn.mock.calls.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
    expect(flat).not.toContain(MARKER);
    expect(flat).not.toContain(home);
  });

  test("an unreadable queue log never carries the home username", async () => {
    // A directory in place of the file makes readFile fail with a non-ENOENT error.
    const filePath = path.join(home, "plugin-data", "archived-session-cleanup", "residual-ledger.v2.json");
    await mkdir(filePath, { recursive: true });
    const blocked = createResidualLedger({ filePath, logger: { warn: () => {} } });
    let error: unknown;
    try {
      await blocked.load();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeTruthy();
    // The index.server startup catch logs through the shared sanitizer.
    const flat = sanitizeErrorForLog(error, 500);
    expect(flat).not.toContain(MARKER);
    expect(flat).not.toContain(home);
  });
});

describe("ASC-A2: dsh scan warning redacts the private home path", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), `paseo-${MARKER}-`));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("the SQLite-backend scan warning never carries the home username", async () => {
    // rc.3 SQLite backend present → the scan is withheld with a warning that
    // embeds the backend path (deterministic trigger, audit-138-z1 ASC-A2).
    const sessionsRoot = path.join(home, ".dsh", "sessions");
    const backendDir = path.join(sessionsRoot, ".segments");
    await mkdir(backendDir, { recursive: true });
    await writeFile(path.join(backendDir, "sessions.sqlite"), "", "utf8");
    const result = await dshAdapter.scanEphemeralOrphans!({
      home,
      activeNativeSessionIds: { has: () => false, forFamily: () => new Set() } as never,
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("SQLite session backend");
    expect(result.warnings[0]).not.toContain(MARKER);
    expect(result.warnings[0]).not.toContain(home);
  });
});
