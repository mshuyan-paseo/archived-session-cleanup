import { defineConfig } from "vitest/config";

import { uiStructureAliases } from "./scripts/ui-structure/vitest-adapter";

/**
 * canonical-v3 G2 wiring (ADOPTION §4, vitest branch): the ui-structure
 * aliases redirect @getpaseo/plugin* / react-native to the faithful host
 * doubles and pin a single React instance for ALL tests. Existing suites keep
 * their own vi.mock factories (they override the aliased modules); the new
 * tests/ui-structure scenarios use the doubles directly and must NOT vi.mock
 * these modules. Existing include coverage is preserved.
 */
export default defineConfig({
  resolve: { alias: [...uiStructureAliases()] },
  test: {
    environment: "node",
    include: ["**/*.{test,spec}.?(c|m)[jt]s?(x)", "tests/ui-structure/**/*.test.tsx"],
  },
});
