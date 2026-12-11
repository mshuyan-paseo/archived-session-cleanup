/**
 * COMMON-R6 §1.3: unit tests for the AST import-boundary gate.
 * Scenarios ①–④ are mandatory; the extra cases pin the exemption rules.
 * Fixtures are temporary directories OUTSIDE the repository worktree.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { checkImportBoundary } from "./check-import-boundary.mjs";

const temps = [];

function fixture(files, pkg) {
  const dir = mkdtempSync(join(tmpdir(), "import-boundary-test-"));
  temps.push(dir);
  const manifest = pkg ?? { name: "fixture-plugin", version: "0.0.0", dependencies: {} };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLIENT_ENTRY = `import { Text, View } from "react-native";
export default function contribute(client) {
  return () => {};
}
`;

const SERVER_ENTRY = `export default function contribute(server) {
  return () => {};
}
`;

describe("① the real plugin source passes the boundary gate", () => {
  test("checkImportBoundary() on the repository root reports zero violations", () => {
    const report = checkImportBoundary();
    expect(report.violations).toEqual([]);
    expect(report.scannedServer.length).toBeGreaterThan(0);
    expect(report.scannedClient.length).toBeGreaterThan(0);
    expect(report.entries.server).toBeTruthy();
    expect(report.entries.client).toBeTruthy();
    // @getpaseo/client is declared in this plugin's package.json.
    expect([...report.declared]).toContain("@getpaseo/client");
  });
});

describe("② TSX text apostrophes and comment/string pseudo-imports never misfire", () => {
  test("a TSX fixture with it's / don't text and fake imports in comments passes", () => {
    const dir = fixture({
      "index.client.tsx": `import { Text, View } from "react-native";
// import fs from "node:fs";
/* require("evil-package") */
const message = "import x from 'node:fs'";
export function Screen() {
  return (
    <View>
      <Text>it's fine, don't panic</Text>
      <Text>{message}</Text>
    </View>
  );
}
export default function contribute(client) {
  return () => {};
}
`,
      "index.server.ts": SERVER_ENTRY,
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toEqual([]);
    expect(report.scannedClient.some((file) => file.endsWith("index.client.tsx"))).toBe(true);
  });
});

describe("③ an undeclared @getpaseo/client import type is intercepted", () => {
  const files = {
    "index.server.ts": `import type { PaseoApi } from "@getpaseo/client";
export default function contribute(server) {
  return () => {};
}
`,
    "index.client.tsx": CLIENT_ENTRY,
  };

  test("without a package.json declaration the type-only import is a violation", () => {
    const dir = fixture(files);
    const report = checkImportBoundary(dir);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({
      specifier: "@getpaseo/client",
      packageName: "@getpaseo/client",
    });
    expect(report.violations[0].file.endsWith("index.server.ts")).toBe(true);
    expect(report.violations[0].reason).toMatch(/declar/i);
  });

  test("with the package declared in dependencies the same import passes", () => {
    const dir = fixture(files, {
      name: "fixture-plugin",
      version: "0.0.0",
      dependencies: { "@getpaseo/client": "0.20.3" },
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toEqual([]);
  });
});

describe("④ a runtime node:fs import reachable from the client entry is intercepted", () => {
  test("client entry → helper with runtime node:fs is a violation", () => {
    const dir = fixture({
      "index.client.tsx": `import { helper } from "./client/helper";
export default function contribute(client) {
  return () => {};
}
`,
      "client/helper.ts": `import fs from "node:fs";
export const helper = () => fs.readFileSync("x", "utf8");
`,
      "index.server.ts": SERVER_ENTRY,
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({ specifier: "node:fs" });
    expect(report.violations[0].file.endsWith("helper.ts")).toBe(true);
    expect(report.violations[0].reason).toMatch(/client/i);
  });

  test("the same helper reachable ONLY from the server entry is allowed", () => {
    const dir = fixture({
      "index.server.ts": `import { helper } from "./server/helper";
export default function contribute(server) {
  return () => {};
}
`,
      "server/helper.ts": `import fs from "node:fs";
export const helper = () => fs.readFileSync("x", "utf8");
`,
      "index.client.tsx": CLIENT_ENTRY,
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toEqual([]);
  });
});

describe("exemption and declaration rules (extra coverage)", () => {
  test("an undeclared external package is a violation on either side", () => {
    const dir = fixture({
      "index.server.ts": `import { pad } from "left-pad";
export default function contribute(server) {
  return () => {};
}
`,
      "index.client.tsx": CLIENT_ENTRY,
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({ packageName: "left-pad" });
  });

  test("host-exempt packages pass without a declaration", () => {
    const dir = fixture({
      "index.client.tsx": `import { useRpc } from "@getpaseo/plugin/client";
import { z } from "zod";
import { useState } from "react";
import { Text } from "react-native";
import { useQuery } from "@tanstack/react-query";
export default function contribute(client) {
  return () => {};
}
`,
      "index.server.ts": SERVER_ENTRY,
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toEqual([]);
  });

  test("a type-only node: import in client code is allowed; a dynamic import() is not", () => {
    const typeOnly = fixture({
      "index.client.tsx": `import type { Stats } from "node:fs";
export default function contribute(client) {
  return () => {};
}
`,
      "index.server.ts": SERVER_ENTRY,
    });
    expect(checkImportBoundary(typeOnly).violations).toEqual([]);

    const dynamic = fixture({
      "index.client.tsx": `export default function contribute(client) {
  void (async () => {
    const fs = await import("node:fs");
    return fs;
  })();
  return () => {};
}
`,
      "index.server.ts": SERVER_ENTRY,
    });
    const report = checkImportBoundary(dynamic);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({ specifier: "node:fs" });
  });

  test("@getpaseo/protocol is exempt only for type-only imports", () => {
    const typeOnly = fixture({
      "index.server.ts": `import type { HostDirectory } from "@getpaseo/protocol/hosts";
export default function contribute(server) {
  return () => {};
}
`,
      "index.client.tsx": CLIENT_ENTRY,
    });
    expect(checkImportBoundary(typeOnly).violations).toEqual([]);

    const runtime = fixture({
      "index.server.ts": `import { something } from "@getpaseo/protocol/hosts";
export default function contribute(server) {
  return () => {};
}
`,
      "index.client.tsx": CLIENT_ENTRY,
    });
    const report = checkImportBoundary(runtime);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({ packageName: "@getpaseo/protocol" });
  });

  test("re-exports are checked: undeclared runtime export-from fails, type-only protocol passes", () => {
    const dir = fixture({
      "index.server.ts": `export { pad } from "left-pad";
export type { HostDirectory } from "@getpaseo/protocol/hosts";
export default function contribute(server) {
  return () => {};
}
`,
      "index.client.tsx": CLIENT_ENTRY,
    });
    const report = checkImportBoundary(dir);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({ packageName: "left-pad" });
  });

  test("subpath package names normalize to the package root", () => {
    const dir = fixture(
      {
        "index.server.ts": `import { createHostClient } from "@getpaseo/client/node";
export default function contribute(server) {
  return () => {};
}
`,
        "index.client.tsx": CLIENT_ENTRY,
      },
      {
        name: "fixture-plugin",
        version: "0.0.0",
        dependencies: { "@getpaseo/client": "0.20.3" },
      },
    );
    const report = checkImportBoundary(dir);
    expect(report.violations).toEqual([]);
  });
});
