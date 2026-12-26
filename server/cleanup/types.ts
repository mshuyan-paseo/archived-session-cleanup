// 229-5 implementation slice: shared types for the three-state ledger, gate,
// record engine and provider adapters. No imports from the plugin repository.

export type RecordState = "pending" | "purging" | "needs_attention";

export interface ResidualRef {
  recordId: string;
  generation: number;
}

export interface ResidueView {
  category: string;
  location: string;
}

export interface ResidualRecord extends ResidualRef {
  agentId: string;
  provider: string;
  nativeSessionId: string;
  cwd: string;
  detectedAt: string;
  state: RecordState;
  activeAttemptId: string | null;
  reason: string | null;
  residueLocations: ResidueView[];
  lastError: string | null;
  updatedAt: string;
  /** Present only on records converted from the legacy queue. */
  legacyIndex?: number;
}

export interface LedgerFile {
  version: 2;
  nextGeneration: number;
  records: ResidualRecord[];
}

export interface EnqueueInput {
  agentId: string;
  provider: string;
  nativeSessionId: string;
  cwd: string;
  detectedAt: string;
  lastError?: string | null;
}

export type LedgerCommand =
  | { type: "enqueue"; item: EnqueueInput }
  | { type: "revokeForAgent"; agentId: string; reason: "resurrected" | "superseded" }
  | { type: "beginAttempts"; attemptId: string; refs: ResidualRef[] }
  | { type: "completeClean"; ref: ResidualRef; attemptId?: string }
  | { type: "markNeedsAttention"; ref: ResidualRef; attemptId?: string; reason: string; residues: ResidueView[] }
  | { type: "recordFailure"; ref: ResidualRef; attemptId?: string; lastError: string }
  | { type: "abortAttempts"; attemptId: string }
  | { type: "reopen"; ref: ResidualRef };

export type TransactResult =
  | { applied: true; recordId?: string; generation?: number }
  | { applied: false; reason: "stale" | "state" | "not_found"; recordId?: undefined; generation?: undefined };

// ── Adapter contract ───────────────────────────────────────────────────────

export interface NativeIdentity {
  provider: string;
  nativeSessionId: string;
  cwd: string;
}

export interface NativeTarget {
  nativeSessionId: string;
  provider: string;
  cwd: string;
}

export type NativeInspection =
  | { verdict: "clean"; ancillary?: ResidueView[] }
  | { verdict: "present"; residues: ResidueView[]; ancillary?: ResidueView[] }
  | { verdict: "unknown"; terminal: boolean; reason: string; locations?: ResidueView[] };

export interface PurgeReport {
  refused?: { reason: string };
}

export interface ProviderLifecycleAdapter {
  id: string;
  matches(provider: string): boolean;
  hardDelete?: boolean;
  inspect(target: NativeTarget): Promise<NativeInspection>;
  purge(target: NativeTarget): Promise<PurgeReport>;
}

// ── Engine receipts ────────────────────────────────────────────────────────

export type ReceiptStatus =
  | "deleted"
  | "verified_absent"
  | "reopened"
  | "needs_attention"
  | "failed"
  | "cancelled"
  | "skipped";

export interface RecordNotice {
  code: "deleted_with_ancillary_residue";
  message: string;
  hint: string;
  categories: string[];
  residues: ResidueView[];
}

export interface RecordReceipt {
  targetId: string;
  ref?: ResidualRef;
  status: ReceiptStatus;
  providerDeleted: boolean;
  paseoDeleted: boolean;
  /**
   * R137 / ASC-1: true only when the provider's native data was permanently
   * deleted but the Paseo-side finish did not complete (cancelled, refused by
   * a live re-check, or failed). Archived-cleanup receipts set `partialDeletion` explicitly (true/false). This field is optional on the additive wire
   * contract: residual/ephemeral receipts and older servers may omit it
   * (undefined = not applicable or legacy, never inferred as partial).
   */
  partialDeletion?: boolean;
  nativeClean: boolean;
  error: string | null;
  reason?: string;
  residues?: ResidueView[];
  notice?: RecordNotice;
  attemptId?: string;
  recovered?: boolean;
}

export interface ArchivedPersistence {
  provider: string;
  sessionId: string;
}

export interface ArchivedRecord {
  id: string;
  provider: string;
  cwd: string;
  archivedAt: string | null;
  persistence?: ArchivedPersistence | null;
}

export interface GuardOutcome {
  ok: boolean;
  reason?: string;
  /** "failed" maps to failed receipt; default "skipped". */
  status?: "failed" | "skipped";
}

export interface AuditEntry {
  timestamp: string;
  action: "residual_cleanup" | "archived_cleanup" | "recovery_inspect" | "recheck";
  targetId: string;
  ref?: ResidualRef;
  attemptId?: string;
  status: ReceiptStatus;
  provider: string | null;
  nativeSessionId: string | null;
  /** R137 / ASC-1: deletion facts are part of every engine audit row. */
  providerDeleted: boolean;
  paseoDeleted: boolean;
  partialDeletion: boolean;
  error: string | null;
  notice?: RecordNotice;
  residues?: ResidueView[];
}

export const ANCILLARY_NOTICE_MESSAGE = "会话已删除，仍有附属数据";
export const ANCILLARY_NOTICE_HINT =
  "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。";
