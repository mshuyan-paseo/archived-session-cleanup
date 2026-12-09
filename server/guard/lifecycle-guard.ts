import type { PluginHookAgent, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { createPaseoApi, type PaseoAgent, type PaseoAgentListResult, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";

/** Public list-entry shape (derived; the SDK does not re-export the alias). */
type FetchAgentsEntry = PaseoAgentListResult["entries"][number];

import type { ArchivedAgentRecord } from "../cleanup";
import { getAdapter as registryGetAdapter } from "../adapters/registry";
import type { ProviderLifecycleAdapter } from "../adapters/types";
import { errorMessage } from "../adapters/util";
import type { LedgerEntry, LedgerRecordInput, LedgerStore } from "../ledger/store";
import { readAgentRecords, resolvePaseoHome } from "../storage";
import {
  readLocalCredentialToken,
  resolveLocalDaemonAddress,
  restorePaseoWorkspace,
} from "../workspace-restore";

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
  restoreWorkspace?: (workspaceId: string) => Promise<void>;
  getAdapter?: (provider: string) => ProviderLifecycleAdapter | null;
  readAgentRecords?: typeof readAgentRecords;
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  reconcileIntervalMs?: number;
  /** Exponential backoff delays for native deletion retries (max 3 retries). */
  retryDelaysMs?: readonly number[];
  /** Auto-clean strictly-identified Devin title-generation shells. Default true. */
  autoCleanDevinEphemeral?: boolean;
  logger?: { warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

export function isRunningAgentStatus(status: string | null | undefined): boolean {
  return status === "running" || status === "initializing";
}

export type WorkspaceCreateBeforeRequest = PluginHookRequests["workspace.create.before"];

/**
 * Hidden "black hole" workspaces are corrected at creation: `background: true`
 * becomes `false` unless the caller explicitly whitelists it through metadata.
 */
export function correctBackgroundWorkspaceRequest(
  request: WorkspaceCreateBeforeRequest,
): WorkspaceCreateBeforeRequest | undefined {
  if (request.background !== true) return undefined;
  if (request.metadata?.allowBackgroundWorkspace === true) return undefined;
  return { ...request, background: false };
}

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

const DEFAULT_RETRY_DELAYS_MS = [5_000, 15_000, 60_000] as const;
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;

/**
 * Deterministic lifecycle invariant guard.
 *
 * Registers Paseo lifecycle hooks and runs a low-frequency background
 * reconciliation so Paseo records, provider-native sessions and workspaces
 * stay consistent across archive/delete/restore flows. Returns a dispose
 * function that releases every hook, subscription and timer it created.
 */
export function startLifecycleGuard(
  server: GuardServer,
  dependencies: LifecycleGuardDependencies,
): () => void {
  const ledger = dependencies.ledger;
  const log = dependencies.logger ?? console;
  const getAdapter = dependencies.getAdapter ?? registryGetAdapter;
  const retryDelays = dependencies.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const now = () => (dependencies.now ? dependencies.now() : Date.now());
  const isoNow = () => new Date(now()).toISOString();
  const paseoHome = dependencies.paseoHome ?? resolvePaseoHome(dependencies.env);

  const abort = new AbortController();
  const hookRemovers: Array<() => void> = [];
  const subscriptionReleasers: Array<() => void> = [];
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightRestores = new Set<string>();
  const inFlightArchives = new Set<string>();
  const inFlightDeletions = new Set<string>();
  const agentStatuses = new Map<string, string>();
  let observation: ObservationApi | null = null;
  let localServerId: string | null = null;
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const restoreWorkspace =
    dependencies.restoreWorkspace ??
    ((workspaceId: string) => restorePaseoWorkspace(workspaceId, { home: paseoHome }));

  function triggerWorkspaceRestore(workspaceId: string): void {
    if (inFlightRestores.has(workspaceId)) return;
    inFlightRestores.add(workspaceId);
    void restoreWorkspace(workspaceId)
      .catch((error) => log.warn("[lifecycle-guard] workspace restore failed", workspaceId, error))
      .finally(() => inFlightRestores.delete(workspaceId));
  }

  function maybeRestoreArchivedWorkspace(workspaceId: string | null | undefined): void {
    if (!workspaceId) return;
    const workspace = ledger.getWorkspace(workspaceId);
    if (workspace?.archivedAt) triggerWorkspaceRestore(workspaceId);
  }

  async function archiveAgentVia(
    paseo: PaseoApi,
    agentId: string,
  ): Promise<void> {
    if (inFlightArchives.has(agentId)) return;
    if (isRunningAgentStatus(agentStatuses.get(agentId))) {
      log.warn("[lifecycle-guard] skipping automatic archive of running agent", agentId);
      return;
    }
    inFlightArchives.add(agentId);
    try {
      const ref = paseo.agents.ref(agentId) as {
        archive: () => Promise<unknown>;
        get?: () => Promise<{ status?: string } | null>;
      };
      if (typeof ref.get === "function") {
        const live = await ref.get().catch(() => null);
        if (live?.status) agentStatuses.set(agentId, live.status);
        if (isRunningAgentStatus(live?.status)) {
          log.warn("[lifecycle-guard] skipping automatic archive of running agent", agentId);
          return;
        }
      }
      await ref.archive();
    } finally {
      inFlightArchives.delete(agentId);
    }
  }

  async function attemptNativeDeletion(entry: LedgerEntry, attempt: number): Promise<void> {
    if (disposed || inFlightDeletions.has(entry.agentId)) return;
    // Re-read authoritative state: a concurrent path (RPC cleanup callback or
    // another event) may already have completed this deletion.
    const fresh = ledger.get(entry.agentId);
    if (!fresh || fresh.nativeSyncState === "hard_deleted") return;
    const adapter = getAdapter(entry.provider);
    if (!adapter || !adapter.capabilities.hardDelete || !entry.nativeSessionId) return;
    inFlightDeletions.add(entry.agentId);
    try {
      const result = await adapter.deleteNative(
        { record: entryToRecord(entry), nativeSessionId: entry.nativeSessionId },
        { env: dependencies.env },
      );
      if (result === "unsupported") {
        await ledger.patch(entry.agentId, {
          nativeSyncState: "hard_deleted",
          lastError: "provider deletion unsupported",
        });
      } else {
        await ledger.patch(entry.agentId, {
          nativeSyncState: "hard_deleted",
          deletedAt: entry.deletedAt ?? isoNow(),
          lastError: null,
        });
      }
      retryTimers.delete(entry.agentId);
    } catch (error) {
      const nextAttempt = attempt + 1;
      const willRetry = nextAttempt <= retryDelays.length && !disposed;
      await ledger.patch(entry.agentId, {
        nativeSyncState: "pending_retry",
        // retryCount tracks performed retries; the final failure keeps the
        // cap (3) instead of counting the exhausted schedule slot.
        retryCount: willRetry ? nextAttempt : attempt,
        lastError: errorMessage(error, "Native deletion failed"),
      });
      if (willRetry) {
        const timer = setTimeout(() => {
          retryTimers.delete(entry.agentId);
          const latest = ledger.get(entry.agentId);
          if (latest) void attemptNativeDeletion(latest, nextAttempt);
        }, retryDelays[nextAttempt - 1]);
        retryTimers.set(entry.agentId, timer);
      }
    } finally {
      inFlightDeletions.delete(entry.agentId);
    }
  }

  async function handleAgentDeleted(agentId: string): Promise<void> {
    const entry = ledger.get(agentId);
    // Safety invariant: sessions without a ledger entry are external tool
    // sessions and never become deletion targets. Already-deleted entries and
    // in-flight deletions are ignored so repeated agent_deleted signals (e.g.
    // after an RPC cleanup) never delete the native session twice.
    if (!entry || entry.nativeSyncState === "hard_deleted" || inFlightDeletions.has(agentId)) {
      return;
    }
    if (!entry.deletedAt) await ledger.patch(agentId, { deletedAt: isoNow() });
    if (!entry.nativeSessionId) return;
    if (ledger.isNativeSessionShared(entry.provider, entry.nativeSessionId, agentId)) return;
    await attemptNativeDeletion({ ...entry, deletedAt: entry.deletedAt ?? isoNow() }, 0);
  }

  async function processEntries(entries: readonly FetchAgentsEntry[]): Promise<void> {
    for (const entry of entries) {
      agentStatuses.set(entry.agent.id, entry.agent.status);
      await ledger.upsertFromRecord(recordFromSnapshot(entry.agent));
    }
  }

  async function reconcile(): Promise<void> {
    if (disposed) return;
    try {
      await ledger.syncFromDisk();
      for (const entry of ledger.entries()) {
        if (
          entry.deletedAt &&
          entry.nativeSyncState !== "hard_deleted" &&
          entry.nativeSessionId &&
          !retryTimers.has(entry.agentId) &&
          !inFlightDeletions.has(entry.agentId) &&
          // Exhausted retries stay pending for the audit/repair engine; the
          // reconciler must not restart them on every tick.
          !(entry.nativeSyncState === "pending_retry" && entry.retryCount >= retryDelays.length)
        ) {
          if (ledger.isNativeSessionShared(entry.provider, entry.nativeSessionId, entry.agentId)) {
            continue;
          }
          void attemptNativeDeletion(
            entry,
            entry.nativeSyncState === "pending_retry" ? entry.retryCount : 0,
          );
        }
      }
      if (dependencies.autoCleanDevinEphemeral !== false) {
        await cleanDevinEphemeralShells();
      }
    } catch (error) {
      log.warn("[lifecycle-guard] reconciliation failed", error);
    }
  }

  async function cleanDevinEphemeralShells(): Promise<void> {
    const devin = getAdapter("devin");
    if (!devin?.scanEphemeralOrphans || !devin.capabilities.detectEphemeral) return;
    const items = await devin.scanEphemeralOrphans({
      activeNativeSessionIds: ledger.activeNativeSessionIds(),
      env: dependencies.env,
    });
    for (const item of items) {
      try {
        await devin.deleteNative(
          {
            record: {
              id: `ephemeral-${item.nativeSessionId}`,
              provider: item.provider,
              cwd: paseoHome,
              archivedAt: null,
              persistence: { provider: item.provider, sessionId: item.nativeSessionId },
            },
            nativeSessionId: item.nativeSessionId,
          },
          { env: dependencies.env },
        );
      } catch (error) {
        log.warn("[lifecycle-guard] devin ephemeral cleanup failed", item.nativeSessionId, error);
      }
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
      // Island revival: the workspace is archived while an agent opens.
      // Restore asynchronously with a dedup lock; never await writes here.
      maybeRestoreArchivedWorkspace(request.workspaceId);
      return undefined;
    }),
  );

  hookRemovers.push(
    server.addHook("agent.turn.before", async ({ agent }) => {
      agentStatuses.set(agent.id, "running");
      const existing = ledger.get(agent.id);
      await ledger.upsertFromRecord(recordFromHookAgent(agent, existing?.archivedAt ?? null));
      maybeRestoreArchivedWorkspace(agent.workspaceId);
    }),
  );

  hookRemovers.push(
    server.addHook("workspace.create.before", async ({ request }) => {
      return correctBackgroundWorkspaceRequest(request);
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
          await archiveAgentVia(context.paseo, record.id);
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
      // Fallback-archive same-host children the core may have detached.
      const children = selectOrphanChildren(ledger.entries(), agent.id, localServerId);
      for (const child of children) {
        try {
          await archiveAgentVia(context.paseo, child.agentId);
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

      // Recover deletion retries that survived a plugin restart.
      for (const entry of ledger.entries()) {
        if (
          entry.nativeSyncState === "pending_retry" &&
          entry.deletedAt &&
          entry.retryCount < retryDelays.length
        ) {
          const attempt = entry.retryCount;
          const timer = setTimeout(() => {
            retryTimers.delete(entry.agentId);
            const fresh = ledger.get(entry.agentId);
            if (fresh) void attemptNativeDeletion(fresh, attempt);
          }, retryDelays[attempt]);
          retryTimers.set(entry.agentId, timer);
        }
      }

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

  return () => {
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
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    if (reconcileTimer) clearInterval(reconcileTimer);
    void observation?.dispose().catch(() => {});
  };
}