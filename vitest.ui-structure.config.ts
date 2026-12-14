import { defineConfig } from "vitest/config";

import { uiStructureAliases } from "./scripts/ui-structure/vitest-adapter";

/**
 * canonical-v3 G2 wiring (ADOPTION §4, vitest branch), scoped to the
 * ui-structure scenarios ONLY: the aliases redirect @getpaseo/plugin* /
 * react-native to the faithful host doubles and pin a single React instance
 * for `tests/ui-structure/**`. These scenarios use the doubles directly and
 * must NOT vi.mock these modules. Regular unit tests run under the main
 * `vitest.config.ts` WITHOUT the aliases, so server code can reuse the real
 * public SDK entries. `redirects.mjs` / the alignment guard are unchanged.
 */
export default defineConfig({
  resolve: { alias: [...uiStructureAliases()] },
  test: {
    environment: "node",
    include: ["tests/ui-structure/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
  },
});