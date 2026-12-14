import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { expect, test } from "vitest";

const manifest = JSON.parse(
  readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
);

test.each(["0.21.3", "0.21.4", "1.0.0"])(
  "keeps the archive entry available to supported clients on Paseo %s",
  (version) => {
    expect(() =>
      assertPluginCompatibility({ ...manifest, version, runtime: "app" }),
    ).not.toThrow();
  },
);

test.each(["0.21.2", "0.20.3", "0.20.0", "0.19.9", "0.15.0"])(
  "rejects clients below the tightened >=0.21.3 requirement (Paseo %s)",
  (version) => {
    expect(() =>
      assertPluginCompatibility({ ...manifest, version, runtime: "app" }),
    ).toThrow(/requires Paseo/);
  },
);
