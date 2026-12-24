// r2-3: per-entry migration from the legacy pending-native-cleanups queue.
// Pure conversion only; the ledger performs the mandatory backup before the
// first write of the v2 format. A malformed entry never aborts its siblings.

import { randomUUID } from "node:crypto";

import { sanitizeErrorForLog } from "../../shared/sanitize";
import type { LedgerFile, ResidualRecord, ResidueView } from "./types.ts";

export interface LegacyMigrationResult {
  records: ResidualRecord[];
  /** Zero-based indexes converted to needs_attention (missing fields or corrupt). */
  needsAttentionIndexes: number[];
}

const RECORD_ID = /^r-(\d{6,})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function makeRecordId(generation: number, randomPart: string = randomUUID()): string {
  return `r-${String(generation).padStart(6, "0")}-${randomPart}`;
}

/** r3-5: ids carry a random component and must encode their own generation. */
export function isValidRecordId(recordId: string, generation: number): boolean {
  const match = RECORD_ID.exec(recordId);
  return match !== null && Number(match[1]) === generation;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function legacyLocation(index: number, detail: string): ResidueView[] {
  return [{ category: "legacy_queue", location: `旧队列第 ${index + 1} 条（${detail}）` }];
}

/**
 * Convert one legacy `items` array. Output length always equals input length:
 *  - complete, parseable entries  -> pending
 *  - objects with missing/invalid fields -> needs_attention (field values kept where usable)
 *  - null/primitive/array entries -> needs_attention placeholder (raw bytes are in the backup file)
 */
export function migrateLegacyItems(items: readonly unknown[], nowIso: string): LegacyMigrationResult {
  const records: ResidualRecord[] = [];
  const needsAttentionIndexes: number[] = [];

  for (let index = 0; index < items.length; index += 1) {
    const generation = index + 1;
    const base = {
      generation,
      updatedAt: nowIso,
      legacyIndex: index,
    };
    const raw = items[index];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      needsAttentionIndexes.push(index);
      records.push({
        ...base,
        recordId: makeRecordId(generation),
        agentId: `legacy-corrupt-${index + 1}`,
        provider: "",
        nativeSessionId: "",
        cwd: "",
        detectedAt: "",
        state: "needs_attention",
        activeAttemptId: null,
        reason: `旧队列第 ${index + 1} 条损坏（非对象条目）`,
        residueLocations: legacyLocation(index, "损坏"),
        lastError: null,
      });
      continue;
    }

    const value = raw as Record<string, unknown>;
    const missing: string[] = [];
    if (!nonEmptyString(value.agentId)) missing.push("agentId");
    if (!nonEmptyString(value.provider)) missing.push("provider");
    if (!nonEmptyString(value.nativeSessionId)) missing.push("nativeSessionId");
    if (typeof value.cwd !== "string") missing.push("cwd");
    if (typeof value.detectedAt !== "string") missing.push("detectedAt");
    if (value.lastError !== undefined && value.lastError !== null && typeof value.lastError !== "string") {
      missing.push("lastError");
    }

    const agentId = nonEmptyString(value.agentId) ? value.agentId : `legacy-incomplete-${index + 1}`;
    const provider = typeof value.provider === "string" ? value.provider : "";
    const nativeSessionId = typeof value.nativeSessionId === "string" ? value.nativeSessionId : "";
    const cwd = typeof value.cwd === "string" ? value.cwd : "";
    const detectedAt = typeof value.detectedAt === "string" ? value.detectedAt : "";
    const lastError =
      typeof value.lastError === "string" ? sanitizeErrorForLog(value.lastError, 500) : null;

    if (missing.length > 0) {
      needsAttentionIndexes.push(index);
      records.push({
        ...base,
        recordId: makeRecordId(generation),
        agentId,
        provider,
        nativeSessionId,
        cwd,
        detectedAt,
        state: "needs_attention",
        activeAttemptId: null,
        reason: `旧队列第 ${index + 1} 条缺字段或字段无效: ${missing.join(", ")}`,
        residueLocations: legacyLocation(index, "缺字段，位置未知"),
        lastError,
      });
      continue;
    }

    records.push({
      ...base,
      recordId: makeRecordId(generation),
      agentId,
      provider,
      nativeSessionId,
      cwd,
      detectedAt,
      state: "pending",
      activeAttemptId: null,
      reason: null,
      residueLocations: [],
      lastError,
    });
  }

  return { records, needsAttentionIndexes };
}

export function buildMigratedLedger(items: readonly unknown[], nowIso: string): LedgerFile {
  const { records } = migrateLegacyItems(items, nowIso);
  return { version: 2, nextGeneration: records.length + 1, records };
}
