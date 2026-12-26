/**
 * R137 r2 / R137-6 (red-first docs/contract-comment lock):
 * README / OVERVIEW / contract comments must distinguish archived-cleanup
 * receipts (explicit partialDeletion) from residual/ephemeral receipts and
 * archive-only cross_host_reclaim audit rows, whose deletion booleans are
 * optional and omitted. Optional absence must never be read as retention or
 * partial deletion.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { parseDeletionAuditEntry, isPartialDeletionAuditEntry } from "./audit/audit-log";

async function read(name: string): Promise<string> {
  return readFile(new URL(`../${name}`, import.meta.url), "utf8");
}

describe("R137 r2 / R137-6 optional deletion booleans: cross_host_reclaim vs residual/ephemeral vs archived", () => {
  it("README distinguishes explicit archived-cleanup receipts from optional residual/ephemeral and archive-only cross_host_reclaim rows", async () => {
    const readme = await read("README.md");
    expect(readme).toContain("`RecordReceipt.partialDeletion` is emitted explicitly by archived cleanup");
    expect(readme).toContain("Residual and ephemeral cleanup receipts keep the historical deletion booleans and may omit `partialDeletion`");
    expect(readme).toContain("`cross_host_reclaim` rows are archive-only host/child events and omit these optional deletion booleans");
  });

  it("OVERVIEW present-tense R137 narrative carries the same three-way distinction", async () => {
    const overview = await read("OVERVIEW.md");
    expect(overview).toContain("Residual/ephemeral cleanup receipts and older servers may omit `partialDeletion`");
    expect(overview).toContain("`cross_host_reclaim` rows are archive-only and omit these optional deletion booleans");
  });

  it("contract comments in types.ts / audit-log.ts / contracts.ts state optionality accurately", async () => {
    const types = await read("server/cleanup/types.ts");
    expect(types).toContain("Archived-cleanup receipts set `partialDeletion` explicitly");
    expect(types).toContain("residual/ephemeral receipts and older servers may omit it");
    const auditLog = await read("server/audit/audit-log.ts");
    expect(auditLog).toContain("`cross_host_reclaim` rows are archive-only host/child events and omit these optional fields");
    const contracts = await read("shared/contracts.ts");
    expect(contracts).toContain("Residual/ephemeral cleanup receipts and older servers may omit it");
    expect(contracts).toContain("Archived-cleanup service results always emit this boolean");
  });

  it("historical and cross_host_reclaim lines without the optional booleans parse cleanly and are never inferred partial", () => {
    const reclaimLine = JSON.stringify({
      timestamp: "2026-12-27T00:00:00.000Z",
      source: "cross_host_reclaim",
      category: "crossHostReclaimHost",
      targetId: "host-offline-1",
      provider: null,
      nativeSessionId: null,
      status: "skipped",
      error: "host offline",
    });
    const parsed = parseDeletionAuditEntry(reclaimLine);
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({ source: "cross_host_reclaim", targetId: "host-offline-1", status: "skipped" });
    expect(parsed?.providerDeleted).toBeUndefined();
    expect(parsed?.paseoDeleted).toBeUndefined();
    expect(parsed?.partialDeletion).toBeUndefined();
    expect(isPartialDeletionAuditEntry(parsed!)).toBe(false);
  });
});
