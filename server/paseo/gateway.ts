/**
 * Single Paseo communication gateway (task G module 1).
 *
 * Converges the former four access channels (direct `.paseo/agents/*.json`
 * reads, forked `paseo` CLI subprocesses, two ad-hoc WebSocket clients and the
 * SDK) into one module:
 *
 *  - Read-only queries (`listAgents`, `reloadAgent`) go through the official
 *    `context.paseo: PaseoApi` provided by the plugin server context, with a
 *    complete pagination loop over `page: { limit, cursor }` /
 *    `pageInfo: { hasMore, nextCursor }`.
 *  - `deleteAgent` / `restoreWorkspace` fill a documented SDK gap: the
 *    high-level `PaseoApi` does not yet expose them, and `PluginServerContext`
 *    offers no long-lived `server.paseo` for background observation at startup.
 *    They share ONE managed local `DaemonClient` connection (lazy connect with
 *    concurrent-connect dedup, transport auto-reconnect, single client id
 *    "archived-session-cleanup-gateway"), released by `dispose()`.
 *  - `resolveWorkspaceStatuses` (W3, Paseo 0.21.3+) replaces the former
 *    read-only `projects/workspaces.json` projection: active membership comes
 *    from a fully paginated official `paseo.workspaces.list` (background
 *    workspaces included), and every remaining id is probed through the SAME
 *    managed connection's official `DaemonClient.listArchivedWorkspaces`.
 *    Fail-safe by construction: a failed active list marks ALL requested ids
 *    `unknown`, a failed per-id archive probe marks only that id `unknown` —
 *    neither is ever reported as `missing`.
 *  - `startObservation` reuses that same underlying client through
 *    `createPaseoApi(daemonClient)` to subscribe to the full agent list and
 *    `status.server_info`, dispatching snapshots, upserts and deletion events.
 *
 * `deleteAgent` resolves only after the daemon answered `agent_deleted`
 * (verified in @getpaseo/client 0.20.2 daemon-client-core.js), so callers never
 * need the former 3s/100ms disk-polling existence check.
 */

import {
  createPaseoApi,
  type PaseoAgent,
  type PaseoAgentListResult,
  type PaseoApi,
  type PaseoWorkspaceListResult,
} from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";

import { errorMessage } from "../adapters/util";
import type { ArchivedAgentPersistence, ArchivedAgentRuntimeInfo } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { resolvePaseoHome } from "../storage";
import { readLocalCredentialToken, resolveLocalDaemonAddress } from "./local-daemon";

/** Public SDK type derivation without importing internal entry points. */
export type GatewayDaemonClient = ReturnType<typeof createHostClient>;
type DaemonEventHandler = Parameters<GatewayDaemonClient["subscribe"]>[0];
export type GatewayDaemonEvent = Parameters<DaemonEventHandler>[0];

export type PaseoAgentStatus = PaseoAgent["status"];

/**
 * Official workspace membership classification (W3):
 *  - `active`   — present in the fully paginated `paseo.workspaces.list`;
 *  - `archived` — an exact `workspaceId` match in `listArchivedWorkspaces`;
 *  - `missing`  — the archive query SUCCEEDED and confirmed no such record;
 *  - `unknown`  — a query failed; never repairable, never reported as missing.
 */
export type WorkspaceMembershipStatus = "active" | "archived" | "missing" | "unknown";

export interface WorkspaceStatusResolution {
  /** One entry per requested (deduplicated) workspace id. */
  statuses: Map<string, WorkspaceMembershipStatus>;
  /** Fail-safe diagnostics for every degraded query; empty on full success. */
  warnings: string[];
}

/**
 * Unified agent record: every field `ArchivedAgentRecord` consumers need,
 * normalized to explicit nulls, plus the live runtime `status`.
 */
export interface PaseoAgentRecord {
  id: string;
  provider: string;
  cwd: string;
  workspaceId: string | null;
  title: string | null;
  archivedAt: string | null;
  persistence: ArchivedAgentPersistence | null;
  runtimeInfo: ArchivedAgentRuntimeInfo | null;
  labels: Record<string, string> | null;
  background: boolean;
  status: PaseoAgentStatus;
}

export function agentRecordFromSnapshot(agent: PaseoAgent): PaseoAgentRecord {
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
    status: agent.status,
  };
}

/** The one filter every full-agent query in this plugin uses. */
export const FULL_AGENT_FILTER = {
  includeArchived: true,
  includeBackground: true,
  includeInternal: false,
} as const;

const PAGE_LIMIT = 200;
/** Deterministic runaway guard: no legitimate daemon has 200k agents. */
const MAX_PAGES = 1000;

/**
 * P2-D: observation init failures (daemon temporarily unreachable at startup,
 * credential not yet written) retry with bounded exponential backoff instead of
 * dying permanently until the next plugin reload. Attempts and delay are capped.
 */
const OBSERVATION_MAX_INIT_ATTEMPTS = 5;
const OBSERVATION_INIT_BASE_DELAY_MS = 1_000;
const OBSERVATION_INIT_MAX_DELAY_MS = 30_000;

export interface GatewayObservationCallbacks {
  /** Full snapshot: initial connect, reconnect restore, or server_info resync. */
  onSnapshot(records: PaseoAgentRecord[]): void;
  /** One `agent_update` upsert with the freshest snapshot. */
  onUpdate(record: PaseoAgentRecord): void;
  /** `agent_deleted` or `agent_update(kind: "remove")`. */
  onDeleted(agentId: string): void;
  /** Observation setup/runtime failures (never thrown into the event loop). */
  onError?(error: unknown): void;
}

export interface GatewayClientConfig {
  clientId: string;
  clientType: "cli";
  localCredential: () => string | undefined;
  connectTimeoutMs: number;
  reconnect: { enabled: boolean };
  suppressSendErrors: boolean;
}

export type GatewayClientFactory = (
  address: string,
  config: GatewayClientConfig,
) => GatewayDaemonClient;

export type GatewayApiFactory = (client: GatewayDaemonClient, signal: AbortSignal) => PaseoApi;

export interface PaseoGatewayOptions {
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Injectable for unit tests; defaults to the public createHostClient. */
  createDaemonClient?: GatewayClientFactory;
  /** Injectable for unit tests; defaults to createPaseoApi on the same client. */
  createApi?: GatewayApiFactory;
  logger?: { warn: (...args: unknown[]) => void };
  /** P2-D: override the observation init retry bounds (tests use tiny delays). */
  observationRetry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number };
}

export interface PaseoGateway {
  /** Full paginated agent list through the official plugin-context API. */
  listAgents(paseo: PaseoApi): Promise<PaseoAgentRecord[]>;
  /**
   * Unarchive-capable reload through `ref.reload()`: the daemon's refresh path
   * clears the archived state and the returned snapshot is re-fetched fresh.
   */
  reloadAgent(paseo: PaseoApi, agentId: string): Promise<PaseoAgentRecord | null>;
  /** Managed-connection hard delete; resolves after the `agent_deleted` ack. */
  deleteAgent(agentId: string): Promise<void>;
  /**
   * Managed-connection workspace restore (explicit unarchive flow only).
   * Inspects the daemon's recovery state first: an already-active workspace
   * (`workspace_not_archived`) is a no-op success, any other unavailable
   * reason throws its daemon message, and only a `recoverable` workspace is
   * actually restored. A restore rejected because another caller restored the
   * same workspace concurrently is also treated as success.
   */
  restoreWorkspace(workspaceId: string): Promise<void>;
  /**
   * W3: official workspace membership check for the audit. Active ids come
   * from a complete pagination of `paseo.workspaces.list` (background included,
   * so a background workspace is never mistaken for missing); every other id
   * is probed via the managed connection's `listArchivedWorkspaces`
   * (`{ workspaceId, limit: 1, includeBackground: true }`, exact id match).
   * Never throws: a failed active list marks ALL ids `unknown` (with a
   * warning), a failed per-id probe marks only that id `unknown`.
   */
  resolveWorkspaceStatuses(
    paseo: PaseoApi,
    workspaceIds: readonly string[],
  ): Promise<WorkspaceStatusResolution>;
  /** Long-lived observation on the same managed connection; returns stop(). */
  startObservation(callbacks: GatewayObservationCallbacks): () => void;
  /**
   * Task K: a lazily-created PaseoApi on the SAME managed connection for
   * background (non-RPC) work such as the cross-host reclaim's hosts.list /
   * hosts.client calls. Reused across callers; released by dispose().
   */
  getBackgroundApi(): Promise<PaseoApi>;
  /** Release every subscription and close the managed connection. */
  dispose(): Promise<void>;
}

export function createPaseoGateway(options: PaseoGatewayOptions = {}): PaseoGateway {
  const log = options.logger ?? console;
  const paseoHome = options.paseoHome ?? resolvePaseoHome(options.env);
  const clientFactory: GatewayClientFactory =
    options.createDaemonClient ?? ((address, config) => createHostClient(address, config));
  const apiFactory: GatewayApiFactory =
    options.createApi ?? ((client, signal) => createPaseoApi(client, { signal }));
  const retryMaxAttempts = options.observationRetry?.maxAttempts ?? OBSERVATION_MAX_INIT_ATTEMPTS;
  const retryBaseDelayMs = options.observationRetry?.baseDelayMs ?? OBSERVATION_INIT_BASE_DELAY_MS;
  const retryMaxDelayMs = options.observationRetry?.maxDelayMs ?? OBSERVATION_INIT_MAX_DELAY_MS;

  let client: GatewayDaemonClient | null = null;
  let connectPromise: Promise<GatewayDaemonClient> | null = null;
  let disposed = false;
  const observationStops = new Set<() => void>();
  let backgroundApi: PaseoApi | null = null;
  let backgroundAbort: AbortController | null = null;

  /** Lazy connect with concurrent-connect dedup; reconnects after drops. */
  async function ensureClient(): Promise<GatewayDaemonClient> {
    if (disposed) throw new Error("Paseo gateway is disposed");
    if (client && client.isConnected) return client;
    if (!connectPromise) {
      if (!client) {
        const address = resolveLocalDaemonAddress(paseoHome);
        client = clientFactory(address, {
          clientId: "archived-session-cleanup-gateway",
          clientType: "cli",
          localCredential: () => readLocalCredentialToken(paseoHome) ?? undefined,
          connectTimeoutMs: 5_000,
          reconnect: { enabled: true },
          suppressSendErrors: true,
        });
      }
      const instance = client;
      connectPromise = instance
        .connect()
        .then(() => instance)
        .catch((error) => {
          // Connect failed: release the stale instance so the NEXT attempt
          // re-runs resolveLocalDaemonAddress / clientFactory and picks up an
          // updated paseo.pid / local-credential (daemon restart may change
          // the port or credential). Never stay stuck on a failed instance.
          if (client === instance) client = null;
          void instance.close().catch(() => {});
          throw error;
        })
        .finally(() => {
          connectPromise = null;
        });
    }
    const pending = connectPromise;
    const instance = await pending;
    // P2-D: if dispose ran while this connect was in flight, fail closed.
    // dispose awaits the same pending connect and owns closing the instance.
    if (disposed) throw new Error("Paseo gateway is disposed");
    return instance;
  }

  async function listAgents(paseo: PaseoApi): Promise<PaseoAgentRecord[]> {
    const records: PaseoAgentRecord[] = [];
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      const result: PaseoAgentListResult = await paseo.agents.list({
        filter: { ...FULL_AGENT_FILTER },
        page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of result.entries) records.push(agentRecordFromSnapshot(entry.agent));
      if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) return records;
      if (result.pageInfo.nextCursor === cursor) {
        throw new Error("Paseo agent list pagination stalled: repeated nextCursor");
      }
      cursor = result.pageInfo.nextCursor;
    }
    throw new Error(`Paseo agent list pagination exceeded ${MAX_PAGES} pages`);
  }

  async function reloadAgent(
    paseo: PaseoApi,
    agentId: string,
  ): Promise<PaseoAgentRecord | null> {
    const ref = paseo.agents.ref(assertSafeId(agentId, "Paseo agent"));
    const result = await ref.reload();
    return result?.agent ? agentRecordFromSnapshot(result.agent) : null;
  }

  /**
   * Complete active-workspace id set through the official plugin-context API.
   * `includeBackground: true` (top level AND filter) keeps background
   * workspaces in the membership set; the same pagination guards as
   * `listAgents` apply (stalled cursor / runaway page count throw).
   */
  async function listActiveWorkspaceIds(paseo: PaseoApi): Promise<Set<string>> {
    const ids = new Set<string>();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      const result: PaseoWorkspaceListResult = await paseo.workspaces.list({
        includeBackground: true,
        filter: { includeBackground: true, includeInternal: false },
        page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      });
      for (const workspace of result.entries) ids.add(workspace.id);
      if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) return ids;
      if (result.pageInfo.nextCursor === cursor) {
        throw new Error("Paseo workspace list pagination stalled: repeated nextCursor");
      }
      cursor = result.pageInfo.nextCursor;
    }
    throw new Error(`Paseo workspace list pagination exceeded ${MAX_PAGES} pages`);
  }

  async function resolveWorkspaceStatuses(
    paseo: PaseoApi,
    workspaceIds: readonly string[],
  ): Promise<WorkspaceStatusResolution> {
    const uniqueIds = [...new Set(workspaceIds)];
    const statuses = new Map<string, WorkspaceMembershipStatus>();
    const warnings: string[] = [];
    if (uniqueIds.length === 0) return { statuses, warnings };

    // Fail-safe gate: without a COMPLETE active list, membership cannot be
    // verified — no id may be classified (least of all as `missing`).
    let activeWorkspaceIds: Set<string>;
    try {
      activeWorkspaceIds = await listActiveWorkspaceIds(paseo);
    } catch (error) {
      warnings.push(
        `workspace list failed: ${errorMessage(error, "unknown error")}; workspace membership cannot be verified (fail-safe: no session marked workspace_missing)`,
      );
      for (const id of uniqueIds) statuses.set(id, "unknown");
      return { statuses, warnings };
    }

    for (const id of uniqueIds) {
      if (activeWorkspaceIds.has(id)) {
        statuses.set(id, "active");
        continue;
      }
      try {
        assertSafeId(id, "Paseo workspace");
        const daemon = await ensureClient();
        const result = await daemon.listArchivedWorkspaces({
          workspaceId: id,
          limit: 1,
          includeBackground: true,
        });
        // Exact id match only: a fuzzy/partial response must never pass as
        // this workspace's archive record.
        const archived = result.workspaces.some((workspace) => workspace.workspaceId === id);
        statuses.set(id, archived ? "archived" : "missing");
      } catch (error) {
        // RPC failure is UNKNOWN, never missing: the audit must not offer a
        // repair for a workspace whose state could not be verified.
        statuses.set(id, "unknown");
        warnings.push(
          `archived workspace query failed for ${id}: ${errorMessage(error, "unknown error")}; membership unknown (not repairable)`,
        );
      }
    }
    return { statuses, warnings };
  }

  async function deleteAgent(agentId: string): Promise<void> {
    const id = assertSafeId(agentId, "Paseo agent");
    const daemon = await ensureClient();
    // The SDK resolves only after the daemon finished close+persist+delete and
    // answered `agent_deleted` — no disk polling needed.
    await daemon.deleteAgent(id);
  }

  async function restoreWorkspace(workspaceId: string): Promise<void> {
    const id = assertSafeId(workspaceId, "Paseo workspace");
    const daemon = await ensureClient();
    // Inspect BEFORE restoring: the daemon's `restoreWorkspace` throws for
    // every `unavailable` state, including a workspace that is already active
    // (restored by an earlier item of the same batch, or never archived at
    // all). An active workspace needs no restore, so that one state is a
    // no-op success; every other unavailable reason stays fail-closed.
    const state = await daemon.inspectWorkspaceRecovery(id);
    if (state.kind === "unavailable") {
      if (state.reason === "workspace_not_archived") return;
      throw new Error(state.message || `Workspace ${id} is unavailable (${state.reason})`);
    }
    if (state.kind === "recoverable") {
      try {
        await daemon.restoreWorkspace(id);
      } catch (error) {
        // Concurrent-restore race: another caller may have restored this very
        // workspace between the inspect and the restore. Re-inspect and treat
        // ONLY the confirmed not-archived state as success; a re-inspect that
        // fails or reports anything else rethrows the original error untouched.
        const after = await daemon.inspectWorkspaceRecovery(id).catch(() => null);
        if (after?.kind === "unavailable" && after.reason === "workspace_not_archived") return;
        throw error;
      }
    }
  }

  /** Merge the remaining pages after a (possibly partial) first page. */
  async function collectRemainingPages(
    api: PaseoApi,
    first: PaseoAgentListResult,
    into: PaseoAgentRecord[],
  ): Promise<void> {
    let pageInfo = first.pageInfo;
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      if (!pageInfo.hasMore || !pageInfo.nextCursor) return;
      const next = await api.agents.list({
        filter: { ...FULL_AGENT_FILTER },
        page: { limit: PAGE_LIMIT, cursor: pageInfo.nextCursor },
      });
      for (const entry of next.entries) into.push(agentRecordFromSnapshot(entry.agent));
      if (next.pageInfo.nextCursor === pageInfo.nextCursor) {
        // P2-D: a stalled cursor truncates the snapshot. Surface it (aligned
        // with listAgents, which throws) instead of silently dropping pages;
        // layers 2/3 still backstop shared-session safety at delete time.
        log.warn(
          "[archived-session-cleanup] observation pagination stalled: repeated nextCursor; snapshot may be incomplete",
        );
        return;
      }
      pageInfo = next.pageInfo;
    }
  }

  function startObservation(callbacks: GatewayObservationCallbacks): () => void {
    let stopped = false;
    const abort = new AbortController();
    const releasers: Array<() => void> = [];
    let observationApi: PaseoApi | null = null;
    let resyncInFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let initAttempt = 0;

    const emitSnapshot = async (api: PaseoApi, first: PaseoAgentListResult): Promise<void> => {
      const records = first.entries.map((entry) => agentRecordFromSnapshot(entry.agent));
      await collectRemainingPages(api, first, records);
      if (!stopped) callbacks.onSnapshot(records);
    };

    const resync = (api: PaseoApi): void => {
      if (stopped || resyncInFlight) return;
      resyncInFlight = true;
      void (async () => {
        try {
          const first = await api.agents.list({ filter: { ...FULL_AGENT_FILTER } });
          await emitSnapshot(api, first);
        } catch (error) {
          if (!stopped) callbacks.onError?.(error);
        } finally {
          resyncInFlight = false;
        }
      })();
    };

    // Release any partially-built observation before a retry or give-up so a
    // failed attempt never leaks an api instance or subscription.
    const cleanupPartial = (): void => {
      for (const release of releasers) {
        try {
          release();
        } catch {
          // already released
        }
      }
      releasers.length = 0;
      if (observationApi) {
        void observationApi.dispose().catch(() => {});
        observationApi = null;
      }
    };

    const setup = async (): Promise<void> => {
      const daemon = await ensureClient();
      if (stopped) return;
      const api = apiFactory(daemon, abort.signal);
      if (stopped) {
        void api.dispose().catch(() => {});
        return;
      }
      observationApi = api;

      const listed = await api.agents.list({
        filter: { ...FULL_AGENT_FILTER },
        subscribe: {},
      });
      if (stopped) {
        await listed.subscription.release().catch(() => {});
        return;
      }
      releasers.push(() => void listed.subscription.release().catch(() => {}));
      await emitSnapshot(api, listed);

      listed.subscription.subscribe({
        snapshot: (snapshot) => {
          // Reconnect restore: a fresh (possibly partial) full snapshot.
          void emitSnapshot(api, snapshot).catch((error) => {
            if (!stopped) callbacks.onError?.(error);
          });
        },
        update: (message) => {
          if (stopped || message.type !== "agent_update") return;
          if (message.payload.kind === "remove") {
            callbacks.onDeleted(message.payload.agentId);
          } else {
            callbacks.onUpdate(agentRecordFromSnapshot(message.payload.agent));
          }
        },
      });

      // `agent_deleted` is delivered on the driver's normalized event stream.
      releasers.push(
        daemon.subscribe((event) => {
          if (!stopped && event.type === "agent_deleted") callbacks.onDeleted(event.agentId);
        }),
      );

      // server_info observation: after a daemon (re)start, resync the full
      // snapshot so the in-memory index converges even if events were missed.
      const events = api.observeEvents(["status.server_info"], { signal: abort.signal });
      releasers.push(() => void events.release().catch(() => {}));
      events.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (
            message.type === "status" &&
            (message.payload as { status?: string }).status === "server_info"
          ) {
            resync(api);
          }
        },
      });
    };

    // P2-D: bounded exponential backoff. A transient startup failure (daemon
    // not yet listening, credential not yet written) recovers automatically
    // instead of leaving observation dead until the next plugin reload.
    const runAttempt = async (): Promise<void> => {
      initAttempt += 1;
      try {
        await setup();
      } catch (error) {
        if (stopped) return;
        cleanupPartial();
        callbacks.onError?.(error);
        if (initAttempt >= retryMaxAttempts) {
          log.warn(
            `[archived-session-cleanup] gateway observation init failed after ${initAttempt} attempts; giving up until reload`,
            error,
          );
          return;
        }
        const delay = Math.min(retryBaseDelayMs * 2 ** (initAttempt - 1), retryMaxDelayMs);
        log.warn(
          `[archived-session-cleanup] gateway observation unavailable (attempt ${initAttempt}/${retryMaxAttempts}); retrying in ${delay}ms`,
          error,
        );
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void runAttempt();
        }, delay);
      }
    };

    void runAttempt();

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      abort.abort();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      for (const release of releasers) {
        try {
          release();
        } catch {
          // already released
        }
      }
      releasers.length = 0;
      if (observationApi) {
        void observationApi.dispose().catch(() => {});
        observationApi = null;
      }
      observationStops.delete(stop);
    };
    observationStops.add(stop);
    return stop;
  }

  async function getBackgroundApi(): Promise<PaseoApi> {
    if (disposed) throw new Error("Paseo gateway is disposed");
    const daemon = await ensureClient();
    if (!backgroundApi) {
      backgroundAbort = new AbortController();
      backgroundApi = apiFactory(daemon, backgroundAbort.signal);
    }
    return backgroundApi;
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    for (const stop of [...observationStops]) stop();
    if (backgroundApi) {
      backgroundAbort?.abort();
      const api = backgroundApi;
      backgroundApi = null;
      backgroundAbort = null;
      await api.dispose().catch(() => {});
    }
    const pending = connectPromise;
    const instance = client;
    client = null;
    connectPromise = null;
    // P2-D: await any in-flight connect so its resulting instance is closed
    // here too, instead of leaking a connection that resolves after dispose.
    if (pending) await pending.catch(() => {});
    if (instance) await instance.close().catch(() => {});
  }

  return {
    listAgents,
    reloadAgent,
    resolveWorkspaceStatuses,
    deleteAgent,
    restoreWorkspace,
    startObservation,
    getBackgroundApi,
    dispose,
  };
}
