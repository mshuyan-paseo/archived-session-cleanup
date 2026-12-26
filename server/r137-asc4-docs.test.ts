/**
 * R137 / ASC-4 (red-first docs regression):
 * README.md must describe the Git-managed installation and the architecture
 * that actually exists in this repository, with retired components clearly
 * isolated as history instead of presented as current behaviour.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

async function readRepoFile(name: string): Promise<string> {
  return readFile(new URL(`../${name}`, import.meta.url), "utf8");
}

function splitHistory(readme: string): { current: string; history: string } {
  const match = /\n## (?:Retired|Historical|历史)[^\n]*\n/.exec(readme);
  if (!match || match.index === undefined) return { current: readme, history: "" };
  return {
    current: readme.slice(0, match.index),
    history: readme.slice(match.index),
  };
}

describe("R137 ASC-4 README current architecture and Git-managed installation", () => {
  it("documents paseo plugin install from the Git repository instead of manual copy into the plugin directory", async () => {
    const readme = await readRepoFile("README.md");
    const { current } = splitHistory(readme);
    expect(current).toContain("paseo plugin install git@github.com:mshuyan-paseo/archived-session-cleanup.git");
    expect(current).toContain("paseo plugin update archived-session-cleanup");
    expect(current).not.toMatch(/USERPROFILE\\\.paseo\\plugins\\archived-session-cleanup/i);
    expect(current).not.toMatch(/copy the changed files into/i);
    expect(current).not.toMatch(/installed copy lives in the user plugin directory/i);
    // Managed plugins are updated through Paseo, never by editing the managed folder.
    expect(current).toMatch(/do not (?:edit|modify)[^\n]*managed/i);
  });

  it("describes only the current runtime architecture in present-tense sections", async () => {
    const readme = await readRepoFile("README.md");
    const { current, history } = splitHistory(readme);
    for (const required of [
      "server/cleanup/record-engine.ts",
      "server/cleanup/commit-gate.ts",
      "server/cleanup/ledger.ts",
      "server/cleanup/archived-intent.ts",
      "server/audit/audit-log.ts",
      "server/paseo/gateway.ts",
      "server/state/session-observer.ts",
      "residual-ledger.v2.json",
      "archived-cleanup-intent.json",
      "audit-log.jsonl",
      "createLeanHostClient",
      "shared/private-text-redaction.ts",
    ]) {
      expect(current, required).toContain(required);
    }
    // Retired modules/components may only appear in the clearly marked history section.
    for (const retired of [
      "server/ledger/",
      "server/guard/",
      "pending-native-cleanup-store.ts",
      "server/workspace-restore.ts",
      "server/provider-delete.ts",
      "six provider",
      "Devin adapter",
    ]) {
      expect(current, retired).not.toMatch(new RegExp(retired.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
    }
    expect(history.length).toBeGreaterThan(0);
    expect(history).toMatch(/retired|historical|历史/i);
  });

  it("keeps README aligned with OVERVIEW's present-tense R137 architecture", async () => {
    const overview = await readRepoFile("OVERVIEW.md");
    expect(overview).toContain("archived-cleanup-intent.json");
    expect(overview).toContain("partialDeletion");
    expect(overview).toContain("flushResurrectionDequeues");
    expect(overview).not.toMatch(/does not yet persist.*archived cleanup/i);
  });
});
