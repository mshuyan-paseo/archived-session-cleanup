import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import {
  createPaseoApi,
  type PaseoAgent,
  type PaseoAgentListResult,
  type PaseoAgentRefetchResult,
  type PaseoApi,
} from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";

/** Public list-entry shape (derived; the SDK does not re-export the alias). */
type FetchAgentsEntry = PaseoAgentListResult["entries"][number];

import type { ArchivedAgentRecord } from "../cleanup";
import { getAdapter as registryGetAdapter } from "../adapters/registry";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import type { LedgerEntry, LedgerRecordInput, LedgerStore } from "../ledger/store";
import { readAgentRecords, resolvePaseoHome } from "../storage";
import { readLocalCredentialToken, resolveLocalDaemonAddress } from "../workspace-restore";

/** The slice of the plugin server context the guard needs. */
export interface GuardServer {
  addHook: PluginServerContext["addHook"];
}

export interface ObservationApi {
  api: PaseoApi;
  dispose(): Promise<void>;
}

export interface LifecycleGuardDependencies {
  ledger: LedgerStore;
  /** Long-lived local daemon API for background observation (injectable). */
  createObservationApi?: (signal: AbortSignal) => Promise<ObservationApi>;
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  readAgentRecords?: typeof readAgentRecords;
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  reconcileIntervalMs?: number;
  logger?: { warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

/**
 * M1 fail-closed status guard: ONLY explicitly `"idle"` or `"closed"` agents
 * may be auto-archived. `"running"`, `"initializing"`, `"error"` and any
 * unknown/null status are protected.
 */
export function isProtectedFromAutoArchiveStatus(status: string | null | undefined): boolean {
  return status !== "idle" && status !== "closed";
}

export interface AutoArchiveSafetyInput {
  agentId: string;
  /** Freshest confirmed status of the target itself (null = unverified). */
  status: string | null | undefined;
  entries: readonly LedgerEntry[];
  /** Runtime status table observed from the daemon list/updates. */
  agentStatuses: ReadonlyMap<string, string>;
}

export interface AutoArchiveSafetyDecision {
  safe: boolean;
  reason: string | null;
}

interface DescendantBlocker {
  agentId: string;
  status: string | null;
}

/**
 * Walk the full parentAgentId descendant tree through the ledger. Any
 * unarchived, undeleted descendant whose runtime status is protected
 * (running/initializing/error/unknown) blocks auto-archiving the root.
 * Archived/deleted descendants do not block, but their subtrees are still
 * traversed so a live grandchild under an archived child is still seen.
 */
function findProtectedDescendant(
  rootAgentId: string,
  entries: readonly LedgerEntry[],
  agentStatuses: ReadonlyMap<string, string>,
): DescendantBlocker | null {
  const childrenByParent = new Map<string, LedgerEntry[]>();
  for (const entry of entries) {
    if (!entry.parentAgentId) continue;
    const siblings = childrenByParent.get(entry.parentAgentId);
    if (siblings) siblings.push(entry);
    else childrenByParent.set(entry.parentAgentId, [entry]);
  }
  const visited = new Set<string>([rootAgentId]);
  const queue: string[] = [rootAgentId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child.agentId)) continue;
      visited.add(child.agentId);
      if (!child.archivedAt && !child.deletedAt) {
        const status = agentStatuses.get(child.agentId) ?? null;
        if (isProtectedFromAutoArchiveStatus(status)) {
          return { agentId: child.agentId, status };
        }
      }
      queue.push(child.agentId);
    }
  }
  return null;
}

/**
 * Unified auto-archive safety contract (P1 + M1 + P5 + descendant protection).
 * Shared by `workspace.archive.after`, `agent.archive.after` cascades and the
 * consistency repair's `orphanWorkspaceAgents` handler (injected via
 * `index.server.ts`). Fail-closed: an unverified status is never archived.
 */
export function evaluateAutoArchiveSafety(input: AutoArchiveSafetyInput): AutoArchiveSafetyDecision {
  if (isProtectedFromAutoArchiveStatus(input.status)) {
    return {
      safe: false,
      reason: `agent status "${input.status ?? "unknown"}" is protected from auto-archive`,
    };
  }
  const blocker = findProtectedDescendant(input.agentId, input.entries, input.agentStatuses);
  if (blocker) {
    return {
      safe: false,
      reason: `unarchived descendant ${blocker.agentId} has protected status "${blocker.status ?? "unknown"}"`,
    };
  }
  return { safe: true, reason: null };
}

/** Result of a guarded archive attempt; consumed by hooks and the reconciler. */
export type SafeArchiveOutcome =
  | { status: "archived" }
  | { status: "skipped"; reason: string };

/** Unarchived same-host children of an archived parent that need a fallback archive. */
export function selectOrphanChildren(
  entries: readonly LedgerEntry[],
  parentAgentId: string,
  localServerId: string | null,
): LedgerEntry[] {
  return entries.filter(
    (entry) =>
      entry.agentId !== parentAgentId &&
      entry.parentAgentId === parentAgentId &&
      !entry.archivedAt &&
      !entry.deletedAt &&
      (entry.parentServerId === null ||
        (localServerId !== null && entry.parentServerId === localServerId)),
  );
}

export function recordFromHookAgent(
  agent: PluginHookAgent,
  archivedAt: string | null,
): LedgerRecordInput {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    title: agent.title,
    archivedAt,
    parentAgentId: agent.parentAgentId,
    background: agent.background,
  };
}

export function recordFromSnapshot(agent: PaseoAgent): LedgerRecordInput {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId ?? null,
    title: agent.title ?? null,
    archivedAt: agent.archivedAt ?? null,
    persistence: agent.persistence ?? null,
    runtimeInfo: agent.runtimeInfo ?? null,
    labels: agent.labels ?? null,
    background: agent.background === true,
  };
}

function entryToRecord(entry: LedgerEntry): ArchivedAgentRecord {
  return {
    id: entry.agentId,
    provider: entry.provider,
    cwd: entry.cwd,
    workspaceId: entry.workspaceId,
    archivedAt: entry.archivedAt,
    persistence: entry.nativeSessionId
      ? { provider: entry.provider, sessionId: entry.nativeSessionId }
      : null,
  };
}

const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;

export interface LifecycleGuardHandle {
  /** Release every hook, subscription and timer the guard created. */
  dispose(): void;
  /**
   * Unified safe auto-archive for external callers (consistency repair).
   * Uses the public `PaseoAgentHandle.refresh()` contract, the fail-closed
   * status guard and the descendant protection — never a bare archive call.
   */
  archiveAgentSafely(paseo: PaseoApi, agentId: string): Promise<SafeArchiveOutcome>;
}

/**
 * Deterministic lifecycle invariant guard.
 *
 * Registers Paseo lifecycle hooks and runs a low-frequency background
 * reconciliation that ONLY calibrates the ledger from disk. The guard never
 * hard-deletes native sessions on a timer or in reaction to deletion events:
 * `agent_deleted`/`remove` merely mark the ledger entry `pending_retry` so the
 * user can preview and confirm residual cleanup in the audit panel. Workspace
 * restoration happens exclusively through the explicit unarchive RPC.
 */
export function startLifecycleGuard(
  server: GuardServer,
  dependencies: LifecycleGuardDependencies,
): LifecycleGuardHandle {
  const ledger = dependencies.ledger;
  const log = dependencies.logger ?? console;
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const now = () => (dependencies.now ? dependencies.now() : Date.now());
  const isoNow = () => new Date(now()).toISOString();
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);

  const abort = new AbortController();
  const hookRemovers: Array<() => void> = [];
  const subscriptionReleasers: Array<() => void> = [];
  const inFlightArchives = new Set<string>();
  const agentStatuses = new Map<string, string>();
  let observation: ObservationApi | null = null;
  let localServerId: string | null = null;
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  /**
   * Guarded archive shared by every automatic path.
   *
   * P1 fix: reads the live status through the public `PaseoAgentHandle`
   * contract — `await ref.refresh()` and `refreshed?.agent.status`. Minimal
   * stubs without `refresh` fall back to `ref.current()?.status` and the
   * observed in-memory status table. Fail-closed: when `refresh()` throws, or
   * no public channel can confirm a current status, the archive is refused.
   */
  async function archiveAgentSafely(paseo: PaseoApi, agentId: string): Promise<SafeArchiveOutcome> {
    if (disposed) return { status: "skipped", reason: "guard disposed" };
    if (inFlightArchives.has(agentId)) {
      return { status: "skipped", reason: "archive already in flight" };
    }
    inFlightArchives.add(agentId);
    try {
      const ref = paseo.agents.ref(agentId);
      let status: string | null = null;
      if (typeof ref.refresh === "function") {
        let refreshed: PaseoAgentRefetchResult | null;
        try {
          refreshed = await ref.refresh();
        } catch (error) {
          log.warn(
            "[lifecycle-guard] refresh failed; refusing auto-archive (fail-closed)",
            agentId,
            error,
          );
          return { status: "skipped", reason: "refresh failed; current status unverified" };
        }
        status = refreshed?.agent?.status ?? null;
        if (status == null) {
          status = ref.current?.()?.status ?? agentStatuses.get(agentId) ?? null;
        }
      } else {
        // Minimal handle without refresh(): public current() + memory fallback.
        status = ref.current?.()?.status ?? agentStatuses.get(agentId) ?? null;
      }
      if (status == null) {
        log.warn(
          "[lifecycle-guard] cannot confirm current status; refusing auto-archive (fail-closed)",
          agentId,
        );
        return { status: "skipped", reason: "current status unverified" };
      }
      agentStatuses.set(agentId, status);
      const decision = evaluateAutoArchiveSafety({
        agentId,
        status,
        entries: ledger.entries(),
        agentStatuses,
      });
      if (!decision.safe) {
        log.warn("[lifecycle-guard] skipping automatic archive", agentId, decision.reason);
        return { status: "skipped", reason: decision.reason ?? "unsafe" };
      }
      await ref.archive();
      return { status: "archived" };
    } finally {
      inFlightArchives.delete(agentId);
    }
  }

  /**
   * Deletion events NEVER hard-delete native sessions in the background.
   * With a ledger entry that is not already hard_deleted, record the deletion
   * mark and leave residual native cleanup to the user-confirmed audit repair.
   * A native session still shared with another live Paseo agent only gets the
   * deletion mark — never `pending_retry`, so it cannot enter the cleanup list.
   */
  async function handleAgentDeleted(agentId: string): Promise<void> {
    const entry = ledger.get(agentId);
    if (!entry || entry.nativeSyncState === "hard_deleted") return;
    if (
      entry.nativeSessionId &&
      ledger.isNativeSessionShared(entry.provider, entry.nativeSessionId, agentId)
    ) {
      await ledger.patch(agentId, { deletedAt: entry.deletedAt ?? isoNow() });
      return;
    }
    await ledger.patch(agentId, {
      deletedAt: entry.deletedAt ?? isoNow(),
      nativeSyncState: "pending_retry",
      lastError: null,
    });
  }

  async function processEntries(entries: readonly FetchAgentsEntry[]): Promise<void> {
    for (const entry of entries) {
      agentStatuses.set(entry.agent.id, entry.agent.status);
      await ledger.upsertFromRecord(recordFromSnapshot(entry.agent));
    }
  }

  /** Periodic calibration only: no native deletion, no deletedAt writes. */
  async function reconcile(): Promise<void> {
    if (disposed) return;
    try {
      await ledger.syncFromDisk();
    } catch (error) {
      log.warn("[lifecycle-guard] reconciliation failed", error);
    }
  }

  // --- Hook registrations -------------------------------------------------

  hookRemovers.push(
    server.addHook("agent.create.after", async ({ agent }) => {
      await ledger.upsertFromRecord(recordFromHookAgent(agent, null));
    }),
  );

  hookRemovers.push(
    server.addHook("agent.open.before", async ({ request }) => {
      const existing = ledger.get(request.agentId);
      await ledger.upsertFromRecord({
        id: request.agentId,
        provider: request.provider,
        cwd: request.cwd,
        workspaceId: request.workspaceId,
        title: request.title,
        archivedAt: existing?.archivedAt ?? null,
        labels: request.labels ?? null,
        background: request.background,
      });
      // Workspace restoration is an explicit human action (unarchive RPC);
      // opening an agent never rewrites workspace state here.
      return undefined;
    }),
  );

  hookRemovers.push(
    server.addHook("agent.turn.before", async ({ agent }) => {
      agentStatuses.set(agent.id, "running");
      const existing = ledger.get(agent.id);
      await ledger.upsertFromRecord(recordFromHookAgent(agent, existing?.archivedAt ?? null));
    }),
  );

  hookRemovers.push(
    server.addHook("workspace.archive.after", async ({ workspace }, context) => {
      const readRecords = dependencies.readAgentRecords ?? readAgentRecords;
      const records = await readRecords(paseoHome);
      const unarchived = records.filter(
        (record) => record.workspaceId === workspace.id && !record.archivedAt,
      );
      for (const record of unarchived) {
        try {
          await archiveAgentSafely(context.paseo, record.id);
        } catch (error) {
          log.warn("[lifecycle-guard] fallback agent archive failed", record.id, error);
        }
      }
      void ledger.syncFromDisk().catch(() => {});
    }),
  );

  hookRemovers.push(
    server.addHook("agent.archive.after", async ({ agent, archivedAt }, context) => {
      await ledger.upsertFromRecord(recordFromHookAgent(agent, archivedAt));
      let entry = ledger.get(agent.id);
      if (entry && !entry.nativeSessionId) {
        // Hook payloads carry no persistence; calibrate from disk once.
        await ledger.syncFromDisk();
        entry = ledger.get(agent.id);
      }
      const adapter = getAdapter(agent.provider);
      if (entry?.nativeSessionId && adapter) {
        if (adapter.capabilities.softArchive && adapter.archiveNative) {
          try {
            await adapter.archiveNative(
              { record: entryToRecord(entry), nativeSessionId: entry.nativeSessionId },
              { env: dependencies.env },
            );
            await ledger.patch(agent.id, { nativeSyncState: "soft_archived" });
          } catch (error) {
            log.warn("[lifecycle-guard] native archive sync failed", agent.id, error);
          }
        } else {
          // 1A providers keep native data recoverable; record the Paseo-only
          // archive marker so the audit can distinguish the states.
          await ledger.patch(agent.id, { nativeSyncState: "soft_archived" });
        }
      }
      // Fallback-archive same-host children the core may have detached,
      // through the same unified safety guard (never a bare archive).
      const children = selectOrphanChildren(ledger.entries(), agent.id, localServerId);
      for (const child of children) {
        try {
          await archiveAgentSafely(context.paseo, child.agentId);
        } catch (error) {
          log.warn("[lifecycle-guard] child fallback archive failed", child.agentId, error);
        }
      }
    }),
  );

  // --- Background observation ---------------------------------------------

  void (async () => {
    try {
      await ledger.load();
      const factory = dependencies.createObservationApi ?? createLocalObservationApi;
      observation = await factory(abort.signal);
      if (disposed) {
        await observation.dispose().catch(() => {});
        return;
      }
      const api = observation.api;
      try {
        const directory = await api.hosts.list();
        localServerId = directory.self.serverId;
      } catch {
        localServerId = null;
      }
      await ledger.syncFromDisk();

      const listed = await api.agents.list({
        filter: { includeArchived: true, includeBackground: true, includeInternal: true },
        subscribe: {},
      });
      subscriptionReleasers.push(() => void listed.subscription.release().catch(() => {}));
      await processEntries(listed.entries);
      listed.subscription.subscribe({
        snapshot: (snapshot) => {
          void processEntries(snapshot.entries).catch((error) =>
            log.warn("[lifecycle-guard] snapshot processing failed", error),
          );
        },
        update: (message) => {
          if (message.type === "agent_update") {
            if (message.payload.kind === "remove") {
              agentStatuses.delete(message.payload.agentId);
              void handleAgentDeleted(message.payload.agentId).catch((error) =>
                log.warn("[lifecycle-guard] deletion handling failed", error),
              );
            } else {
              agentStatuses.set(message.payload.agent.id, message.payload.agent.status);
              void ledger
                .upsertFromRecord(recordFromSnapshot(message.payload.agent))
                .catch(() => {});
            }
          } else if ((message as { type?: string }).type === "agent_deleted") {
            const agentId = (message as unknown as { payload: { agentId: string } }).payload
              .agentId;
            void handleAgentDeleted(agentId).catch(() => {});
          }
        },
      });

      // Defensive agent_deleted capture through the public event observation.
      const events = api.observeEvents(["status.server_info"], { signal: abort.signal });
      subscriptionReleasers.push(() => void events.release().catch(() => {}));
      events.subscribe({
        snapshot: () => {},
        update: (message) => {
          if ((message as { type?: string }).type === "agent_deleted") {
            const agentId = (message as unknown as { payload: { agentId: string } }).payload
              .agentId;
            void handleAgentDeleted(agentId).catch(() => {});
          }
        },
      });

      reconcileTimer = setInterval(
        () => void reconcile(),
        dependencies.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS,
      );
    } catch (error) {
      log.warn("[lifecycle-guard] background observation unavailable", error);
    }
  })();

  async function createLocalObservationApi(signal: AbortSignal): Promise<ObservationApi> {
    const address = resolveLocalDaemonAddress(paseoHome);
    const daemonClient = createHostClient(address, {
      clientId: "archived-session-cleanup-guard",
      clientType: "cli",
      localCredential: () => readLocalCredentialToken(paseoHome) ?? undefined,
      connectTimeoutMs: 5_000,
      reconnect: { enabled: true },
      suppressSendErrors: true,
    });
    const api = createPaseoApi(daemonClient, { signal });
    await daemonClient.connect();
    return {
      api,
      dispose: async () => {
        await api.dispose().catch(() => {});
        await daemonClient.close().catch(() => {});
      },
    };
  }

  return {
    archiveAgentSafely,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      abort.abort();
      for (const remove of hookRemovers) {
        try {
          remove();
        } catch {
          // already released
        }
      }
      for (const release of subscriptionReleasers) {
        try {
          release();
        } catch {
          // already released
        }
      }
      if (reconcileTimer) clearInterval(reconcileTimer);
      void observation?.dispose().catch(() => {});
    },
  };
}