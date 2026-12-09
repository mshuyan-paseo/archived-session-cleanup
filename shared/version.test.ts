import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, test } from "vitest";

import { PLUGIN_VERSION } from "./version";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };
const manifest = JSON.parse(
  readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
) as { description: string };

test("PLUGIN_VERSION is the single authoritative copy of package.json's version", () => {
  expect(PLUGIN_VERSION).toBe(packageJson.version);
});

test("the manifest description keeps the same version prefix", () => {
  expect(manifest.description.startsWith(`v${PLUGIN_VERSION} · `)).toBe(true);
});

test("PLUGIN_VERSION is a stable semver string usable in client bundles", () => {
  expect(PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});