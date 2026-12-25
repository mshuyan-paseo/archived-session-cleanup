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

test("240-J-r3: the manifest description reflects background-only limits and retires obsolete sync caps", () => {
  const description = manifest.description;
  // Obsolete synchronous-era claims must be gone.
  expect(description).not.toContain("归档修复单批上限 50");
  expect(description).not.toContain("同步 RPC 单批上限 200");
  expect(description).not.toContain("20 秒预算");
  // Current semantics: background-only whole-selection submission, 2000 caps,
  // no synchronous write RPC, no wall-clock or batch-count truncation.
  expect(description).toContain("清理/修复仅经服务端单飞后台任务整选提交");
  expect(description).toContain("单任务各目标数组上限 2000");
  expect(description).toContain("无同步写 RPC");
  expect(description).toContain("无墙钟或批次数截断");
});

test("PLUGIN_VERSION is a stable semver string usable in client bundles", () => {
  expect(PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
