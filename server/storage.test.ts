import { describe, expect, test } from "vitest";

import { resolvePaseoHome } from "./storage";

/**
 * Task G module 1 + W3: ALL Paseo private-storage reads were removed from this
 * module (agent records first, then the `projects/workspaces.json` projection
 * once Paseo 0.21.3 exposed official archived-workspace queries). Only the
 * Paseo home resolution helper remains, so only it is tested here. Workspace
 * membership behavior is covered by the gateway and reconciler suites.
 */

describe("resolvePaseoHome", () => {
  test("honors PASEO_HOME and falls back to ~/.paseo", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "C:\\custom-paseo" })).toBe("C:\\custom-paseo");
    expect(resolvePaseoHome({ PASEO_HOME: "   " })).toMatch(/\.paseo$/);
    expect(resolvePaseoHome({})).toMatch(/\.paseo$/);
  });
});