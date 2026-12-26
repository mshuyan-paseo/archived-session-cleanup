// 229-5 record engine: inspect → guard → commitGate → purge → inspect →
// complete / pending(lastError) / needs_attention. Persistent records use only
// pending, purging and needs_attention; there is no persisted native_clean.

import { commitGate, createAttempt } from "./commit-gate.ts";
import type { Attempt } from "./commit-gate.ts";
import type { ResidualLedger } from "./ledger.ts";
import {
  ANCILLARY_NOTICE_HINT,
  ANCILLARY_NOTICE_MESSAGE,
} from "./types.ts";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import type {
  ArchivedRecord,
  AuditEntry,
  GuardOutcome,
  NativeIdentity,
  NativeInspection,
  NativeTarget,
  ProviderLifecycleAdapter,
  PurgeReport,
  RecordNotice,
  RecordReceipt,
  ResidueView,
  ResidualRecord,
  ResidualRef,
} from "./types.ts";

export interface RecordEngineDeps {
  ledger: ResidualLedger;
  getAdapter: (provider: string) => ProviderLifecycleAdapter | null;
  /** Inject in integration: gateway.deleteAgent wrapped with observer receipt. */
  deletePaseoAgent?: (record: ArchivedRecord) => Promise<void>;
  /** Optional fresh read used by the default derived-record guard. */
  refreshArchived?: (agentId: string) => Promise<ArchivedRecord | null>;
  /** Injection point for real shared-session/fail-closed guards. */
  guardArchived?: (
    record: ArchivedRecord,
    phase: "purge" | "paseoDelete",
    frozen: NativeIdentity | null,
  ) => Promise<GuardOutcome>;
  guardResidual?: (record: ResidualRecord) => Promise<GuardOutcome>;
  /** Synchronous observer-memory state for r3-6; consulted inside commitGate. */
  isStillAllowed?: (
    target:
      | { origin: "residual"; record: ResidualRecord }
      | { origin: "archived"; record: ArchivedRecord }
      | { origin: "ephemeral"; target: EphemeralCleanupTarget },
  ) => boolean;
  /**
   * 229-5 derived ephemeral orphans (Antigravity brain/jetbox shells, DSH
   * header-only shells): they have no Paseo record and never enter the ledger,
   * but every deletion still goes through the same commitGate. The executor
   * is supplied by the composition root (real adapter helpers / tests doubles).
   */
  ephemeral?: EphemeralExecutor;
  guardEphemeral?: (target: EphemeralCleanupTarget) => Promise<GuardOutcome>;
  now?: () => Date;
  onAudit?: (entry: AuditEntry) => void | Promise<void>;
}

export interface EphemeralCleanupTarget {
  provider: string;
  nativeSessionId: string;
  reason: string;
  detail?: string | null;
}

export interface EphemeralExecutor {
  inspect(target: EphemeralCleanupTarget): Promise<NativeInspection>;
  purge(target: EphemeralCleanupTarget): Promise<PurgeReport>;
}

export interface CleanupOptions {
  signal?: AbortSignal;
  operationId?: string;
  attemptId?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bounded(text: string): string {
  // Shared redaction + strict cap at the construction point: paths, credentials
  // and e-mail addresses never survive in a receipt error (RPC/audit re-sanitize
  // defensively, but direct callers/tests see this value too).
  return sanitizeErrorForLog(text.replace(/\s+/g, " ").trim(), 500);
}

/** Human-readable text for a guard reason token (the token stays in `reason`, e.g. "not_found"). */
function guardErrorText(reason: string | undefined, fallback: string): string {
  switch (reason) {
    case undefined:
    case "guard":
      return fallback;
    case "not_found":
      return "目标 Paseo 记录已不存在";
    case "not_archived":
      return "目标已不再归档";
    case "provider_shared":
      return "Provider session is shared by another Paseo record";
    case "stale":
      return "目标记录的原生身份已变化";
    case "resurrected":
      return "Residual session was resurrected; refusing native delete";
    case "live_list_unavailable":
      return "Live Paseo agent list unavailable; refusing hard delete (fail-closed)";
    case "fail_closed":
      return "Pre-delete live re-check failed; refusing delete (fail-closed)";
    default:
      return reason;
  }
}

function noticeFrom(ancillary: readonly ResidueView[] | undefined): RecordNotice | undefined {
  if (!ancillary || ancillary.length === 0) return undefined;
  return {
    code: "deleted_with_ancillary_residue",
    message: ANCILLARY_NOTICE_MESSAGE,
    hint: ANCILLARY_NOTICE_HINT,
    categories: [...new Set(ancillary.map((item) => item.category))],
    residues: structuredClone([...ancillary]),
  };
}

function archivedIdentity(record: ArchivedRecord): NativeIdentity | null {
  if (!record.persistence) return null;
  return {
    provider: record.provider,
    nativeSessionId: record.persistence.sessionId,
    cwd: record.cwd,
  };
}

function sameArchivedIdentity(record: ArchivedRecord, frozen: NativeIdentity): boolean {
  const current = archivedIdentity(record);
  return (
    current !== null &&
    current.provider === frozen.provider &&
    current.nativeSessionId === frozen.nativeSessionId &&
    current.cwd === frozen.cwd
  );
}

export class RecordEngine {
  deps: RecordEngineDeps;

  constructor(deps: RecordEngineDeps) {
    this.deps = deps;
  }

  get ledger(): ResidualLedger {
    return this.deps.ledger;
  }

  nowIso(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  selectAdapter(provider: string): ProviderLifecycleAdapter | null {
    if (!provider) return null;
    const adapter = this.deps.getAdapter(provider);
    if (!adapter || adapter.hardDelete === false) return null;
    return adapter;
  }

  async safeInspect(adapter: ProviderLifecycleAdapter, target: NativeTarget): Promise<NativeInspection> {
    try {
      const result = await adapter.inspect(target);
      if (
        !result ||
        (result.verdict !== "clean" && result.verdict !== "present" && result.verdict !== "unknown")
      ) {
        return {
          verdict: "unknown",
          terminal: true,
          reason: "适配器 inspect 返回了无法识别的结论",
          locations: [{ category: "adapter.invalid_result", location: adapter.id }],
        };
      }
      if (result.verdict === "present" && (!Array.isArray(result.residues) || result.residues.length === 0)) {
        return {
          verdict: "unknown",
          terminal: true,
          reason: "适配器声明 present 却未给出阻断残留位置",
          locations: [{ category: "adapter.invalid_result", location: adapter.id }],
        };
      }
      return result;
    } catch (error) {
      return {
        verdict: "unknown",
        terminal: false,
        reason: `只读核实异常，可重试: ${bounded(errorMessage(error))}`,
        locations: [{ category: "adapter.inspect_error", location: adapter.id }],
      };
    }
  }

  unsupportedInspection(provider: string): Extract<NativeInspection, { verdict: "unknown" }> {
    const label = provider || "(空)";
    return {
      verdict: "unknown",
      terminal: true,
      reason: `Provider '${label}' 不支持原生清理或缺少适配器，无法核实清净`,
      locations: [{ category: "provider_unsupported", location: `provider=${label}` }],
    };
  }

  async audit(entry: AuditEntry): Promise<void> {
    try {
      await this.deps.onAudit?.(entry);
    } catch {
      // Audit is append-only trail, never a recovery source; never breaks state.
    }
  }

  async auditReceipt(
    action: AuditEntry["action"],
    receipt: RecordReceipt,
    meta: { provider: string | null; nativeSessionId: string | null; attemptId?: string },
  ): Promise<void> {
    await this.audit({
      timestamp: this.nowIso(),
      action,
      targetId: receipt.targetId,
      ...(receipt.ref ? { ref: receipt.ref } : {}),
      ...(meta.attemptId ? { attemptId: meta.attemptId } : {}),
      status: receipt.status,
      provider: meta.provider,
      nativeSessionId: meta.nativeSessionId,
      // R137 / ASC-1: append-only audit rows explicitly carry native/Paseo
      // deletion facts and the partial-deletion marker (never inferred only
      // from the verdict text).
      providerDeleted: receipt.providerDeleted,
      paseoDeleted: receipt.paseoDeleted,
      partialDeletion: receipt.partialDeletion === true,
      error: receipt.error,
      ...(receipt.notice ? { notice: receipt.notice } : {}),
      ...(receipt.residues ? { residues: receipt.residues } : {}),
    });
  }

  async guardArchivedRecord(
    record: ArchivedRecord,
    phase: "purge" | "paseoDelete",
    frozen: NativeIdentity | null,
  ): Promise<GuardOutcome> {
    try {
      if (this.deps.guardArchived) {
        return await this.deps.guardArchived(record, phase, frozen);
      }
      let current: ArchivedRecord | null = record;
      if (this.deps.refreshArchived) {
        current = await this.deps.refreshArchived(record.id);
        if (!current) return { ok: false, reason: "目标 Paseo 记录已不存在" };
      }
      if (!current || !current.archivedAt) return { ok: false, reason: "目标已不再归档" };
      if (frozen && !sameArchivedIdentity(current, frozen)) {
        return { ok: false, reason: "目标记录的原生身份已变化" };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, status: "failed", reason: `只读实时复核失败: ${bounded(errorMessage(error))}` };
    }
  }

  async cleanupResidual(recordId: string, generation: number, options: CleanupOptions = {}): Promise<RecordReceipt> {
    const ref: ResidualRef = { recordId, generation };
    try {
      await this.ledger.load();
    } catch (error) {
      return {
        targetId: recordId,
        ref,
        status: "failed",
        providerDeleted: false,
        paseoDeleted: false,
        nativeClean: false,
        error: `账本加载失败: ${bounded(errorMessage(error))}`,
      };
    }
    const record = this.ledger.committed().records.find((item) => item.recordId === recordId);
    if (!record) {
      return {
        targetId: recordId,
        ref,
        status: "skipped",
        reason: "not_found",
        providerDeleted: false,
        paseoDeleted: false,
        nativeClean: false,
        error: "记录已不存在或已被处理",
      };
    }
    const base: RecordReceipt = {
      targetId: record.agentId,
      ref,
      status: "skipped",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
      error: null,
    };
    if (record.generation !== generation) {
      return { ...base, reason: "stale", error: "记录代次不匹配" };
    }
    if (record.state === "purging") {
      return {
        ...base,
        reason: "purging",
        status: "skipped",
        error: "记录正在清理中",
        attemptId: record.activeAttemptId ?? undefined,
      };
    }
    if (record.state === "needs_attention") {
      return {
        ...base,
        status: "needs_attention",
        error: record.reason ?? "记录需处理，请先重新检查",
        reason: record.reason ?? undefined,
        residues: structuredClone(record.residueLocations),
      };
    }

    const target: NativeTarget = {
      provider: record.provider,
      nativeSessionId: record.nativeSessionId,
      cwd: record.cwd,
    };
    const adapter = this.selectAdapter(record.provider);
    const inspection = adapter ? await this.safeInspect(adapter, target) : this.unsupportedInspection(record.provider);
    const meta = { provider: record.provider || null, nativeSessionId: record.nativeSessionId || null };

    if (inspection.verdict === "clean") {
      const notice = noticeFrom(inspection.ancillary);
      try {
        const changed = await this.ledger.transact({ type: "completeClean", ref });
        if (!changed.applied) {
          const receipt: RecordReceipt = { ...base, status: "skipped", reason: changed.reason, error: "记录已变化，未完成出队" };
          await this.auditReceipt("residual_cleanup", receipt, meta);
          return receipt;
        }
      } catch (error) {
        const receipt: RecordReceipt = {
          ...base,
          status: "failed",
          error: `账本写入失败: ${bounded(errorMessage(error))}`,
        };
        await this.auditReceipt("residual_cleanup", receipt, meta);
        return receipt;
      }
      const receipt: RecordReceipt = { ...base, status: "verified_absent", nativeClean: true, ...(notice ? { notice } : {}) };
      await this.auditReceipt("residual_cleanup", receipt, meta);
      return receipt;
    }

    if (inspection.verdict === "unknown") {
      const receipt = await this.settleInspectionFailure(record, ref, inspection, undefined);
      await this.auditReceipt("residual_cleanup", receipt, meta);
      return receipt;
    }

    // Blocking residue present: real-time guard runs before the gate.
    let guard: GuardOutcome = { ok: true };
    if (this.deps.guardResidual) {
      try {
        guard = await this.deps.guardResidual(structuredClone(record));
      } catch (error) {
        guard = { ok: false, status: "failed", reason: `实时保护复核异常: ${bounded(errorMessage(error))}` };
      }
    }
    if (!guard.ok) {
      const receipt: RecordReceipt = {
        ...base,
        status: guard.status ?? "skipped",
        reason: guard.reason ?? "guard",
        error: guardErrorText(guard.reason, "实时保护复核拒绝"),
        residues: inspection.residues,
      };
      await this.auditReceipt("residual_cleanup", receipt, meta);
      return receipt;
    }

    if (!adapter) {
      const receipt = await this.settleInspectionFailure(record, ref, this.unsupportedInspection(record.provider), undefined);
      await this.auditReceipt("residual_cleanup", receipt, meta);
      return receipt;
    }

    const attempt = createAttempt({
      operationId: options.operationId,
      signal: options.signal,
      id: options.attemptId,
    });
    let report: PurgeReport | undefined;
    let purgeError: unknown;
    try {
      const gate = await commitGate({
        attempt,
        kind: "PURGE",
        targets: [{ ledgerBacked: true, ref }],
        guardValid: true,
        ledger: this.ledger,
        isStillAllowed: () => this.deps.isStillAllowed?.({ origin: "residual", record }) ?? true,
        run: () => adapter.purge(target),
      });
      if (!gate.committed) {
        const receipt = this.gateFailureReceipt(base, gate.reason, attempt.id);
        await this.auditReceipt("residual_cleanup", receipt, { ...meta, attemptId: attempt.id });
        return receipt;
      }
      report = gate.result;
    } catch (error) {
      if (attempt.stage !== "committed") {
        const receipt: RecordReceipt = {
          ...base,
          status: "failed",
          error: bounded(`清理执行失败: ${errorMessage(error)}`),
          attemptId: attempt.id,
        };
        await this.auditReceipt("residual_cleanup", receipt, { ...meta, attemptId: attempt.id });
        return receipt;
      }
      purgeError = error;
    }

    const receipt = await this.finishResidualAfterPurge({
      attempt,
      record,
      ref,
      target,
      adapter,
      report: report ?? {},
      purgeError,
      base,
    });
    attempt.stage = "settled";
    await this.auditReceipt("residual_cleanup", receipt, { ...meta, attemptId: attempt.id });
    return receipt;
  }

  gateFailureReceipt(base: RecordReceipt, reason: string, attemptId: string): RecordReceipt {
    if (reason === "cancelled") {
      return { ...base, status: "cancelled", reason, attemptId };
    }
    if (reason === "persistence") {
      return {
        ...base,
        status: "failed",
        reason,
        error: "持久化失败，未执行不可逆操作",
        attemptId,
      };
    }
    if (reason === "guard") {
      return { ...base, status: "skipped", reason, error: "保护条件已失效，未执行不可逆操作", attemptId };
    }
    if (reason === "not_allowed") {
      return {
        ...base,
        status: "skipped",
        reason,
        error: "目标状态已恢复或重新运行，未执行不可逆操作",
        attemptId,
      };
    }
    return { ...base, status: "skipped", reason, error: "记录已变化或正在处理，未执行不可逆操作", attemptId };
  }

  changedRecordReceipt(base: RecordReceipt, reason: string, attemptId?: string): RecordReceipt {
    return {
      ...base,
      status: "skipped",
      reason,
      error: "记录已变化",
      ...(attemptId ? { attemptId } : base.attemptId ? { attemptId: base.attemptId } : {}),
    };
  }

  async settleInspectionFailure(
    record: ResidualRecord,
    ref: ResidualRef,
    inspection: Extract<NativeInspection, { verdict: "unknown" }>,
    attemptId: string | undefined,
  ): Promise<RecordReceipt> {
    const base: RecordReceipt = {
      targetId: record.agentId,
      ref,
      status: "failed",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
      error: inspection.reason,
      ...(attemptId ? { attemptId } : {}),
    };
    try {
      if (inspection.terminal) {
        const residues = structuredClone(inspection.locations ?? []);
        const changed = await this.ledger.transact({
          type: "markNeedsAttention",
          ref,
          attemptId,
          reason: inspection.reason,
          residues,
        });
        if (!changed.applied) return this.changedRecordReceipt(base, changed.reason, attemptId);
        return { ...base, status: "needs_attention", residues };
      }
      const changed = await this.ledger.transact({
        type: "recordFailure",
        ref,
        attemptId,
        lastError: inspection.reason,
      });
      if (!changed.applied) return this.changedRecordReceipt(base, changed.reason, attemptId);
      return base;
    } catch (error) {
      return {
        ...base,
        error: `状态写盘失败: ${bounded(errorMessage(error))}（${inspection.reason}）`,
      };
    }
  }

  async finishResidualAfterPurge(input: {
    attempt: Attempt;
    record: ResidualRecord;
    ref: ResidualRef;
    target: NativeTarget;
    adapter: ProviderLifecycleAdapter;
    report: { refused?: { reason: string } };
    purgeError?: unknown;
    base: RecordReceipt;
  }): Promise<RecordReceipt> {
    const { attempt, ref, target, adapter, report, purgeError, base } = input;
    const inspection = await this.safeInspect(adapter, target);
    const attemptId = attempt.id;
    if (inspection.verdict === "clean") {
      const notice = noticeFrom(inspection.ancillary);
      try {
        const changed = await this.ledger.transact({ type: "completeClean", ref, attemptId });
        if (!changed.applied) {
          return { ...base, status: "skipped", reason: changed.reason, error: "记录已变化，未完成出队", attemptId };
        }
      } catch (error) {
        return {
          ...base,
          status: "failed",
          error: `结算写盘失败: ${bounded(errorMessage(error))}`,
          attemptId,
        };
      }
      return {
        ...base,
        status: "deleted",
        providerDeleted: true,
        nativeClean: true,
        error: null,
        attemptId,
        ...(notice ? { notice } : {}),
      };
    }
    if (inspection.verdict === "present") {
      if (purgeError !== undefined) {
        const message = bounded(`清理执行失败，仍有阻断残留: ${errorMessage(purgeError)}`);
        return this.failAfterPurge(input, message, inspection.residues, attemptId);
      }
      if (report.refused) {
        try {
          const changed = await this.ledger.transact({
            type: "markNeedsAttention",
            ref,
            attemptId,
            reason: report.refused.reason,
            residues: structuredClone(inspection.residues),
          });
          if (!changed.applied) return this.changedRecordReceipt(base, changed.reason, attemptId);
        } catch (error) {
          return { ...base, status: "failed", error: `状态写盘失败: ${bounded(errorMessage(error))}`, attemptId };
        }
        return {
          ...base,
          status: "needs_attention",
          error: report.refused.reason,
          reason: report.refused.reason,
          residues: structuredClone(inspection.residues),
          attemptId,
        };
      }
      const message = "清理后仍有阻断残留，失败可重试";
      return this.failAfterPurge(input, message, inspection.residues, attemptId);
    }
    // unknown after purge
    if (inspection.terminal) {
      try {
        const residues = structuredClone(inspection.locations ?? []);
        const changed = await this.ledger.transact({
          type: "markNeedsAttention",
          ref,
          attemptId,
          reason: inspection.reason,
          residues,
        });
        if (!changed.applied) return this.changedRecordReceipt(base, changed.reason, attemptId);
        return { ...base, status: "needs_attention", error: inspection.reason, residues, attemptId };
      } catch (error) {
        return { ...base, status: "failed", error: `状态写盘失败: ${bounded(errorMessage(error))}`, attemptId };
      }
    }
    return this.failAfterPurge(input, inspection.reason, inspection.locations, attemptId);
  }

  async failAfterPurge(
    input: { ref: ResidualRef; base: RecordReceipt },
    message: string,
    residues: ResidueView[] | undefined,
    attemptId: string,
  ): Promise<RecordReceipt> {
    try {
      const changed = await this.ledger.transact({
        type: "recordFailure",
        ref: input.ref,
        attemptId,
        lastError: message,
      });
      if (!changed.applied) return this.changedRecordReceipt(input.base, changed.reason, attemptId);
    } catch (error) {
      return {
        ...input.base,
        status: "failed",
        error: `状态写盘失败: ${bounded(errorMessage(error))}（${message}）`,
        ...(residues ? { residues: structuredClone(residues) } : {}),
        attemptId,
      };
    }
    return {
      ...input.base,
      status: "failed",
      error: message,
      ...(residues ? { residues: structuredClone(residues) } : {}),
      attemptId,
    };
  }

  async cleanupArchived(record: ArchivedRecord, options: CleanupOptions = {}): Promise<RecordReceipt> {
    const base: RecordReceipt = {
      targetId: record.id,
      status: "skipped",
      providerDeleted: false,
      paseoDeleted: false,
      partialDeletion: false,
      nativeClean: false,
      error: null,
    };
    const auditMeta = {
      provider: record.provider || null,
      nativeSessionId: record.persistence?.sessionId ?? null,
    };
    if (!record.archivedAt) {
      const receipt: RecordReceipt = { ...base, reason: "not_archived", error: "目标不是已归档会话" };
      await this.auditReceipt("archived_cleanup", receipt, auditMeta);
      return receipt;
    }

    const frozen = archivedIdentity(record);
    let providerDeleted = false;
    let nativeClean = false;
    let notice: RecordNotice | undefined;
    let attempt: Attempt;

    if (frozen) {
      const adapter = this.selectAdapter(record.provider);
      const target: NativeTarget = {
        provider: frozen.provider,
        nativeSessionId: frozen.nativeSessionId,
        cwd: frozen.cwd,
      };
      const inspection = adapter ? await this.safeInspect(adapter, target) : this.unsupportedInspection(record.provider);
      if (inspection.verdict === "unknown") {
        const receipt: RecordReceipt = {
          ...base,
          status: inspection.terminal ? "needs_attention" : "failed",
          error: inspection.reason,
          reason: inspection.reason,
          residues: structuredClone(inspection.locations ?? []),
        };
        await this.auditReceipt("archived_cleanup", receipt, auditMeta);
        return receipt;
      }
      if (inspection.verdict === "clean") {
        nativeClean = true;
        notice = noticeFrom(inspection.ancillary);
      } else {
        // Blocking residue present: real-time guard before purge gate.
        const guard = await this.guardArchivedRecord(record, "purge", frozen);
        if (!guard.ok) {
          const receipt: RecordReceipt = {
            ...base,
            status: guard.status ?? "skipped",
            reason: guard.reason ?? "guard",
            error: guardErrorText(guard.reason, "实时保护复核拒绝"),
            residues: inspection.residues,
          };
          await this.auditReceipt("archived_cleanup", receipt, auditMeta);
          return receipt;
        }
        attempt = createAttempt({ operationId: options.operationId, signal: options.signal, id: options.attemptId });
        let report: PurgeReport | undefined;
        let purgeError: unknown;
        try {
          const gate = await commitGate({
            attempt,
            kind: "PURGE",
            targets: [{ ledgerBacked: false }],
            guardValid: true,
            isStillAllowed: () => this.deps.isStillAllowed?.({ origin: "archived", record }) ?? true,
            run: () => adapter!.purge(target),
          });
          if (!gate.committed) {
            const receipt = this.gateFailureReceipt(base, gate.reason, attempt.id);
            await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: attempt.id });
            return receipt;
          }
          report = gate.result;
        } catch (error) {
          if (attempt.stage !== "committed") {
            const receipt: RecordReceipt = {
              ...base,
              status: "failed",
              error: bounded(`清理执行失败: ${errorMessage(error)}`),
              attemptId: attempt.id,
            };
            await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: attempt.id });
            return receipt;
          }
          purgeError = error;
        }
        const after = await this.safeInspect(adapter!, target);
        attempt.stage = "settled";
        if (after.verdict === "clean") {
          nativeClean = true;
          providerDeleted = true;
          notice = noticeFrom(after.ancillary);
        } else if (after.verdict === "present") {
          const refused = purgeError === undefined && report?.refused !== undefined;
          const message = refused
            ? report!.refused!.reason
            : purgeError !== undefined
              ? bounded(`清理执行失败，仍有阻断残留: ${errorMessage(purgeError)}`)
              : "清理后仍有阻断残留，失败可重试";
          const receipt: RecordReceipt = {
            ...base,
            status: refused ? "needs_attention" : "failed",
            error: message,
            reason: refused ? report!.refused!.reason : undefined,
            residues: structuredClone(after.residues),
            attemptId: attempt.id,
          };
          await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: attempt.id });
          return receipt;
        } else {
          const receipt: RecordReceipt = {
            ...base,
            status: after.terminal ? "needs_attention" : "failed",
            error: after.reason,
            reason: after.reason,
            residues: structuredClone(after.locations ?? []),
            attemptId: attempt.id,
          };
          await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: attempt.id });
          return receipt;
        }
      }
    } else {
      // No persistence: native residue list is vacuously clean.
      nativeClean = true;
    }

    // Native side is verified clean (or had nothing native). Second guard and
    // gate before deleting the Paseo record.
    const guard2 = await this.guardArchivedRecord(record, "paseoDelete", frozen);
    if (!guard2.ok) {
      const receipt: RecordReceipt = {
        ...base,
        status: guard2.status ?? "skipped",
        reason: guard2.reason ?? "guard",
        error: guardErrorText(guard2.reason, "删除前复核拒绝"),
        providerDeleted,
        // R137 / ASC-1: the native purge already committed before this second
        // live guard refused the Paseo delete. This is a partial deletion.
        partialDeletion: providerDeleted,
        nativeClean,
      };
      await this.auditReceipt("archived_cleanup", receipt, auditMeta);
      return receipt;
    }
    const deleteAttempt = createAttempt({ operationId: options.operationId, signal: options.signal });
    try {
      const gate = await commitGate({
        attempt: deleteAttempt,
        kind: "DELETE_PASEO",
        targets: [{ ledgerBacked: false }],
        guardValid: true,
        isStillAllowed: () => this.deps.isStillAllowed?.({ origin: "archived", record }) ?? true,
        run: async () => {
          if (!this.deps.deletePaseoAgent) throw new Error("deletePaseoAgent 未配置");
          await this.deps.deletePaseoAgent(record);
        },
      });
      if (!gate.committed) {
        const receipt: RecordReceipt = {
          ...base,
          status: "cancelled",
          reason: gate.reason,
          providerDeleted,
          // R137 / ASC-1: cancelled/refused DELETE_PASEO after the native
          // purge committed is a partial deletion, not an untouched cancel.
          partialDeletion: providerDeleted,
          nativeClean,
          error: null,
          attemptId: deleteAttempt.id,
        };
        await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: deleteAttempt.id });
        return receipt;
      }
      const receipt: RecordReceipt = {
        ...base,
        status: "deleted",
        providerDeleted,
        paseoDeleted: true,
        partialDeletion: false,
        nativeClean,
        notice,
        attemptId: deleteAttempt.id,
      };
      await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: deleteAttempt.id });
      return receipt;
    } catch (error) {
      const receipt: RecordReceipt = {
        ...base,
        status: "failed",
        providerDeleted,
        paseoDeleted: false,
        partialDeletion: providerDeleted,
        nativeClean,
        error: bounded(`删除 Paseo 记录失败: ${errorMessage(error)}`),
        attemptId: deleteAttempt.id,
      };
      await this.auditReceipt("archived_cleanup", receipt, { ...auditMeta, attemptId: deleteAttempt.id });
      return receipt;
    } finally {
      deleteAttempt.stage = "settled";
    }
  }

  /**
   * Derived ephemeral orphan cleanup (no Paseo record, not ledger-backed).
   * Read-only inspect first; only a `present` verdict reaches the guard and the
   * single commitGate(PURGE). After purge the verdict is re-inspected from
   * scratch — a purge report/exception never decides cleanliness. The caller
   * (consistency repair) writes its legacy category audit row from the receipt.
   */
  async cleanupEphemeral(
    target: EphemeralCleanupTarget,
    options: CleanupOptions = {},
  ): Promise<RecordReceipt> {
    const base: RecordReceipt = {
      targetId: target.nativeSessionId,
      status: "skipped",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
      error: null,
    };
    const adapter = this.selectAdapter(target.provider);
    const executor = this.deps.ephemeral;
    if (!adapter || !executor) {
      return {
        ...base,
        reason: "provider_unsupported",
        error: `Provider '${target.provider}' session deletion is not supported`,
      };
    }
    const safeInspect = async (): Promise<NativeInspection> => {
      try {
        const result = await executor.inspect(target);
        if (
          !result ||
          (result.verdict !== "clean" && result.verdict !== "present" && result.verdict !== "unknown") ||
          (result.verdict === "present" && (!Array.isArray(result.residues) || result.residues.length === 0))
        ) {
          return {
            verdict: "unknown",
            terminal: true,
            reason: "适配器 inspect 返回了无法识别的结论",
            locations: [{ category: "adapter.invalid_result", location: adapter.id }],
          };
        }
        return result;
      } catch (error) {
        return {
          verdict: "unknown",
          terminal: false,
          reason: `只读核实异常，可重试: ${bounded(errorMessage(error))}`,
          locations: [{ category: "adapter.inspect_error", location: adapter.id }],
        };
      }
    };
    const inspection = await safeInspect();
    if (inspection.verdict === "clean") {
      const notice = noticeFrom(inspection.ancillary);
      return { ...base, status: "verified_absent", nativeClean: true, ...(notice ? { notice } : {}) };
    }
    if (inspection.verdict === "unknown") {
      if (inspection.terminal) {
        return {
          ...base,
          status: "needs_attention",
          reason: inspection.reason,
          error: inspection.reason,
          residues: structuredClone(inspection.locations ?? []),
        };
      }
      return { ...base, status: "failed", reason: inspection.reason, error: inspection.reason, residues: structuredClone(inspection.locations ?? []) };
    }
    let guard: GuardOutcome = { ok: true };
    if (this.deps.guardEphemeral) {
      try {
        guard = await this.deps.guardEphemeral(structuredClone(target));
      } catch (error) {
        guard = { ok: false, status: "failed", reason: `实时保护复核异常: ${bounded(errorMessage(error))}` };
      }
    }
    if (!guard.ok) {
      return {
        ...base,
        status: guard.status ?? "skipped",
        reason: guard.reason ?? "guard",
        error: guardErrorText(guard.reason, "实时保护复核拒绝"),
        residues: structuredClone(inspection.residues),
      };
    }
    const attempt = createAttempt({ operationId: options.operationId, signal: options.signal, id: options.attemptId });
    let report: PurgeReport | undefined;
    let purgeError: unknown;
    try {
      const gate = await commitGate({
        attempt,
        kind: "PURGE",
        targets: [{ ledgerBacked: false }],
        guardValid: true,
        isStillAllowed: () => this.deps.isStillAllowed?.({ origin: "ephemeral", target }) ?? true,
        run: () => executor.purge(target),
      });
      if (!gate.committed) return this.gateFailureReceipt(base, gate.reason, attempt.id);
      report = gate.result;
    } catch (error) {
      if (attempt.stage !== "committed") {
        return { ...base, status: "failed", error: bounded(`清理执行失败: ${errorMessage(error)}`), attemptId: attempt.id };
      }
      purgeError = error;
    }
    const after = await safeInspect();
    attempt.stage = "settled";
    if (after.verdict === "clean") {
      const notice = noticeFrom(after.ancillary);
      return {
        ...base,
        status: "deleted",
        providerDeleted: true,
        nativeClean: true,
        error: null,
        attemptId: attempt.id,
        ...(notice ? { notice } : {}),
      };
    }
    if (after.verdict === "present") {
      const refused = purgeError === undefined && report?.refused !== undefined;
      const message = refused
        ? report!.refused!.reason
        : purgeError !== undefined
          ? bounded(`清理执行失败，仍有阻断残留: ${errorMessage(purgeError)}`)
          : "清理后仍有阻断残留，失败可重试";
      return {
        ...base,
        status: refused ? "needs_attention" : "failed",
        error: message,
        ...(refused ? { reason: report!.refused!.reason } : {}),
        residues: structuredClone(after.residues),
        attemptId: attempt.id,
      };
    }
    return {
      ...base,
      status: after.terminal ? "needs_attention" : "failed",
      error: after.reason,
      reason: after.reason,
      residues: structuredClone(after.locations ?? []),
      attemptId: attempt.id,
    };
  }

  /**
   * Batch entry for derived archived records (Antigravity slices). Each target
   * still runs the complete per-record flow above — its own read-only inspect,
   * live guards, commitGate(PURGE) and commitGate(DELETE_PASEO) — so there is
   * no second irreversible path and no per-adapter fallback bookkeeping.
   * Cancellation/budget is checked before starting the next record only.
   */
  async cleanupArchivedBatch(
    records: readonly ArchivedRecord[],
    options: ArchivedBatchOptions = {},
  ): Promise<RecordReceipt[]> {
    const receipts: RecordReceipt[] = [];
    for (const record of records) {
      if (options.signal?.aborted) break;
      if (options.beforeRecord) {
        // R137 / ASC-2: just-in-time durable purging intent hook. Returning
        // false (or throwing) skips this record without calling the purge gate.
        let proceed = true;
        try {
          proceed = (await options.beforeRecord(record)) !== false;
        } catch {
          proceed = false;
        }
        if (!proceed || options.signal?.aborted) continue;
      }
      const receipt = await this.cleanupArchived(record, options);
      await options.onReceipt?.(receipt, record);
      receipts.push(receipt);
    }
    return receipts;
  }

  async recoverInterrupted(): Promise<RecordReceipt[]> {
    await this.ledger.load();
    const snapshot = this.ledger.committed();
    const interrupted = snapshot.records.filter((record) => record.state === "purging");
    const receipts: RecordReceipt[] = [];
    for (const record of interrupted) {
      const ref: ResidualRef = { recordId: record.recordId, generation: record.generation };
      const target: NativeTarget = {
        provider: record.provider,
        nativeSessionId: record.nativeSessionId,
        cwd: record.cwd,
      };
      const adapter = this.selectAdapter(record.provider);
      const inspection = adapter ? await this.safeInspect(adapter, target) : this.unsupportedInspection(record.provider);
      const attemptId = record.activeAttemptId ?? undefined;
      const meta = { provider: record.provider || null, nativeSessionId: record.nativeSessionId || null, attemptId };
      const base: RecordReceipt = {
        targetId: record.agentId,
        ref,
        status: "failed",
        providerDeleted: false,
        paseoDeleted: false,
        nativeClean: false,
        error: null,
        attemptId,
        recovered: true,
      };
      let receipt: RecordReceipt;
      if (inspection.verdict === "clean") {
        const notice = noticeFrom(inspection.ancillary);
        try {
          const changed = await this.ledger.transact({ type: "completeClean", ref, attemptId });
          if (!changed.applied) {
            receipt = { ...base, status: "skipped", reason: changed.reason, error: "恢复核实后记录已变化" };
          } else {
            // r3-8: the crash may have occurred after persisting the intent but
            // before purge ran. Never claim this plugin deleted native data.
            receipt = {
              ...base,
              status: "verified_absent",
              nativeClean: true,
              providerDeleted: false,
              ...(notice ? { notice } : {}),
            };
          }
        } catch (error) {
          receipt = { ...base, status: "failed", error: `恢复结算写盘失败: ${bounded(errorMessage(error))}` };
        }
      } else if (inspection.verdict === "present") {
        try {
          const changed = await this.ledger.transact({
            type: "recordFailure",
            ref,
            attemptId,
            lastError: "上次清理中断，仍有阻断残留，需重新确认后再清理",
          });
          if (!changed.applied) {
            receipt = { ...base, status: "skipped", reason: changed.reason, error: "记录已变化" };
            await this.auditReceipt("recovery_inspect", receipt, meta);
            receipts.push(receipt);
            continue;
          }
          receipt = {
            ...base,
            status: "failed",
            error: "上次清理中断，仍有阻断残留，需重新确认后再清理",
            residues: structuredClone(inspection.residues),
          };
        } catch (error) {
          receipt = { ...base, status: "failed", error: `恢复写盘失败: ${bounded(errorMessage(error))}` };
        }
      } else if (inspection.terminal) {
        receipt = await this.settleInspectionFailure(record, ref, inspection, attemptId);
        receipt = { ...receipt, recovered: true };
      } else {
        try {
          const changed = await this.ledger.transact({ type: "recordFailure", ref, attemptId, lastError: inspection.reason });
          if (!changed.applied) {
            receipt = { ...base, status: "skipped", reason: changed.reason, error: "记录已变化" };
            await this.auditReceipt("recovery_inspect", receipt, meta);
            receipts.push(receipt);
            continue;
          }
          receipt = {
            ...base,
            status: "failed",
            error: inspection.reason,
            residues: structuredClone(inspection.locations ?? []),
          };
        } catch (error) {
          receipt = { ...base, status: "failed", error: `恢复写盘失败: ${bounded(errorMessage(error))}` };
        }
      }
      await this.auditReceipt("recovery_inspect", receipt, meta);
      receipts.push(receipt);
    }
    return receipts;
  }

  async recheck(recordId: string, generation: number): Promise<RecordReceipt> {
    const ref: ResidualRef = { recordId, generation };
    await this.ledger.load();
    const record = this.ledger.committed().records.find((item) => item.recordId === recordId);
    const base: RecordReceipt = {
      targetId: record?.agentId ?? recordId,
      ref,
      status: "skipped",
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: false,
      error: null,
    };
    if (!record || record.generation !== generation) return { ...base, reason: "not_found", error: "记录不存在或代次不匹配" };
    if (record.state !== "needs_attention") return { ...base, reason: "not_needs_attention", error: "只有需处理的记录才可重新检查" };
    const meta = { provider: record.provider || null, nativeSessionId: record.nativeSessionId || null };
    const target: NativeTarget = { provider: record.provider, nativeSessionId: record.nativeSessionId, cwd: record.cwd };
    const adapter = this.selectAdapter(record.provider);
    const inspection = adapter ? await this.safeInspect(adapter, target) : this.unsupportedInspection(record.provider);
    let receipt: RecordReceipt;
    if (inspection.verdict === "clean") {
      const notice = noticeFrom(inspection.ancillary);
      try {
        const changed = await this.ledger.transact({ type: "completeClean", ref });
        receipt = changed.applied
          ? { ...base, status: "verified_absent", nativeClean: true, ...(notice ? { notice } : {}) }
          : { ...base, status: "skipped", reason: changed.reason, error: "记录已变化" };
      } catch (error) {
        receipt = { ...base, status: "failed", error: `重新检查写盘失败: ${bounded(errorMessage(error))}` };
      }
    } else if (inspection.verdict === "present") {
      try {
        const changed = await this.ledger.transact({ type: "reopen", ref });
        receipt = changed.applied
          ? {
              ...base,
              status: "reopened",
              reason: "residue_present",
              residues: structuredClone(inspection.residues),
              error: null,
            }
          : { ...base, status: "skipped", reason: changed.reason, error: "记录已变化" };
      } catch (error) {
        receipt = { ...base, status: "failed", error: `重新检查写盘失败: ${bounded(errorMessage(error))}` };
      }
    } else if (inspection.terminal) {
      try {
        const residues = structuredClone(inspection.locations ?? []);
        const changed = await this.ledger.transact({
          type: "markNeedsAttention",
          ref,
          reason: inspection.reason,
          residues,
        });
        receipt = changed.applied
          ? { ...base, status: "needs_attention", error: inspection.reason, reason: inspection.reason, residues }
          : { ...base, status: "skipped", reason: changed.reason, error: "记录已变化" };
      } catch (error) {
        receipt = { ...base, status: "failed", error: `重新检查写盘失败: ${bounded(errorMessage(error))}` };
      }
    } else {
      try {
        const changed = await this.ledger.transact({ type: "reopen", ref });
        if (!changed.applied) {
          receipt = { ...base, status: "skipped", reason: changed.reason, error: "记录已变化" };
        } else {
          const failure = await this.ledger.transact({ type: "recordFailure", ref, lastError: inspection.reason });
          receipt = failure.applied
            ? { ...base, status: "reopened", reason: "inspect_retryable", error: inspection.reason }
            : { ...base, status: "skipped", reason: failure.reason, error: "记录已变化" };
        }
      } catch (error) {
        receipt = { ...base, status: "failed", error: `重新检查写盘失败: ${bounded(errorMessage(error))}` };
      }
    }
    await this.auditReceipt("recheck", receipt, meta);
    return receipt;
  }
}

export interface ArchivedBatchOptions extends CleanupOptions {
  /** Called immediately after each record settles (before the next record starts). */
  onReceipt?: (receipt: RecordReceipt, record: ArchivedRecord) => void | Promise<void>;
  /**
   * R137 / ASC-2: called immediately before each record starts (after the
   * abort check). Return false to skip the record without running cleanup.
   */
  beforeRecord?: (record: ArchivedRecord) => boolean | void | Promise<boolean | void>;
}

export function createRecordEngine(deps: RecordEngineDeps): RecordEngine {
  return new RecordEngine(deps);
}
