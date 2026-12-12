/**
 * Single authoritative plugin version for client surfaces.
 *
 * Pure constant module: safe for both the client and server bundles (no `node:`
 * imports). The value must stay equal to `package.json`'s `version`; a unit
 * test (`shared/version.test.ts`) enforces that, and `scripts/release.mjs`
 * keeps `package.json` and the manifest description prefix in sync.
 */
export const PLUGIN_VERSION = "0.3.10";
