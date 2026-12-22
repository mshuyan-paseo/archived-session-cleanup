/**
 * Dispatch 137-A S1 (audit-136-z1 SW-01 cross-repo sweep gap): bounded,
 * fault-isolated browser/server teardown for the verify:ui gate.
 *
 * Red baseline: the old verify-ui.mjs after() was unbounded
 * (`await browser.close()` + bare `server.close`), and a top-level setup
 * failure before the after() registration leaked the server handle. The
 * teardown helper did not exist (import red); the unbounded hang is proven
 * by the evidence-dir s1-unbounded-demo.mjs watchdog. Fix ports the
 * session-workbench SW-01 pattern: 5s cap + SIGKILL fallback +
 * closeAllConnections + try/catch isolation, never swallowing the main
 * failure nor flipping the exit code.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, test } from "vitest";

import { createBoundedTeardown } from "./ui-browser/teardown";

const neverSettle = (): Promise<void> => new Promise<void>(() => {});

describe("Dispatch 137-A S1: bounded teardown helper (SW-01 port)", () => {
  test("S1-U1: a never-settling close is rejected by the timeout cap and triggers the SIGKILL fallback exactly once", async () => {
    const t = createBoundedTeardown();
    let kills = 0;
    const startedAt = Date.now();
    await t.closeWithTimeout("browser.close", neverSettle, { ms: 120, onTimeout: () => { kills += 1; } });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(1500);
    expect(kills).toBe(1);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toContain("timed out");
  });

  test("S1-U1b: the default timeout cap is 5s (SW-01 contract)", async () => {
    const t = createBoundedTeardown();
    const startedAt = Date.now();
    await t.closeWithTimeout("browser.close", neverSettle);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(elapsed).toBeLessThan(9000);
    expect(t.notes).toHaveLength(1);
  }, 15000);

  test("S1-U2: a rejecting close is isolated (no throw, diagnostic recorded); a normal close adds none", async () => {
    const t = createBoundedTeardown();
    await t.closeWithTimeout("browser.close", async () => { throw new Error("close race rejected"); });
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toContain("close race rejected");
    await t.closeWithTimeout("server.close", async () => {});
    expect(t.notes).toHaveLength(1);
  });

  test("S1-U3: a throwing onTimeout is best-effort isolated", async () => {
    const t = createBoundedTeardown();
    await t.closeWithTimeout("browser.close", neverSettle, {
      ms: 100,
      onTimeout: () => { throw new Error("process already gone"); },
    });
    expect(t.notes).toHaveLength(1);
  });

  test("S1-U4: teardown diagnostics are home-redacted and capped", async () => {
    const t = createBoundedTeardown();
    const homePath = join(homedir(), "asc-teardown-fixture");
    await t.closeWithTimeout("rm tempDir", async () => { throw new Error(`ENOTEMPTY: directory not empty, rm '${homePath}'`); });
    expect(t.notes).toHaveLength(1);
    // Dispatch 144-M: the shared whole-path contract replaces the entire home
    // path with the repo placeholder (no `~` + suffix fragment survives).
    expect(t.notes[0]).toContain("〔路径已脱敏〕");
    expect(t.notes[0]).toContain("ENOTEMPTY: directory not empty");
    expect(t.notes[0]).not.toContain(homedir());
    expect(t.notes[0]).not.toContain("asc-teardown-fixture");
  });

  test("S1-W1 wiring: verify-ui.mjs uses the bounded SW-01 teardown and guards setup failures", () => {
    const src = readFileSync(fileURLToPath(new URL("./ui-browser/verify-ui.mjs", import.meta.url)), "utf8");
    expect(src).toContain("createBoundedTeardown");
    expect(src).toContain("closeAllConnections");
    expect(src).toContain("SIGKILL");
    expect(src).not.toMatch(/after\(async \(\) => \{\s*await browser\.close\(\);\s*await new Promise\(\(resolvePromise\) => server\.close\(resolvePromise\)\);\s*\}\);/);
    // Top-level setup (browser launch) must be guarded so a setup failure still
    // cleans the server handle instead of leaking it (after() never registered).
    expect(src).toMatch(/catch \(setupError\)/);
  });
});
