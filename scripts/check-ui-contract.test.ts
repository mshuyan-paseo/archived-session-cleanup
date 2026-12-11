/**
 * COMMON-R6 §3.2.4 + §5.4 unit coverage for the canonical host-settings UI
 * layout contract gate (revision 2 with U5, reused byte-exact from
 * fix-r6-20261211/canonical-v2). Adapted to this repository's vitest runner:
 * ① real plugin client source is U1-U5 clean; ② one violating fixture per
 * rule U1-U4 plus the four §5.4 U5 cases is caught with the exact line;
 * ③ compliant compositions per §5.4 (single-element Fragment, per-row
 * conditionals, keyed arrays, .map directly in SettingsCard, component
 * root-returning one SettingsAction or a whole SettingsCard, SidebarRow
 * trailing) produce no false positives. The revoked "component returning
 * <>{items.map(...)}</>" example is now a U5 violation fixture instead.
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

test("ui-contract: ① real archived-session-cleanup client source is U1-U5 clean", () => {
  const result = checkUiContract();
  expect(result.violations).toEqual([]);
  expect(result.scanned.length).toBeGreaterThanOrEqual(3);
  expect(result.scanned.some((file) => file.endsWith("index.client.tsx"))).toBe(true);
  expect(result.scanned.some((file) => file.endsWith("cleanup-screen.tsx"))).toBe(true);
  expect(result.scanned.some((file) => file.endsWith("sidebar-entry.tsx"))).toBe(true);
});

test("ui-contract: ② U1 — SettingsSection.trailing is caught with its exact line", () => {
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
  expect(result.violations).toHaveLength(1);
  const violation = result.violations[0]!;
  expect(violation.rule).toBe("U1");
  expect(violation.line).toBe(lineOf(source, "trailing="));
  expect(violation.file.endsWith("index.client.tsx")).toBe(true);
});

test("ui-contract: ② U2 — row components embedded in View/Pressable are caught with exact lines", () => {
  const source = [
    'import { Pressable, View } from "react-native";',
    'import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    '        <SettingsSwitch label="inline" value={true} onValueChange={() => {}} />',
    "      </View>",
    "      <Pressable onPress={() => {}}>",
    '        <SettingsSwitch label="pressable" value={false} onValueChange={() => {}} />',
    "      </Pressable>",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = makeFixture({ "index.client.tsx": source });
  const result = checkUiContract(dir);
  expect(result.violations).toHaveLength(2);
  expect(result.violations.every((v) => v.rule === "U2")).toBe(true);
  expect(result.violations.map((v) => v.line)).toEqual([
    lineOf(source, 'label="inline"'),
    lineOf(source, 'label="pressable"'),
  ]);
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
  // The inner card nests (U4). The inner SettingsRow sits in a SettingsCard, so U2 stays quiet;
  // the outer card's direct View child is not a row component, so only one violation is expected.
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

test("ui-contract: ② U5b — a component root-returning a Fragment with two settings rows is caught with its exact line", () => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "function MultiRows() {",
    "  return (",
    "    <>",
    '      <SettingsRow label="root-a" />',
    '      <SettingsRow label="root-b" />',
    "    </>",
    "  );",
    "}",
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <MultiRows />",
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
  expect(result.violations[0]!.message).toMatch(/MultiRows returns several elements/);
});

test("ui-contract: ② U5b — a concise-arrow component returning <>{items.map(...)}</> is caught with its exact line", () => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "const ConditionalRows = ({ items }: { items: string[] }) => (",
    "  <>",
    '    {items.map((item) => <SettingsRow key={item} label={item} />)}',
    "  </>",
    ");",
    "export default function Fixture({ items }: { items: string[] }) {",
    "  return (",
    "    <SettingsCard>",
    "      <ConditionalRows items={items} />",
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
  expect(result.violations[0]!.message).toMatch(/ConditionalRows returns several elements/);
});

test("ui-contract: ③ compliant compositions produce no false positives (U1-U5)", () => {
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

test("ui-contract: rows reachable through local modules are scanned; server-only files are not", () => {
  const screen = [
    'import { View } from "react-native";',
    'import { SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export function Screen() {",
    "  return (",
    "    <View>",
    '      <SettingsRow label="nested" />',
    "    </View>",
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
  expect(result.violations[0]!.rule).toBe("U2");
  expect(result.violations[0]!.file.endsWith("screen.tsx")).toBe(true);
  expect(result.violations[0]!.line).toBe(lineOf(screen, 'label="nested"'));
  expect(result.scanned.some((file) => file.endsWith("index.server.ts"))).toBe(false);
});
