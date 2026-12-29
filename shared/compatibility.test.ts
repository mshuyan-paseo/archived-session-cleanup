import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { expect, test } from "vitest";

const manifest = JSON.parse(
  readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
);

test.each(["0.23.0", "0.23.1", "0.24.0", "1.0.0"])(
  "keeps the archive entry available to supported clients on Paseo %s",
  (version) => {
    expect(() =>
      assertPluginCompatibility({ ...manifest, version, runtime: "app" }),
    ).not.toThrow();
  },
);

test.each(["0.22.4", "0.22.3", "0.22.2", "0.22.1", "0.22.0", "0.21.6", "0.21.5", "0.21.4", "0.21.3", "0.21.2", "0.21.1", "0.20.3", "0.15.0"])(
  "rejects clients below the >=0.23.0 requirement (Paseo %s)",
  (version) => {
    expect(() =>
      assertPluginCompatibility({ ...manifest, version, runtime: "app" }),
    ).toThrow(/requires Paseo/);
  },
);
