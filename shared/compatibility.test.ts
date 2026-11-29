import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { expect, test } from "vitest";

const manifest = JSON.parse(
  readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
);

test.each(["0.15.0", "0.15.1", "0.16.0", "1.0.0"])(
  "keeps the archive entry available to supported clients on Paseo %s",
  (version) => {
    expect(() =>
      assertPluginCompatibility({ ...manifest, version, runtime: "app" }),
    ).not.toThrow();
  },
);

test("retains the minimum API version for older clients", () => {
  expect(() =>
    assertPluginCompatibility({ ...manifest, version: "0.14.9", runtime: "app" }),
  ).toThrow(/requires Paseo/);
});
