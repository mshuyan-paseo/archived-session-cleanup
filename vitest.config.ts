import { configDefaults, defineConfig } from "vitest/config";

/**
 * Regular unit/integration tests run against the REAL installed SDK: server
 * code may import the public `@getpaseo/plugin/server` process primitives
 * (`spawnProcess` / `terminateProcess`), and `shared/contracts.ts` uses the
 * real `defineRpc`. The canonical-v3 G2 ui-structure doubles are therefore
 * scoped to `tests/ui-structure/**` only, via `vitest.ui-structure.config.ts`
 * (`npm run test:ui-structure`); mounting their aliases here would intercept
 * `@getpaseo/plugin/server` and reject it as "uncovered" (CANON-V3-R2 §2.4).
 * Existing suites keep their own vi.mock factories. `npm test` chains both
 * configs so the full gate covers unit AND ui-structure suites.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    exclude: [...configDefaults.exclude, "tests/ui-structure/**"],
  },
});
