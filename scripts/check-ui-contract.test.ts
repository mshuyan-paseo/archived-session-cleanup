/**
 * canonical-v3 static UI-contract gate tests (COMMON-R6 §6/§6.x, ADOPTION).
 * v3 keeps ONLY U1/U3/U4/U5a as a static fast hint; U2/U5b/U6/U7 are enforced
 * by the runtime structure checks (scripts/ui-structure, exercised by
 * tests/ui-structure scenarios). v3-r3: U1 also recognizes SettingsGroup and
 * flags literal SettingsCard/Settings* rows inside info/trailing (each slot
 * attribute plus its literal content is one hint); expectations below match.
 * Scenarios: ① real plugin client source is clean; ② violating fixtures per
 * rule with exact lines; ③ compliant compositions produce no false positives;
 * local-module reachability / server-only exclusion.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { checkUiContract } from "./check-ui-contract.mjs";

const temps: string[] = [];

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "asc-ui-contract-"));
  temps.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return dir;
}

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source: string, marker: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(marker));
  expect(index, `marker not found in fixture: ${marker}`).toBeGreaterThanOrEqual(0);
  return index + 1;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("ui-contract: ① real archived-session-cleanup client source is U1/U3/U4/U5a clean", () => {
  const result = checkUiContract();
  expect(result.violations).toEqual([]);
  expect(result.scanned.length).toBeGreaterThanOrEqual(3);
  expect(result.scanned.some((file) => file.endsWith("index.client.tsx"))).toBe(true);
  expect(result.scanned.some((file) => file.endsWith("cleanup-screen.tsx"))).toBe(true);
  // Transitive local-module reachability (the deleted sidebar entry used to
  // prove this): cleanup-screen imports shared/version.ts.
  expect(result.scanned.some((file) => file.endsWith(join("shared", "version.ts")))).toBe(true);
});

test("ui-contract: ② U1 — SettingsSection.trailing is caught with its exact line (v3-r3: slot attribute + literal row hint)", () => {
  const source = [
    'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    '    <SettingsSection title="t" trailing={<SettingsRow label="action" />}>',
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  // v3-r3 (R4-v3 B1): the trailing attribute itself AND the literal Settings*
  // row inside it are each flagged as U1 (heading slots are text/inline-only).
  expect(result.violations).toHaveLength(2);
  expect(result.violations.every((v) => v.rule === "U1")).toBe(true);
  expect(result.violations.every((v) => v.line === lineOf(source, "trailing="))).toBe(true);
  expect(result.violations[0]!.message).toMatch(/heading-only slot/);
  expect(result.violations[1]!.message).toMatch(/must not contain SettingsCard\/Settings\* rows/);
  expect(result.violations.every((v) => v.file.endsWith("index.client.tsx"))).toBe(true);
});

test("ui-contract: ② U1 — v3-r3 recognizes SettingsGroup and literal cards/rows in the info slot", () => {
  const source = [
    'import { SettingsCard, SettingsGroup, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    '    <SettingsGroup title="t" info={<SettingsCard><SettingsRow label="x" /></SettingsCard>} trailing={<SettingsRow label="y" />}>',
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    "    </SettingsGroup>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  // 3 U1 hints: trailing attribute, literal row in trailing, literal card+row in info.
  expect(result.violations).toHaveLength(3);
  expect(result.violations.every((v) => v.rule === "U1")).toBe(true);
  expect(result.violations.some((v) => /info must not contain/.test(v.message))).toBe(true);
  expect(result.violations.every((v) => v.line === lineOf(source, "<SettingsGroup"))).toBe(true);
});

test("ui-contract: ② U3 — empty and whitespace-only labels are caught with exact lines", () => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="" />',
    '      <SettingsRow label="   " />',
    '      <SettingsRow label={" "} />',
    '      <SettingsRow label="ok" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  expect(result.violations).toHaveLength(3);
  expect(result.violations.every((v) => v.rule === "U3")).toBe(true);
  expect(result.violations.map((v) => v.line)).toEqual([
    lineOf(source, 'label=""'),
    lineOf(source, 'label="   "'),
    lineOf(source, 'label={" "}'),
  ]);
});

test("ui-contract: ② U4 — nested SettingsCard is caught at any JSX depth", () => {
  const source = [
    'import { View } from "react-native";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    "        <SettingsCard>",
    '          <SettingsRow label="inner" />',
    "        </SettingsCard>",
    "      </View>",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  // The inner card nests (U4). v3 static no longer reports U2 (runtime-only).
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]!.rule).toBe("U4");
  const innerCardLine = source
    .split("\n")
    .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
    .filter((line) => line > 0)
    .at(-1)!;
  expect(result.violations[0]!.line).toBe(innerCardLine);
});

test("ui-contract: ② U5a — a conditional Fragment carrying two rows inside SettingsCard is caught with its exact line", () => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ cond }: { cond: boolean }) {",
    "  return (",
    "    <SettingsCard>",
    "      {cond && (",
    "        <>",
    '          <SettingsRow label="frag-a" />',
    '          <SettingsRow label="frag-b" />',
    "        </>",
    "      )}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]!.rule).toBe("U5");
  expect(result.violations[0]!.line).toBe(lineOf(source, "<>"));
  expect(result.violations[0]!.message).toMatch(/Fragment in a SettingsCard child slot/);
});

test("ui-contract: ② U5a — a .map callback returning a Fragment with two rows is caught with its exact line", () => {
  const source = [
    'import { Fragment } from "react";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ items }: { items: string[] }) {",
    "  return (",
    "    <SettingsCard>",
    "      {items.map((item) => (",
    "        <Fragment key={item}>",
    '          <SettingsRow label={`${item}-a`} />',
    '          <SettingsRow label={`${item}-b`} />',
    "        </Fragment>",
    "      ))}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]!.rule).toBe("U5");
  expect(result.violations[0]!.line).toBe(lineOf(source, "<Fragment key={item}>"));
  expect(result.violations[0]!.message).toMatch(/Fragment in a SettingsCard child slot/);
});

test("ui-contract: ③ compliant compositions produce no false positives (U1/U3/U4/U5a)", () => {
  const source = [
    'import { Fragment } from "react";',
    'import { Icon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";',
    "function CustomAction() {",
    '  return <SettingsAction label="root action" actionLabel="go" onPress={() => {}} />;',
    "}",
    "function WholeCard() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="card-row-1" />',
    '      <SettingsRow label="card-row-2" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "export default function Fixture({ cond, items }: { cond: boolean; items: string[] }) {",
    "  return (",
    '    <SettingsSection title="t">',
    "      <SettingsCard>",
    "        <Fragment>",
    '          {cond && <SettingsSwitch label="x" value={cond} onValueChange={() => {}} />}',
    "        </Fragment>",
    '        {cond ? <SettingsRow label="yes" /> : <SettingsRow label="no" />}',
    '        {cond && <SettingsRow label="per-row-a" />}',
    '        {cond && <SettingsRow label="per-row-b" />}',
    '        {cond && [<SettingsRow key="a" label="keyed-a" />, <SettingsRow key="b" label="keyed-b" />]}',
    '        {items.map((item) => <SettingsRow key={item} label={item} />)}',
    "        <CustomAction />",
    "      </SettingsCard>",
    "      <WholeCard />",
    '      <SidebarRow icon="Plus" trailing={<Icon name="ChevronRight" />} onPress={() => {}} />',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  expect(checkUiContract(dir).violations).toEqual([]);
});

test("ui-contract: violations reachable through local modules are scanned; server-only files are not", () => {
  const screen = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export function Screen({ cond }: { cond: boolean }) {",
    "  return (",
    "    <SettingsCard>",
    "      {cond && (",
    "        <>",
    '          <SettingsRow label="frag-a" />',
    '          <SettingsRow label="frag-b" />',
    "        </>",
    "      )}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({
    "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
    "screen.tsx": screen,
    // A server-only file with the same violation must NOT be scanned by the UI gate.
    "index.server.ts": 'import { View } from "react-native";\nexport const x = View;\n',
  });
  const result = checkUiContract(dir);
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]!.rule).toBe("U5");
  expect(result.violations[0]!.file.endsWith("screen.tsx")).toBe(true);
  expect(result.violations[0]!.line).toBe(lineOf(screen, "<>"));
  expect(result.scanned.some((file) => file.endsWith("index.server.ts"))).toBe(false);
});
