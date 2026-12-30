/**
 * Dispatch 232-B composition root helpers: resolve the real provider
 * lifecycle adapters into the frozen engine contract, build the live
 * archived-record guard, and map engine receipts onto the append-only audit
 * trail. Kept free of plugin-server imports so unit tests can drive it with
 * doubles.
 */

import type { PaseoApi } from "@getpaseo/client";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { getAdapter as registryGetAdapter, getLifecycleAdapter, resolveProviderFamily } from "../adapters/registry";
import {
  deleteBrainOrphanBatch,
  deleteJetboxTmpOrphan,
  probeAntigravityZeroStepConversation,
  resolveAntigravityRoot,
  type AntigravityZeroStepProbe,
} from "../adapters/antigravity";
import type { AdapterDependencies, LifecycleAdapter } from "../adapters/types";
import { appendDeletionAuditEntry, type DeletionAuditEntry, type DeletionAuditStatus } from "../audit/audit-log";
import { isSharedNativeSession, recheckLiveBeforeDelete, type ArchivedAgentRecord } from "../cleanup";
import { createLiveListReader, type LiveListGuard, type LiveListReader } from "../live-list";
import type { PaseoAgentRecord, PaseoGateway } from "../paseo/gateway";
import { resolvePaseoHome } from "../storage";
import type { ArchivedCleanupRecovery } from "../../shared/contracts";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import type { ArchivedCleanupIntent } from "./archived-intent";
import { createResidualLedger, ResidualLedger } from "./ledger";
import { createRecordEngine, type EphemeralCleanupTarget, type EphemeralExecutor, type RecordEngine, type RecordEngineDeps } from "./record-engine";
import type {
  ArchivedRecord,
  AuditEntry,
  GuardOutcome,
  NativeIdentity,
  NativeInspection,
  ProviderLifecycleAdapter,
  ResidualRecord,
  ResidueView,
} from "./types";
import { extractNativeSessionId } from "../adapters/registry";
import { redactAbsolutePaths } from "../../shared/sanitize";

/** Default v2 ledger path under `<PASEO_HOME>/plugin-data/archived-session-cleanup/`. */
export function defaultResidualLedgerPath(paseoHome: string = resolvePaseoHome()): string {
  return ResidualLedger.defaultPath(paseoHome);
}

export function createDefaultResidualLedger(
  options: {
    paseoHome?: string;
    filePath?: string;
    legacyFilePath?: string;
    now?: () => Date;
    logger?: { warn: (...args: unknown[]) => void };
  } = {},
): ResidualLedger {
  const paseoHome = options.paseoHome ?? resolvePaseoHome();
  return createResidualLedger({
    filePath: options.filePath ?? defaultResidualLedgerPath(paseoHome),
    ...(options.legacyFilePath ? { legacyFilePath: options.legacyFilePath } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

/**
 * Resolve one real provider adapter behind the frozen engine contract. The
 * retired three-state surface is never consulted: only the lifecycle face
 * read-only `inspect` and `purge` lifecycle methods are exposed. An adapter
 * that does not implement the lifecycle surface is treated as unsupported
 * (fail-closed → needs_attention), never as clean.
 */
export function resolveEngineAdapter(
  provider: string,
  adapterDependencies: AdapterDependencies = {},
): ProviderLifecycleAdapter | null {
  if (!provider) return null;
  // Authoritative registry binding (dispatch 232-A): only the frozen
  // id/matches/hardDelete/inspect/purge surface, with the task's dependency bag
  // (env/home/launchResolver/runCommand) bound into the optional second arg.
  return getLifecycleAdapter(provider, adapterDependencies);
}

/**
 * Normalize a live Paseo agent record for the engine's frozen `ArchivedRecord`
 * shape. The native session id is unwrapped exactly like the adapters'
 * `extractNativeSessionId` (plugin envelopes included), so the frozen identity
 * compared by the engine matches what the real adapter will inspect/purge.
 *
 * R137 r3 / R137-2: `describeArchivedNativePersistence` is the ONE authority
 * for whether a record owns persisted native data. `persistence == null`
 * always means no native persistence, even when providers mirror a runtime-only
 * `runtimeInfo.sessionId`; both the engine conversion and the durable archived
 * cleanup intent journal consume this helper so they can never disagree.
 */
export interface ArchivedNativePersistenceSnapshot {
  hasNativePersistence: boolean;
  nativeSessionId: string | null;
}

export function describeArchivedNativePersistence(
  record: ArchivedAgentRecord,
): ArchivedNativePersistenceSnapshot {
  const persistence = record.persistence ?? null;
  if (!persistence) {
    return { hasNativePersistence: false, nativeSessionId: null };
  }
  const unwrapped = extractNativeSessionId(record);
  return {
    hasNativePersistence: true,
    nativeSessionId: unwrapped ?? persistence.sessionId ?? null,
  };
}

export function toEngineArchivedRecord(record: ArchivedAgentRecord): ArchivedRecord {
  const persistence = record.persistence ?? null;
  const snapshot = describeArchivedNativePersistence(record);
  let normalizedPersistence: ArchivedRecord["persistence"] = null;
  if (snapshot.hasNativePersistence && persistence) {
    normalizedPersistence = {
      provider: persistence.provider,
      sessionId: snapshot.nativeSessionId ?? persistence.sessionId,
    };
  }
  return {
    id: record.id,
    provider: record.provider,
    cwd: record.cwd,
    archivedAt: record.archivedAt,
    persistence: normalizedPersistence,
  };
}

export interface LiveArchivedGuardOptions {
  /**
   * R237 / D-B1 / S-B1: the guard consumes ONLY the gateway's opted-in local
   * read face (`refreshLocalAgent` + `listLocalAgents`). It no longer takes a
   * caller `PaseoApi`: `server.paseo` / `context.paseo` lack the
   * `projectless_workspaces` capability and their exact-id refresh returns
   * `null` for projectless records on the real 0.23.x host.
   */
  gateway: Pick<PaseoGateway, "refreshLocalAgent" | "listLocalAgents">;
  liveList?: LiveListReader;
}

/**
 * Real-time read-only guard for derived archived records: refreshes the target
 * (`ref.refresh()`, never reload), re-reads the full live list, enforces the
 * existing shared-session protection and fails closed on any read error or
 * identity drift. The engine calls it twice (before native purge and before
 * deleting the Paseo record); it never deletes anything itself.
 */
export function createLiveArchivedGuard(
  options: LiveArchivedGuardOptions,
): (
  record: ArchivedRecord,
  phase: "purge" | "paseoDelete",
  frozen: NativeIdentity | null,
) => Promise<GuardOutcome> {
  return async (record, _phase, frozen) => {
    let fresh;
    try {
      fresh = await recheckLiveBeforeDelete({
        gateway: options.gateway,
        record: record as unknown as ArchivedAgentRecord,
        liveList: options.liveList,
      });
    } catch {
      return { ok: false, status: "failed", reason: "fail_closed" };
    }
    if (!fresh.ok) {
      const result = fresh.result;
      if (result.status === "not_found") return { ok: false, status: "skipped", reason: "not_found" };
      if (result.status === "not_archived") return { ok: false, status: "skipped", reason: "not_archived" };
      if (result.status === "provider_shared") return { ok: false, status: "skipped", reason: "provider_shared" };
      return { ok: false, status: "failed", reason: "fail_closed" };
    }
    if (isSharedNativeSession(fresh.record, fresh.allRecords)) {
      return { ok: false, status: "skipped", reason: "provider_shared" };
    }
    const liveNativeId = extractNativeSessionId(fresh.record);
    if (frozen) {
      if (
        fresh.record.provider !== frozen.provider ||
        liveNativeId !== frozen.nativeSessionId ||
        fresh.record.cwd !== frozen.cwd
      ) {
        return { ok: false, status: "skipped", reason: "stale" };
      }
    } else if (fresh.record.persistence) {
      // No-persistence target suddenly gained a native identity.
      return { ok: false, status: "skipped", reason: "stale" };
    }
    return { ok: true };
  };
}

/** Guard for ledger-backed residuals: owner must stay absent, native unshared. */
export function createResidualGuard(options: {
  gateway: Pick<PaseoGateway, "listLocalAgents">;
  liveList?: LiveListReader;
}): (record: ResidualRecord) => Promise<GuardOutcome> {
  return async (record) => {
    let agents;
    try {
      agents = options.liveList ? await options.liveList.read() : await options.gateway.listLocalAgents();
    } catch {
      return { ok: false, status: "failed", reason: "live_list_unavailable" };
    }
    if (agents.some((agent) => agent.id === record.agentId)) {
      return { ok: false, status: "skipped", reason: "resurrected" };
    }
    const family = resolveProviderFamily(record.provider);
    const shared = agents.some((agent) => {
      if (resolveProviderFamily(agent.provider) !== family) return false;
      const nativeId = extractNativeSessionId(agent);
      if (nativeId === null) return false;
      return isSameNative(family, nativeId, record.nativeSessionId);
    });
    if (shared) return { ok: false, status: "skipped", reason: "provider_shared" };
    return { ok: true };
  };
}

export interface ArchivedCleanupReconciliationOptions {
  intent: ArchivedCleanupIntent;
  /** Read-only full local Paseo agent list (`gateway.listLocalAgents`). */
  listAgents: () => Promise<PaseoAgentRecord[]>;
  /** Read-only provider lifecycle lookup; purge is deliberately never called. */
  getAdapter: (provider: string) => ProviderLifecycleAdapter | null;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
}

/**
 * R137 / ASC-2: read-only startup reconciliation of an interrupted archived
 * cleanup intent. It observes the live Paseo list and each target's native
 * store through the lifecycle adapter's `inspect` only. It never calls purge,
 * DELETE_PASEO, the gateway delete API or any journal writer; a valid intent
 * file stays byte-for-byte unchanged and only an explicit user action can
 * resume deletion of the remaining work.
 *
 * R137 r2 / R137-2 assessment rule: `partial_deletion` requires BOTH real
 * native persistence (journal native id or live Paseo `persistence`) AND entry
 * into the native deletion phase (`state:"purging"`, or `state:"settled"` with
 * recorded providerDeleted/partialDeletion true). Pending targets, records
 * with persistence:null and settled providerDeleted:false targets are reported
 * as not started / no native persistence / native deletion unconfirmed and
 * never claim the previous run deleted native data.
 */
export async function reconcileArchivedCleanupIntent(
  options: ArchivedCleanupReconciliationOptions,
): Promise<ArchivedCleanupRecovery> {
  const now = options.now ?? (() => new Date());
  const log = options.logger ?? console;
  const warnings: string[] = [];
  let agents: PaseoAgentRecord[] | null = null;
  try {
    agents = await options.listAgents();
  } catch (error) {
    const warning = `Paseo agent list unavailable during archived cleanup reconciliation: ${sanitizeErrorForLog(error, 200)}`;
    warnings.push(warning);
    log.warn("[archived-session-cleanup] archived cleanup reconciliation warning", warning);
  }

  const targets: ArchivedCleanupRecovery["targets"] = [];
  for (const target of options.intent.targets) {
    const paseoRecord = agents?.find((record) => record.id === target.agentId) ?? null;
    const paseoRecordPresent = agents === null ? null : paseoRecord !== null;
    const provider = target.provider ?? paseoRecord?.provider ?? null;
    const journalNativeId =
      typeof target.nativeSessionId === "string" && target.nativeSessionId.length > 0
        ? target.nativeSessionId
        : null;
    const liveNativeId = paseoRecord ? extractNativeSessionId(paseoRecord) : null;
    // R137 r3 / R137-2: the journal's explicit `hasNativePersistence` (written
    // by the same authority as the engine: record.persistence != null) wins.
    // Legacy r1/r2 intents lack the field: when the live Paseo record exists
    // its persistence is authoritative, so persistence:null overrides an old
    // runtimeInfo-only id captured in error. Only with no live record at all
    // can a legacy journal native id be treated as persisted evidence.
    const livePersistence = paseoRecord ? paseoRecord.persistence ?? null : null;
    let hasNativePersistence: boolean;
    if (target.hasNativePersistence === true) {
      hasNativePersistence = true;
    } else if (target.hasNativePersistence === false) {
      hasNativePersistence = false;
    } else if (paseoRecord) {
      hasNativePersistence = livePersistence !== null;
    } else {
      hasNativePersistence = journalNativeId !== null;
    }
    // Do not echo a legacy runtime-only id as if it were native data.
    const nativeSessionId = hasNativePersistence ? journalNativeId ?? liveNativeId : null;
    let nativeInspection: "clean" | "present" | "unknown" | null = null;
    if (hasNativePersistence && provider && nativeSessionId) {
      const adapter = options.getAdapter(provider);
      if (!adapter) {
        nativeInspection = "unknown";
      } else {
        try {
          const inspection = await adapter.inspect({
            provider,
            nativeSessionId,
            cwd: paseoRecord?.cwd ?? "",
          });
          nativeInspection =
            inspection?.verdict === "clean" || inspection?.verdict === "present" || inspection?.verdict === "unknown"
              ? inspection.verdict
              : "unknown";
        } catch {
          nativeInspection = "unknown";
        }
      }
    }

    let assessment: ArchivedCleanupRecovery["targets"][number]["assessment"] = "unknown";
    let detail: string;
    // The native deletion phase is only entered for a target that really has
    // native persistence and was started. A settled target additionally needs
    // explicit recorded native deletion (providerDeleted/partialDeletion true);
    // settled providerDeleted:false is historical evidence it did NOT delete.
    const recordedNativeDeletion =
      target.providerDeleted === true || target.partialDeletion === true;
    const enteredNativeDeletionPhase =
      hasNativePersistence &&
      (target.state === "purging" ||
        (target.state === "settled" && recordedNativeDeletion));
    if (paseoRecordPresent === null) {
      detail = "当前无法读取 Paseo 会话列表，仅恢复上次意图，未做任何删除";
    } else if (paseoRecordPresent) {
      if (!hasNativePersistence) {
        assessment = "no_native_persistence";
        detail =
          "该目标无原生持久化数据（persistence:null 或持久化标记为 false），未发生原生删除，不属于部分删除；Paseo 记录仍在，未自动删除任何数据";
      } else if (target.state === "pending") {
        assessment = "not_started";
        detail =
          nativeInspection === "clean"
            ? "该目标上次尚未开始，未发生部分删除；当前原生数据只读核实已不在（不是上次清理所为），Paseo 记录仍在；未自动删除，需重新发起清理"
            : nativeInspection === "present"
              ? "该目标上次尚未开始，未发生部分删除：原生数据与 Paseo 记录仍在；未自动删除，需重新发起清理"
              : "该目标上次尚未开始，未发生部分删除；无法只读核实原生数据状态，Paseo 记录仍在；未自动删除，需重新发起清理";
      } else if (enteredNativeDeletionPhase && nativeInspection === "clean") {
        assessment = "partial_deletion";
        detail = "原生数据已核实不在（上次清理可能已永久删除），Paseo 记录仍在；未自动删除，重试仅完成剩余收尾";
      } else if (nativeInspection === "present") {
        assessment = "native_present";
        if (target.state === "settled" && !recordedNativeDeletion) {
          detail =
            "上次结算未记录原生数据被删除（providerDeleted=false），原生数据与 Paseo 记录仍在；未自动删除，需重新发起清理";
        } else {
          detail = "原生数据与 Paseo 记录仍在：上次清理未完成；未自动删除，需重新发起清理";
        }
      } else if (target.state === "settled" && !recordedNativeDeletion && nativeInspection === "clean") {
        assessment = "native_deletion_unconfirmed";
        detail =
          "上次结算未记录原生数据被删除（providerDeleted=false）；当前原生数据不在，不能归因于上次清理，不属于部分删除；Paseo 记录仍在，未自动删除";
      } else {
        detail = "无法只读核实原生数据状态；Paseo 记录仍在，未自动删除任何数据";
      }
    } else if (!hasNativePersistence) {
      assessment = "completed";
      detail = "Paseo 记录已不在，且该目标无原生持久化数据；未发生原生删除或部分删除";
    } else if (nativeInspection === "clean") {
      assessment = "completed";
      detail = "Paseo 记录与原生数据均已不在";
    } else if (nativeInspection === "present") {
      assessment = "paseo_missing_native_present";
      detail = "Paseo 记录已不在但原生数据仍在；未自动删除，请通过一致性体检核实后再处理";
    } else if (nativeInspection === null && (target.paseoDeleted || target.outcome === "deleted")) {
      assessment = "completed";
      detail = "Paseo 记录已不在，上次清理回执已完成";
    } else {
      detail = "Paseo 记录或原生数据状态无法核实；未自动删除任何数据";
    }
    targets.push({
      agentId: target.agentId,
      provider,
      nativeSessionId,
      journalState: target.state,
      journalOutcome: target.outcome,
      providerDeleted: target.providerDeleted,
      paseoDeleted: target.paseoDeleted,
      partialDeletion: target.partialDeletion,
      paseoRecordPresent,
      nativeInspection,
      assessment,
      detail,
    });
  }

  return {
    operationId: options.intent.operationId,
    state: options.intent.state,
    interrupted: options.intent.state === "purging",
    reconciledAt: now().toISOString(),
    startedAt: options.intent.startedAt,
    knownProgress: { ...options.intent.progress, total: options.intent.total },
    targets,
    warnings,
  };
}

function isSameNative(provider: string, left: string, right: string): boolean {
  // Uses the registry's canonical comparison (family-scoped).
  const adapter = registryGetAdapter(provider);
  if (!adapter) return left === right;
  return adapter.normalizeNativeSessionId
    ? adapter.normalizeNativeSessionId(left) === adapter.normalizeNativeSessionId(right)
    : left === right;
}

/** Map one engine receipt status to the legacy append-only audit status. */
export function legacyAuditStatus(action: AuditEntry["action"], verdict: AuditEntry["status"]): DeletionAuditStatus {
  switch (verdict) {
    case "deleted":
      return action === "archived_cleanup" ? "deleted" : "repaired";
    case "verified_absent":
      return "repaired";
    case "reopened":
      return "skipped";
    case "needs_attention":
    case "failed":
      return "failed";
    case "cancelled":
    case "skipped":
      return "skipped";
  }
}

/** Convert one engine audit entry into the persistent audit-log line shape. */
export function engineAuditToDeletionEntry(entry: AuditEntry): DeletionAuditEntry {
  const archived = entry.action === "archived_cleanup";
  return {
    timestamp: entry.timestamp,
    source: archived ? "cleanup_rpc" : "consistency_repair",
    category: archived ? "archivedSessions" : "uncleanedNativeResiduals",
    targetId: entry.targetId,
    provider: entry.provider,
    nativeSessionId: entry.nativeSessionId,
    status: legacyAuditStatus(entry.action, entry.status),
    providerDeleted: entry.providerDeleted,
    paseoDeleted: entry.paseoDeleted,
    partialDeletion: entry.partialDeletion,
    error: entry.error,
    ...(entry.ref ? { recordId: entry.ref.recordId, generation: entry.ref.generation } : {}),
    ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
    verdict: entry.status,
    ...(entry.notice ? { notice: entry.notice } : {}),
    ...(entry.residues ? { residues: entry.residues } : {}),
  };
}

export async function appendEngineAudit(entry: AuditEntry, options: { paseoHome?: string } = {}): Promise<void> {
  await appendDeletionAuditEntry(engineAuditToDeletionEntry(entry), {
    ...(options.paseoHome ? { paseoHome: options.paseoHome } : {}),
  });
}

export interface RuntimeEngineOptions extends Omit<RecordEngineDeps, "ledger" | "getAdapter"> {
  ledger: ResidualLedger;
  adapterDependencies?: AdapterDependencies;
  getAdapter?: RecordEngineDeps["getAdapter"];
  paseoHome?: string;
  /** When false, no automatic persistent audit sink is attached (tests). */
  persistentAudit?: boolean;
}

/** Build a RecordEngine wired to the real adapters and persistent audit sink. */
export function createRuntimeEngine(options: RuntimeEngineOptions): RecordEngine {
  const { adapterDependencies, getAdapter, paseoHome, persistentAudit, ...rest } = options;
  return createRecordEngine({
    ...rest,
    getAdapter: getAdapter ?? ((provider) => resolveEngineAdapter(provider, adapterDependencies ?? {})),
    ...(rest.onAudit
      ? { onAudit: rest.onAudit }
      : persistentAudit === false
        ? {}
        : { onAudit: (entry: AuditEntry) => appendEngineAudit(entry, paseoHome ? { paseoHome } : {}) }),
  });
}

export type { ResidueView };

/** Minimal observer surface the runtime needs (session-observer implements it). */
export interface SessionEngineObserver {
  isStillAllowed(
    target:
      | { origin: "residual"; record: { agentId: string; provider?: string; nativeSessionId?: string } }
      | { origin: "archived"; record: { id: string; provider?: string; nativeSessionId?: string } },
  ): boolean;
  isNativeSessionShared(provider: string, nativeSessionId: string, excludeAgentId: string): boolean;
  markOwnDeletion(agentId: string): void;
  clearOwnDeletion(agentId: string): void;
}

export interface SessionEngineOptions {
  ledger: ResidualLedger;
  /**
   * @deprecated R237 / S-B1 compatibility only: accepted but NEVER read by the
   * engine. All integrity-critical local reads (refresh + full list + delete)
   * ride the gateway's single opted-in connection; `server.paseo` remains for
   * provider launch/config and cross-host service-account work.
   */
  paseo?: PaseoApi;
  gateway?: PaseoGateway;
  liveListGuard?: LiveListGuard;
  now?: () => Date;
  adapterDependencies?: AdapterDependencies;
  getAdapter?: RecordEngineDeps["getAdapter"];
  ephemeral?: EphemeralExecutor;
  observer?: SessionEngineObserver;
  deletePaseoAgent?: (record: ArchivedRecord) => Promise<void>;
  onAudit?: (entry: AuditEntry) => void | Promise<void>;
  paseoHome?: string;
  persistentAudit?: boolean;
}

/**
 * Build a RecordEngine for one RPC/task with the real adapters, live guards,
 * observer memory state and persistent audit sink wired consistently.
 * Read-only users (startup recovery, recheck) simply omit gateway; the legacy
 * `paseo` option is ignored. They can never reach a purge or Paseo delete
 * because no guard/delete is wired and those methods do not call them.
 */
export function createSessionEngine(options: SessionEngineOptions): RecordEngine {
  const now = options.now ?? (() => new Date());
  const nowMs = () => now().getTime();
  const liveList =
    options.gateway !== undefined
      ? createLiveListReader(options.gateway, options.liveListGuard, nowMs)
      : undefined;
  const observer = options.observer;
  const gateway = options.gateway;
  const deps: RuntimeEngineOptions = {
    ledger: options.ledger,
    now,
    ...(options.adapterDependencies ? { adapterDependencies: options.adapterDependencies } : {}),
    ...(options.getAdapter ? { getAdapter: options.getAdapter } : {}),
    ...(options.ephemeral ? { ephemeral: options.ephemeral } : {}),
    ...(options.onAudit ? { onAudit: options.onAudit } : {}),
    ...(options.paseoHome ? { paseoHome: options.paseoHome } : {}),
    ...(options.persistentAudit !== undefined ? { persistentAudit: options.persistentAudit } : {}),
  };
  if (gateway) {
    deps.guardArchived = createLiveArchivedGuard({ gateway, liveList });
  } else if (options.getAdapter && !options.ephemeral) {
    // Test doubles may supply their own guard hooks via onAudit/getAdapter only.
  }
  if (gateway) {
    deps.guardResidual = createResidualGuard({ gateway, liveList });
  }
  if (gateway) {
    deps.guardEphemeral = async (target) => {
      let agents;
      try {
        agents = liveList ? await liveList.read() : await gateway.listLocalAgents();
      } catch {
        return { ok: false, status: "failed", reason: "live_list_unavailable" };
      }
      const family = resolveProviderFamily(target.provider);
      const shared = agents.some((agent) => {
        if (resolveProviderFamily(agent.provider) !== family) return false;
        const nativeId = extractNativeSessionId(agent);
        if (nativeId === null) return false;
        return isSameNative(family, nativeId, target.nativeSessionId);
      });
      if (shared) return { ok: false, status: "skipped", reason: "provider_shared" };
      return { ok: true };
    };
  }
  if (observer) {
    deps.isStillAllowed = (target) => {
      if (target.origin === "ephemeral") {
        return !observer.isNativeSessionShared(
          target.target.provider,
          target.target.nativeSessionId,
          "",
        );
      }
      if (target.origin === "residual") {
        if (!observer.isStillAllowed(target)) return false;
        // R86 blocking-1 defense in depth: the synchronous gate must reject a
        // different live agent that acquired this native session during the
        // beginAttempts prewrite await. NO purge is issued on false.
        return !observer.isNativeSessionShared(
          target.record.provider,
          target.record.nativeSessionId,
          target.record.agentId,
        );
      }
      // Archived targets: owner must still be known archived AND no other live
      // record may share its native session. Passing provider/nativeSessionId
      // to observer.isStillAllowed lets the observer apply the same check.
      const nativeSessionId = extractNativeSessionId(target.record) ?? "";
      const stillArchived = observer.isStillAllowed({
        origin: "archived",
        record: {
          id: target.record.id,
          provider: target.record.provider,
          nativeSessionId,
        },
      });
      if (!stillArchived) return false;
      return (
        nativeSessionId === "" ||
        !observer.isNativeSessionShared(target.record.provider, nativeSessionId, target.record.id)
      );
    };
  }
  if (options.deletePaseoAgent) {
    deps.deletePaseoAgent = options.deletePaseoAgent;
  } else if (gateway) {
    deps.deletePaseoAgent = async (record) => {
      observer?.markOwnDeletion(record.id);
      try {
        await gateway.deleteAgent(record.id);
        liveList?.forget(record.id);
      } catch (error) {
        observer?.clearOwnDeletion(record.id);
        throw error;
      }
    };
  }
  return createRuntimeEngine(deps);
}

/** UUID guard for antigravity orphan ids before they are joined to a path. */
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Real executor for derived ephemeral orphans:
 *  - Antigravity `zero_step_conversation`: the formal lifecycle adapter's
 *    read-only inspect / official `agy conversations clean --yes <id>` purge,
 *    additionally gated by a live zero-step signature probe so a normal
 *    multi-step conversation is never deleted;
 *  - Antigravity `brain_orphan` / `jetbox_tmp_orphan`: dedicated guarded
 *    exports (never the official conversation CLI, which cannot clean
 *    row-less shells);
 *  - DSH `header_only_session`: the formal DSH lifecycle adapter.
 * Every purge still runs inside RecordEngine.cleanupEphemeral's commitGate and
 * is followed by a fresh read-only inspect; this object only wraps the
 * provider-specific read/delete primitives.
 */
export function createEphemeralExecutor(adapterDependencies: AdapterDependencies = {}): EphemeralExecutor {
  return {
    async inspect(target: EphemeralCleanupTarget) {
      if (target.provider === "antigravity") {
        const id = target.nativeSessionId;
        if (!UUID_ID.test(id)) {
          return {
            verdict: "unknown",
            terminal: true,
            reason: "Antigravity 空壳 ID 非法，拒绝拼路径",
            locations: [{ category: "antigravity.invalid_id", location: "orphan id" }],
          } as const;
        }
        let root: string;
        try {
          root = resolveAntigravityRoot({
            home: adapterDependencies.home,
            env: adapterDependencies.env,
            platform: adapterDependencies.platform,
          });
        } catch (error) {
          return { verdict: "unknown", terminal: true, reason: redactAbsolutePaths(`无法解析 Antigravity 根目录: ${String(error)}`) } as const;
        }
        if (target.reason === "zero_step_conversation") {
          const lifecycle = getLifecycleAdapter("antigravity", adapterDependencies);
          if (!lifecycle) {
            return {
              verdict: "unknown",
              terminal: true,
              reason: "Provider 'antigravity' 缺少官方生命周期适配器，无法核实 zero-step 空壳",
            } as const;
          }
          const nativeTarget = { provider: "antigravity", nativeSessionId: id, cwd: "" };
          let inspection: NativeInspection;
          try {
            inspection = await lifecycle.inspect(nativeTarget);
          } catch (error) {
            return {
              verdict: "unknown",
              terminal: false,
              reason: redactAbsolutePaths(`Antigravity zero-step 只读核实异常，可重试: ${String(error)}`),
            } as const;
          }
          // clean / unknown verdicts come straight from the formal lifecycle.
          if (inspection.verdict !== "present") return inspection;
          let probe: AntigravityZeroStepProbe;
          try {
            probe = await probeAntigravityZeroStepConversation(id, adapterDependencies);
          } catch (error) {
            return {
              verdict: "unknown",
              terminal: false,
              reason: redactAbsolutePaths(`Antigravity zero-step 签名复核异常，可重试: ${String(error)}`),
            } as const;
          }
          if (probe.state === "zero_step") return inspection;
          const location = {
            category: "antigravity.zero_step_conversation",
            location: "conversation_summaries.db (conversation_id, step_count)",
          };
          if (probe.state === "unknown") {
            return {
              verdict: "unknown",
              terminal: probe.terminal,
              reason: probe.reason,
              locations: [location],
            } as const;
          }
          return {
            verdict: "unknown",
            terminal: true,
            reason:
              probe.state === "not_zero_step"
                ? "zero-step 签名已变化：会话已有正常步骤，拒绝按空壳清理"
                : "zero-step 摘要行不存在，拒绝按空壳清理",
            locations: [location],
          } as const;
        }
        if (target.reason === "brain_orphan") {
          const dir = path.join(root, "brain", id);
          try {
            const info = await lstat(dir);
            if (!info.isDirectory()) {
              return { verdict: "unknown", terminal: true, reason: "Antigravity brain 空壳路径不是目录", locations: [{ category: "antigravity.brain_orphan", location: `brain/${id}/` }] } as const;
            }
            return { verdict: "present", residues: [{ category: "antigravity.brain_orphan", location: `brain/${id}/` }] } as const;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { verdict: "clean" } as const;
            return { verdict: "unknown", terminal: true, reason: redactAbsolutePaths(`Antigravity brain 空壳不可读: ${String(error)}`) } as const;
          }
        }
        if (target.reason === "jetbox_tmp_orphan") {
          const file = path.join(root, `jetbox_summaries_proto.pb.${id}.tmp`);
          try {
            const info = await lstat(file);
            if (!info.isFile()) {
              return { verdict: "unknown", terminal: true, reason: "Antigravity jetbox 空壳不是普通文件", locations: [{ category: "antigravity.jetbox_tmp_orphan", location: `jetbox_summaries_proto.pb.<UUID>.tmp` }] } as const;
            }
            return { verdict: "present", residues: [{ category: "antigravity.jetbox_tmp_orphan", location: "jetbox_summaries_proto.pb.<UUID>.tmp" }] } as const;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { verdict: "clean" } as const;
            return { verdict: "unknown", terminal: true, reason: redactAbsolutePaths(`Antigravity jetbox 空壳不可读: ${String(error)}`) } as const;
          }
        }
        return { verdict: "unknown", terminal: true, reason: `不支持的 Antigravity 空壳类型: ${target.reason}` } as const;
      }
      const adapter = resolveEngineAdapter(target.provider, adapterDependencies);
      if (!adapter) {
        return { verdict: "unknown", terminal: true, reason: `Provider '${target.provider}' 缺少空壳核实适配器` } as const;
      }
      return adapter.inspect({ provider: target.provider, nativeSessionId: target.nativeSessionId, cwd: "" });
    },
    async purge(target: EphemeralCleanupTarget) {
      if (target.provider === "antigravity") {
        const id = target.nativeSessionId;
        if (target.reason === "zero_step_conversation") {
          // R86 blocking-2: reuse the formal Antigravity lifecycle adapter. Its
          // purge runs ONLY the official `agy conversations clean --yes <id>`
          // CLI (through the production-bound runCommand/launchResolver); the
          // engine owns commitGate and the fresh post-purge inspect.
          const lifecycle = getLifecycleAdapter("antigravity", adapterDependencies);
          if (!lifecycle) {
            return { refused: { reason: "Provider 'antigravity' 缺少官方生命周期适配器，拒绝 zero-step 清理" } };
          }
          const nativeTarget = { provider: "antigravity", nativeSessionId: id, cwd: "" };
          let current;
          try {
            current = await lifecycle.inspect(nativeTarget);
          } catch (error) {
            return { refused: { reason: redactAbsolutePaths(`Antigravity zero-step 清理前只读复核异常: ${String(error)}`) } };
          }
          if (current.verdict === "clean") return {};
          if (current.verdict === "unknown") return { refused: { reason: current.reason } };
          let probe: AntigravityZeroStepProbe;
          try {
            probe = await probeAntigravityZeroStepConversation(id, adapterDependencies);
          } catch (error) {
            return { refused: { reason: redactAbsolutePaths(`Antigravity zero-step 签名复核异常: ${String(error)}`) } };
          }
          if (probe.state !== "zero_step") {
            return {
              refused: {
                reason:
                  probe.state === "unknown"
                    ? probe.reason
                    : probe.state === "not_zero_step"
                      ? "zero-step 签名已变化：会话已有正常步骤，拒绝调用官方 CLI 清理"
                      : "zero-step 摘要行不存在，拒绝调用官方 CLI 清理",
              },
            };
          }
          // The real adapter validates the UUID + sandbox root, retries lock
          // failures with backoff and never treats CLI text as a verdict.
          return lifecycle.purge(nativeTarget);
        }
        if (target.reason === "brain_orphan") {
          const results: Array<{ id: string; status: "deleted" | "missing" | "failed"; error: string | null }> = [];
          await deleteBrainOrphanBatch([id], adapterDependencies, {
            onResult: (result) => {
              results.push(result);
            },
          });
          const outcome = results[0];
          if (!outcome) throw new Error("Antigravity brain 空壳清理没有返回结果");
          if (outcome.status === "failed") throw new Error(outcome.error ?? "Antigravity brain 空壳清理失败");
          return {};
        }
        if (target.reason === "jetbox_tmp_orphan") {
          // 232 final ruling: symmetric dedicated guarded export (never the
          // official conversation CLI, which must not touch a jetbox tmp file).
          await deleteJetboxTmpOrphan(id, adapterDependencies);
          return {};
        }
        return { refused: { reason: `不支持的 Antigravity 空壳类型: ${target.reason}` } };
      }
      const adapter = resolveEngineAdapter(target.provider, adapterDependencies);
      if (!adapter) return { refused: { reason: `Provider '${target.provider}' 缺少空壳清理适配器` } };
      return adapter.purge({ provider: target.provider, nativeSessionId: target.nativeSessionId, cwd: "" });
    },
  };
}
