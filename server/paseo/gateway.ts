/**
 * Single Paseo communication gateway (task G module 1).
 *
 * Converges the former four access channels (direct `.paseo/agents/*.json`
 * reads, forked `paseo` CLI subprocesses, two ad-hoc WebSocket clients and the
 * SDK) into one module:
 *
 *  - Read-only queries use a complete pagination loop over
 *    `page: { limit, cursor }` / `pageInfo: { hasMore, nextCursor }`.
 *    Dispatch 100-A G1-05: the integrity-critical LOCAL full lists
 *    (`listLocalAgents` and the active-workspace list inside
 *    `resolveWorkspaceStatuses`) route through the SAME opted-in managed
 *    connection (`createPaseoApi(leanClient)`), so observation, re-check and
 *    cleanup see one consistent world. `listAgents(api)` remains the generic
 *    paginator for a GIVEN API — the cross-host modules use it with the
 *    remote `hosts.client` API (whose capabilities the remote host controls;
 *    projectless entries stay an upstream boundary there, documented in
 *    OVERVIEW.md). The host-provided `PaseoApi` (`context.paseo` /
 *    `server.paseo`) is retained for RPC work (config / hosts / archive
 *    repair), but on Paseo 0.23.x its plugin service client does NOT
 *    advertise `projectless_workspaces`: the host therefore filters
 *    projectless agents/workspaces from its lists and archive queries AND
 *    from exact-id `fetch_agent` (a `refresh()` through that API returns
 *    `null` for a projectless agent). R218/R223/R237: RPC `context.paseo` is
 *    caller-scoped and only valid inside that handler; background tasks use
 *    the long-lived `server.paseo` resolved once in `index.server.ts`. The
 *    integrity-critical local reads (`listLocalAgents`, `refreshLocalAgent`)
 *    and observation therefore stay on the opted-in managed connection below
 *    instead of moving to `server.paseo`;
 *    that upstream capability gap is documented in OVERVIEW.md with the
 *    re-evaluation condition for retiring this connection.
 *  - `deleteAgent` uses ONE managed local lean host client
 *    (`createLeanHostClient` from `@getpaseo/client/node/lean`; lazy connect
 *    with concurrent-connect dedup, transport auto-reconnect, single client id
 *    "archived-session-cleanup-gateway"), released by `dispose()`. The lean
 *    client parses protocol envelopes instead of loading the full AOT/Zod
 *    validator up front: lower cold-start memory, and responses that carry
 *    `projectId: null` (projectless workspaces, introduced in 0.22.0 and
 *    gated by the client capability opt-in `projectless_workspaces`; this
 *    managed connection advertises it, e.g. for
 *    `workspace.archive.list.response`) are not rejected by strict schema
 *    validation. The plugin-context connection does not declare the capability
 *    (the host only grants it archiveWarnings), which is exactly why the
 *    integrity-critical local reads above must use the opted-in connection.
 *    Since v0.6.3 (#13415) the managed connection prefers the
 *    daemon's private `ownerEndpoint` IPC (owner pre-admission: no hello
 *    credential) and re-resolves `paseo.pid` on every connect/reconnect attempt
 *    via a custom public transportFactory, so a Windows daemon restart's new
 *    random pipe name is always picked up; a stale ownerEndpoint falls back
 *    once to the validated local listen. Paseo 0.22.0+ daemons no longer write a
 *    local credential file, so the plugin never reads one and connects with an
 *    auth-free hello on both tracks. Paseo 0.23.0's `PaseoApi` now exposes
 *    `agents.ref(id).delete()`, but that handle rides the plugin service
 *    client, which lacks `projectless_workspaces`; hard deletion stays on
 *    this same opted-in managed connection so observation, re-check and
 *    delete share one consistent world. `DaemonClientCore` exposes the same public surface as
 *    `DaemonClient` (connect/close/subscribe/deleteAgent/listArchivedWorkspaces),
 *    so disconnect/reconnect behavior and the derived `GatewayDaemonClient` /
 *    `GatewayDaemonEvent` types are unchanged. Background work that needs a
 *    `PaseoApi` (the cross-host reclaimer's hosts.list / hosts.client,
 *    operation-manager audit/repair/cleanup tasks) uses the long-lived service
 *    API resolved once in `contribute()` — the required 0.23.0 `server.paseo`
 *    (the 0.22.4 legacy-capture fallback was removed in R223) — never a
 *    stored RPC/hook `context.paseo`.
 *  - `resolveWorkspaceStatuses` (W3, Paseo 0.21.3+) replaces the former
 *    read-only `projects/workspaces.json` projection: active membership comes
 *    from a fully paginated official `paseo.workspaces.list` (background
 *    workspaces included), and every remaining id is probed through the SAME
 *    managed connection's official `DaemonClient.listArchivedWorkspaces`.
 *    Fail-safe by construction: a failed active list marks ALL requested ids
 *    `unknown`, a failed per-id archive probe marks only that id `unknown` —
 *    neither is ever reported as `missing`. This `unknown` degradation is
 *    kept as defense in depth for any host where an official query is
 *    unavailable or fails. `requirements.paseo` is `>=0.23.0` (R223 aligned
 *    with the real 0.23.0 host SDK); the official workspace
 *    queries the real workspace-orphan audit relies on exist since 0.21.3.
 *  - `startObservation` reuses that same underlying client through
 *    `createPaseoApi(daemonClient)` to subscribe to the full agent list and
 *    `status.server_info`, dispatching snapshots, upserts and deletion events.
 *    This connection advertises `projectless_workspaces: true`; the plugin
 *    SDK's 0.23.0 `SDK_CLIENT_CAPABILITIES` still does not, so `server.paseo`
 *    cannot replace it for projectless observation/share protection.
 *
 * `deleteAgent` resolves only after the daemon answered `agent_deleted`
 * (verified in @getpaseo/client 0.23.0 daemon-client-core.js), so callers never
 * need the former 3s/100ms disk-polling existence check. The gateway uses no
 * timeline API (`fetchAgentTimeline` / bounded timeline pages), so the 0.23.0
 * `bounded_timeline_pages` negotiation does not change its list, observation,
 * archive-list or delete behavior.
 */

import {
  createPaseoApi,
  type PaseoAgent,
  type PaseoAgentListOptions,
  type PaseoAgentListResult,
  type PaseoApi,
  type PaseoWorkspaceListResult,
} from "@getpaseo/client";
import { createLeanHostClient } from "@getpaseo/client/node/lean";

import { sanitizeAuditError } from "../audit/audit-log";
import {
  createSanitizedSdkLogger,
  type SanitizedSdkLogger,
} from "../local-daemon-connection";
import { sanitizeDisplayError, sanitizeErrorForLog } from "../../shared/sanitize";
import type { ArchivedAgentPersistence, ArchivedAgentRuntimeInfo } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { resolvePaseoHome } from "../storage";
import { resolveLocalDaemonEndpoint } from "./local-daemon";
import {
  createLocalDaemonTransportFactory,
  type LocalDaemonTransportFactory,
} from "./local-transport";

/** Public SDK type derivation without importing internal entry points. */
export type GatewayDaemonClient = ReturnType<typeof createLeanHostClient>;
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
  /** Plugin data stored on the agent (CL-F4 manual-only orphan routing). */
  metadata?: Record<string, unknown> | null;
  status: PaseoAgentStatus;
  /**
   * Number of live background-work items the agent is waiting on (protocol
   * `waitingOn`); null when the host did not supply the field. > 0 means the
   * session still owns running work and must never be auto-archived.
   */
  waitingOn: number | null;
  /** Protocol `backgroundWork` summary when present; null otherwise. */
  backgroundWork: { count: number; runningCount?: number; heartbeatCount?: number } | null;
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
    metadata: agent.metadata ?? null,
    status: agent.status,
    waitingOn: agent.waitingOn ?? null,
    backgroundWork: agent.backgroundWork ?? null,
  };
}

/** The one filter every full-agent query in this plugin uses. */
export const FULL_AGENT_FILTER = {
  includeArchived: true,
  includeBackground: true,
  includeInternal: false,
} as const;

/**
 * R237 / D-B2: the immutable full-agent ordering every complete enumeration
 * pins on the Paseo 0.23.1 keyset pager. `created_at` never changes for an
 * existing record (activity only moves `updated_at`/`last_activity_at`), and
 * the host breaks equal timestamps by ascending `id`. A sharer that becomes
 * active during pagination therefore stays in its original page, and a newly
 * created sharer sorts after the cursor and is picked up by a later page.
 */
export const FULL_AGENT_SORT: NonNullable<PaseoAgentListOptions["sort"]> = [
  { key: "created_at", direction: "asc" },
];

const PAGE_LIMIT = 200;
/** Deterministic runaway guard: no legitimate daemon has 200k agents. */
const MAX_PAGES = 1000;

/**
 * P2-D / R16 B1-1: observation init failures (daemon temporarily unreachable at
 * startup, owner IPC endpoint not yet published) retry with bounded exponential backoff
 * FOREVER instead of dying permanently until the next plugin reload. Only the
 * delay is capped (60s); the attempt count is unlimited, mirroring
 * paseo-island-reporter's capped-backoff reconnect precedent. A successful setup
 * re-registers every listener from scratch (cleanupPartial releases any partial
 * attempt first), so recovery never duplicates subscriptions.
 */
const OBSERVATION_INIT_BASE_DELAY_MS = 1_000;
const OBSERVATION_INIT_MAX_DELAY_MS = 60_000;
/**
 * ASC-02 (dispatch 207-D): upper bound on awaiting observation API disposal
 * before the transport may be closed. Release settlement normally resolves
 * immediately; a wedged handle must not block plugin unload past this bound.
 */
const OBSERVATION_SHUTDOWN_TIMEOUT_MS = 5_000;
/** At most one observation-cleanup warning per minute (sanitized, single line). */
const OBSERVATION_CLEANUP_WARNING_INTERVAL_MS = 60_000;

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
  connectTimeoutMs: number;
  reconnect: { enabled: boolean };
  suppressSendErrors: boolean;
  /**
   * G1-05: client capability opt-ins merged into the hello
   * ({...DEFAULT_CLIENT_CAPABILITIES, ...config.capabilities} in the SDK).
   * The managed connection advertises projectless_workspaces so projectless
   * agents/workspaces are visible to observation AND to every local read.
   */
  capabilities?: { projectless_workspaces?: boolean };
  /**
   * ASC-02: sanitized, length-capped, throttled SDK logger injected into the
   * managed lean client (`DaemonClientConfig.logger`) so SDK diagnostics never
   * reach the default raw console logger.
   */
  logger?: SanitizedSdkLogger;
  /**
   * Re-resolves `paseo.pid` on EVERY connect/reconnect attempt (Windows binds
   * a new random owner pipe per daemon start) and falls back once from a stale
   * ownerEndpoint to the validated local listen.
   */
  transportFactory?: LocalDaemonTransportFactory;
}

export type GatewayClientFactory = (
  address: string,
  config: GatewayClientConfig,
) => GatewayDaemonClient;

export type GatewayApiFactory = (client: GatewayDaemonClient, signal: AbortSignal) => PaseoApi;

export interface PaseoGatewayOptions {
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Injectable for unit tests; defaults to the public createLeanHostClient. */
  createDaemonClient?: GatewayClientFactory;
  /** Injectable for unit tests; defaults to createPaseoApi on the same client. */
  createApi?: GatewayApiFactory;
  logger?: { warn: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
  /** P2-D: override the observation init retry backoff (tests use tiny delays). */
  observationRetry?: { baseDelayMs?: number; maxDelayMs?: number };
  /** ASC-02: override the bounded observation release await (tests use tiny delays). */
  observationShutdownTimeoutMs?: number;
}

export interface PaseoGateway {
  /**
   * Generic full paginated agent list over a GIVEN API. The cross-host
   * modules pass the remote `hosts.client` API here; local integrity-critical
   * reads use `listLocalAgents` instead (G1-05).
   */
  listAgents(paseo: PaseoApi): Promise<PaseoAgentRecord[]>;
  /**
   * G1-05: full paginated LOCAL agent list through the opted-in managed
   * connection (`createPaseoApi(leanClient)`), so projectless agents are
   * visible to the cleanup/repair re-checks exactly as they are to
   * observation. Fails closed when the connection is unavailable/disposed.
   */
  listLocalAgents(): Promise<PaseoAgentRecord[]>;
  /**
   * R237 / D-B1 / S-B1: read-only live refresh of ONE agent through the SAME
   * opted-in managed connection as `listLocalAgents` — the single local
   * integrity read face (`capabilities: { projectless_workspaces: true }`).
   * Calls the public `agents.ref(id).refresh()` contract only (the SDK's
   * read-only `fetch_agent_request`); NEVER `reload()`, which is the separate
   * host `refresh_agent_request` that reopens the provider session and
   * unarchives the agent. The per-call API scope is always disposed in
   * `finally`. Resolves to the normalized fresh record, or null when the host
   * reports no such agent; a refresh failure propagates so callers fail
   * closed before any irreversible delete. A plugin service/context API
   * without the capability (`server.paseo` / `context.paseo`) is never used
   * here because the real 0.23.x host returns `null` for projectless records
   * from that blind exact-id path.
   */
  refreshLocalAgent(agentId: string): Promise<PaseoAgentRecord | null>;
  /** Managed-connection hard delete; resolves after the `agent_deleted` ack. */
  deleteAgent(agentId: string): Promise<void>;
  /**
   * W3: official workspace membership check for the audit. Active ids come
   * from a complete pagination of `paseo.workspaces.list` (background included,
   * so a background workspace is never mistaken for missing); every other id
   * is probed via the managed connection's `listArchivedWorkspaces`
   * (`{ workspaceId, limit: 1, includeBackground: true }`, exact id match).
   * Never throws: a failed active list marks ALL ids `unknown` (with a
   * warning), a failed per-id probe marks only that id `unknown`.
   * 240-J-r3: an optional audit AbortSignal stops pagination and the serial
   * per-workspace archive probes early, returning only completed statuses.
   */
  resolveWorkspaceStatuses(
    paseo: PaseoApi,
    workspaceIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<WorkspaceStatusResolution>;
  /**
   * Long-lived observation on the same managed connection; returns an
   * awaitable stop() that waits for the observation API's release settlement.
   */
  startObservation(callbacks: GatewayObservationCallbacks): () => Promise<void>;
  /** Release every subscription and close the managed connection. */
  dispose(): Promise<void>;
}

export function createPaseoGateway(options: PaseoGatewayOptions = {}): PaseoGateway {
  const log = options.logger ?? console;
  const paseoHome = options.paseoHome ?? resolvePaseoHome(options.env);
  const clientFactory: GatewayClientFactory =
    options.createDaemonClient ?? ((address, config) => createLeanHostClient(address, config));
  const apiFactory: GatewayApiFactory =
    // ASC-02: never hand the SDK an abortable signal. Its abort listener calls
    // dispose().catch(console.error) with an AggregateError stack; the gateway
    // owns the single explicit dispose() await in stop()/dispose() instead.
    options.createApi ?? ((client) => createPaseoApi(client));
  const retryBaseDelayMs = options.observationRetry?.baseDelayMs ?? OBSERVATION_INIT_BASE_DELAY_MS;
  const retryMaxDelayMs = options.observationRetry?.maxDelayMs ?? OBSERVATION_INIT_MAX_DELAY_MS;
  const observationShutdownTimeoutMs =
    options.observationShutdownTimeoutMs ?? OBSERVATION_SHUTDOWN_TIMEOUT_MS;
  // ASC-02: one shared sanitized SDK logger per gateway, reset on healthy connect.
  const sdkLogger = createSanitizedSdkLogger();

  let client: GatewayDaemonClient | null = null;
  let connectPromise: Promise<GatewayDaemonClient> | null = null;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  const observationStops = new Set<() => Promise<void>>();
  let lastObservationCleanupWarningAt = Number.NEGATIVE_INFINITY;

  /** One sanitized, capped, single-line warning at most once per throttle window. */
  const warnObservationCleanupFailure = (detail: unknown): void => {
    const nowMs = Date.now();
    if (nowMs - lastObservationCleanupWarningAt < OBSERVATION_CLEANUP_WARNING_INTERVAL_MS) return;
    lastObservationCleanupWarningAt = nowMs;
    log.warn(
      `[archived-session-cleanup] observation API cleanup failed: ${sanitizeErrorForLog(detail, 300)}`,
    );
  };

  /**
   * ASC-02: explicitly release the observation API (all SDK-owned handles),
   * awaiting settlement up to a bounded timeout. Rejections/timeouts are
   * swallowed after one sanitized throttled warning — never a raw SDK
   * console.error/AggregateError stack. Always settles so close() can proceed.
   */
  const disposeObservationApi = async (api: PaseoApi): Promise<void> => {
    let disposal: Promise<void>;
    try {
      disposal = Promise.resolve(api.dispose());
    } catch (error) {
      warnObservationCleanupFailure(error);
      return;
    }
    const tracked = disposal.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), observationShutdownTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    const outcome = await Promise.race([tracked, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if ("timedOut" in outcome) {
      warnObservationCleanupFailure(
        new Error(`timed out after ${observationShutdownTimeoutMs}ms waiting for observation release`),
      );
      return;
    }
    if (!outcome.ok) warnObservationCleanupFailure(outcome.error);
  };

  /** Lazy connect with concurrent-connect dedup; reconnects after drops. */
  async function ensureClient(): Promise<GatewayDaemonClient> {
    if (disposed) throw new Error("Paseo gateway is disposed");
    if (client && client.isConnected) return client;
    if (!connectPromise) {
      if (!client) {
        const endpoint = resolveLocalDaemonEndpoint(paseoHome);
        // Paseo 0.22.0+ daemons no longer write a local credential file, and
        // owner IPC is pre-admitted. Connect with an auth-free hello on both
        // tracks without touching any credential path on disk.
        client = clientFactory(endpoint.address, {
          clientId: "archived-session-cleanup-gateway",
          clientType: "cli",
          connectTimeoutMs: 5_000,
          reconnect: { enabled: true },
          suppressSendErrors: true,
          // G1-05: opt in to projectless workspaces on the managed connection
          // (public hello capability merge); observation and every local
          // integrity read below share this one opted-in world.
          capabilities: { projectless_workspaces: true },
          // ASC-02: every SDK diagnostic funnels through the shared sanitized,
          // length-capped, throttled logger instead of the SDK's raw console.
          logger: sdkLogger,
          transportFactory: createLocalDaemonTransportFactory(paseoHome),
        });
      }
      const instance = client;
      connectPromise = instance
        .connect()
        .then(() => {
          // ASC-02: a healthy (re)connect clears the SDK logger's throttle table
          // so the next failure streak logs its first occurrence immediately.
          sdkLogger.reset();
          return instance;
        })
        .catch((error) => {
          // Connect failed: release the stale instance so the NEXT attempt
          // re-runs resolveLocalDaemonEndpoint / clientFactory and picks up an
          // updated paseo.pid (daemon restart may change the port or the random
          // owner pipe name). Never stay stuck on a failed instance.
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

  /**
   * R237 / D-B2: the ONE query shape for every full-agent enumeration. The
   * immutable sort is sent on the FIRST and EVERY follow-up page so the host
   * keyset cursor keeps seeking in `created_at ASC, id ASC` order.
   */
  function fullAgentListOptions(cursor: string | null = null): PaseoAgentListOptions {
    return {
      filter: { ...FULL_AGENT_FILTER },
      sort: FULL_AGENT_SORT.map((spec) => ({ ...spec })),
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    };
  }

  /**
   * R237 / D-B2: fail-closed cursor validation shared by complete-list
   * pagination and observation snapshots. `hasMore` with no cursor, any
   * repeated cursor (self-loop or multi-cursor cycle), and the page cap are
   * all hard errors so a truncated result is never mistaken for completeness.
   */
  function nextFullAgentCursor(
    pageInfo: PaseoAgentListResult["pageInfo"],
    seenCursors: Set<string>,
  ): string | null {
    if (!pageInfo.hasMore) return null;
    const next = pageInfo.nextCursor;
    if (!next) {
      throw new Error("Paseo agent list pagination incomplete: hasMore without nextCursor");
    }
    if (seenCursors.has(next)) {
      throw new Error("Paseo agent list pagination stalled: repeated nextCursor");
    }
    return next;
  }

  /** The ONE pagination loop every full-agent query in this gateway uses. */
  async function paginateAgents(api: PaseoApi): Promise<PaseoAgentRecord[]> {
    const records: PaseoAgentRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      const result: PaseoAgentListResult = await api.agents.list(fullAgentListOptions(cursor));
      for (const entry of result.entries) records.push(agentRecordFromSnapshot(entry.agent));
      const next = nextFullAgentCursor(result.pageInfo, seenCursors);
      if (next === null) return records;
      seenCursors.add(next);
      cursor = next;
    }
    throw new Error(`Paseo agent list pagination exceeded ${MAX_PAGES} pages`);
  }

  async function listAgents(paseo: PaseoApi): Promise<PaseoAgentRecord[]> {
    return paginateAgents(paseo);
  }

  /**
   * G1-05: the integrity-critical LOCAL full list rides the opted-in managed
   * connection. The API scope is created per call and released afterwards
   * (createPaseoApi.dispose only releases API-owned subscriptions; the shared
   * daemon client stays managed by ensureClient/dispose).
   */
  async function listLocalAgents(): Promise<PaseoAgentRecord[]> {
    const daemon = await ensureClient();
    const api = apiFactory(daemon, new AbortController().signal);
    try {
      return await paginateAgents(api);
    } finally {
      await api.dispose().catch(() => {});
    }
  }

  /**
   * R237 / D-B1 / S-B1: read-only per-target refresh through the SAME
   * opted-in managed connection (and per-call API scope lifecycle) as
   * `listLocalAgents`. The SDK's `agents.ref(id).refresh()` sends the host's
   * read-only `fetch_agent_request`; it never calls `reload()`
   * (`refresh_agent_request`, which unarchives and reloads the provider
   * session). Because this connection advertises `projectless_workspaces`,
   * real 0.23.x hosts return projectless archived records here instead of the
   * blind `{agent:null}` result a non-opted-in `server.paseo` would get.
   */
  async function refreshLocalAgent(agentId: string): Promise<PaseoAgentRecord | null> {
    const id = assertSafeId(agentId, "Paseo agent");
    const daemon = await ensureClient();
    const api = apiFactory(daemon, new AbortController().signal);
    try {
      const refreshed = await api.agents.ref(id).refresh();
      return refreshed?.agent ? agentRecordFromSnapshot(refreshed.agent) : null;
    } finally {
      await api.dispose().catch(() => {});
    }
  }

  /**
   * Batched active-workspace id scan over a GIVEN API (production: the
   * opted-in managed connection, G1-05). `includeBackground: true` (top level
   * AND filter) keeps background workspaces in the scan; the same pagination
   * guards as `listAgents` apply (stalled cursor / runaway page count throw).
   *
   * R237 R2 F01: real Paseo 0.23.1 `workspaces.list` has NO immutable sort key
   * (`workspace-directory.js:11-16` allows only mutable `status_priority`,
   * `activity_at`, `name`, `project_id`; default `activity_at DESC`). A
   * workspace whose mutable sort value jumps ahead of the cursor mid-scan is
   * therefore missed by this batch path; `resolveWorkspaceStatuses` reconciles
   * every miss with the exact read-only `fetch_workspace_request` below before
   * it can be classified `missing`.
   */
  async function paginateActiveWorkspaceIds(api: PaseoApi, signal?: AbortSignal): Promise<Set<string>> {
    const ids = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      if (signal?.aborted) return ids;
      const result: PaseoWorkspaceListResult = await api.workspaces.list({
        includeBackground: true,
        filter: { includeBackground: true, includeInternal: false },
        page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      });
      if (signal?.aborted) return ids;
      for (const workspace of result.entries) ids.add(workspace.id);
      if (!result.pageInfo.hasMore) return ids;
      const next = result.pageInfo.nextCursor;
      if (!next) {
        throw new Error("Paseo workspace list pagination incomplete: hasMore without nextCursor");
      }
      if (seenCursors.has(next)) {
        throw new Error("Paseo workspace list pagination stalled: repeated nextCursor");
      }
      seenCursors.add(next);
      cursor = next;
    }
    throw new Error(`Paseo workspace list pagination exceeded ${MAX_PAGES} pages`);
  }

  async function resolveWorkspaceStatuses(
    _paseo: PaseoApi,
    workspaceIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<WorkspaceStatusResolution> {
    const uniqueIds = [...new Set(workspaceIds)];
    const statuses = new Map<string, WorkspaceMembershipStatus>();
    const warnings: string[] = [];
    if (uniqueIds.length === 0) return { statuses, warnings };
    if (signal?.aborted) return { statuses, warnings };

    // Fail-safe gate: without a paginated active scan, membership cannot be
    // verified — no id may be classified (least of all as `missing`).
    // G1-05: the active list, the exact single-workspace recheck and the
    // archive probes all ride the SAME opted-in managed connection, so a
    // projectless/background workspace is never
    // "invisible active + filtered archive => false missing". The `paseo`
    // parameter is retained for contract compatibility only.
    let activeWorkspaceIds: Set<string>;
    try {
      const daemon = await ensureClient();
      const api = apiFactory(daemon, new AbortController().signal);
      try {
        activeWorkspaceIds = await paginateActiveWorkspaceIds(api, signal);
      } finally {
        await api.dispose().catch(() => {});
      }
    } catch (error) {
      if (signal?.aborted) return { statuses, warnings };
      warnings.push(
        `workspace list failed: ${sanitizeDisplayError(error, "unknown error")}; workspace membership cannot be verified (fail-safe: no session marked workspace_missing)`,
      );
      for (const id of uniqueIds) statuses.set(id, "unknown");
      return { statuses, warnings };
    }
    if (signal?.aborted) return { statuses, warnings };

    for (const id of uniqueIds) {
      if (signal?.aborted) break;
      if (activeWorkspaceIds.has(id)) {
        statuses.set(id, "active");
        continue;
      }
      // R237 R2 F01: the batched scan missed this id (or it truly is not
      // active). Because 0.23.1 `workspaces.list` cannot pin an immutable sort
      // key, a mutable sort value (activity_at default, name/status/project)
      // may have moved this ACTIVE workspace across the keyset cursor. Before
      // any archive probe or `missing` verdict, ask the host for this exact id
      // through the read-only `fetch_workspace_request` on the same opted-in
      // managed connection. Only a clean `null` (confirmed not active) may
      // continue to the archive list probe.
      let daemon: GatewayDaemonClient | null = null;
      try {
        assertSafeId(id, "Paseo workspace");
        daemon = await ensureClient();
        const exact = await daemon.fetchWorkspace(id);
        if (signal?.aborted) break;
        if (exact !== null) {
          // FetchWorkspacesEntry is the active-descriptor type (no archivedAt
          // in its public TS surface); read it defensively at runtime so a
          // host/descriptor that somehow carries an archive marker still fails
          // closed instead of being classified active.
          const archivedMarker = (exact as { archivedAt?: string | null }).archivedAt;
          if (exact.id === id && !archivedMarker) {
            statuses.set(id, "active");
            continue;
          }
          // The exact RPC is expected to return either the matching active
          // descriptor or null; anything else is unverifiable -> fail closed.
          statuses.set(id, "unknown");
          warnings.push(
            `exact workspace query returned an unexpected descriptor for ${id}; membership unknown (not repairable)`,
          );
          continue;
        }
      } catch (error) {
        if (signal?.aborted) break;
        // Exact-probe failure is UNKNOWN, never missing: an active workspace
        // must never be offered for orphan-workspace repair/archival because
        // its recheck RPC failed.
        statuses.set(id, "unknown");
        warnings.push(
          `exact workspace query failed for ${id}: ${sanitizeDisplayError(error, "unknown error")}; membership unknown (not repairable)`,
        );
        continue;
      }
      if (signal?.aborted) break;
      if (daemon === null) {
        statuses.set(id, "unknown");
        warnings.push(
          `exact workspace query failed for ${id}: gateway unavailable; membership unknown (not repairable)`,
        );
        continue;
      }
      try {
        const result = await daemon.listArchivedWorkspaces({
          workspaceId: id,
          limit: 1,
          includeBackground: true,
        });
        if (signal?.aborted) break;
        // Exact id match only: a fuzzy/partial response must never pass as
        // this workspace's archive record.
        const archived = result.workspaces.some((workspace) => workspace.workspaceId === id);
        statuses.set(id, archived ? "archived" : "missing");
      } catch (error) {
        if (signal?.aborted) break;
        // RPC failure is UNKNOWN, never missing: the audit must not offer a
        // repair for a workspace whose state could not be verified.
        statuses.set(id, "unknown");
        warnings.push(
          `archived workspace query failed for ${id}: ${sanitizeDisplayError(error, "unknown error")}; membership unknown (not repairable)`,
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

  /**
   * R237 / D-B2: merge the remaining pages after a (possibly partial) first
   * page. Any incomplete shape (missing cursor, repeated cursor via
   * seenCursors, page cap, transport failure) THROWS so observation never
   * emits a truncated snapshot as if it were complete. Warnings are kept for
   * the stalled/page-cap diagnostics while the error propagates to onError /
   * the bounded retry path (init, resync and reconnect restore share it).
   * R237 R2 F06: `first` is already page 1, so the page counter starts at 1 —
   * total fetched pages (first included) never exceed MAX_PAGES.
   */
  async function collectRemainingPages(
    api: PaseoApi,
    first: PaseoAgentListResult,
    into: PaseoAgentRecord[],
  ): Promise<void> {
    const seenCursors = new Set<string>();
    let pageInfo = first.pageInfo;
    let pagesFetched = 1; // `first` (already supplied by the caller) is page 1
    while (true) {
      if (!pageInfo.hasMore) return;
      const requestCursor = pageInfo.nextCursor;
      if (!requestCursor) {
        throw new Error("Paseo agent list pagination incomplete: hasMore without nextCursor");
      }
      if (seenCursors.has(requestCursor)) {
        // P2-D: a stalled cursor truncates the snapshot — surface it and fail
        // closed instead of delivering a partial list as the full snapshot.
        log.warn(
          "[archived-session-cleanup] observation pagination stalled: repeated nextCursor; snapshot may be incomplete",
        );
        throw new Error("Paseo agent list pagination stalled: repeated nextCursor");
      }
      if (pagesFetched >= MAX_PAGES) {
        // Dispatch 51-A G1-12: exhausting the page cap with more pages
        // remaining truncates the snapshot — surface it and fail closed.
        log.warn(
          `[archived-session-cleanup] observation pagination reached the ${MAX_PAGES}-page cap; snapshot may be incomplete`,
        );
        throw new Error(`Paseo agent list pagination exceeded ${MAX_PAGES} pages`);
      }
      seenCursors.add(requestCursor);
      const next = await api.agents.list(fullAgentListOptions(requestCursor));
      pagesFetched += 1;
      for (const entry of next.entries) into.push(agentRecordFromSnapshot(entry.agent));
      pageInfo = next.pageInfo;
    }
  }

  function startObservation(callbacks: GatewayObservationCallbacks): () => Promise<void> {
    let stopped = false;
    // Local (non-SDK) teardown callbacks: only the daemon's normalized event
    // unsubscribe. SDK-owned agent/event observation handles are released by
    // the ONE explicit observationApi.dispose() below (ASC-02).
    const unsubscribers: Array<() => void> = [];
    let observationApi: PaseoApi | null = null;
    let stopPromise: Promise<void> | null = null;
    // Every observation API disposal started for this observation (including a
    // cleanupPartial retry release) so stop()/dispose() never close the shared
    // transport while ANY release is still settling.
    const pendingDisposals = new Set<Promise<void>>();
    let resyncInFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let initAttempt = 0;
    // R16 B1-1: bounded backoff state, reset on success; retries are unlimited.
    let retryDelayMs = retryBaseDelayMs;
    // R237 R2 F03: resync / reconnect-snapshot failures reuse the same bounded
    // exponential backoff (base/max from observationRetry) with unlimited
    // retries; a successful resync or complete reconnect snapshot resets it.
    let resyncRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let resyncRetryDelayMs = retryBaseDelayMs;

    const emitSnapshot = async (api: PaseoApi, first: PaseoAgentListResult): Promise<void> => {
      const records = first.entries.map((entry) => agentRecordFromSnapshot(entry.agent));
      await collectRemainingPages(api, first, records);
      if (!stopped) callbacks.onSnapshot(records);
    };

    function clearResyncRetry(): void {
      if (resyncRetryTimer !== null) {
        clearTimeout(resyncRetryTimer);
        resyncRetryTimer = null;
      }
    }

    /** Schedule the next resync with bounded backoff; returns the delay used. */
    function armResyncRetry(api: PaseoApi): number {
      const delay = resyncRetryDelayMs;
      resyncRetryDelayMs = Math.min(resyncRetryDelayMs * 2, retryMaxDelayMs);
      if (resyncRetryTimer !== null) clearTimeout(resyncRetryTimer);
      resyncRetryTimer = setTimeout(() => {
        resyncRetryTimer = null;
        if (stopped) return;
        resync(api);
      }, delay);
      return delay;
    }

    function resetResyncBackoff(): void {
      clearResyncRetry();
      resyncRetryDelayMs = retryBaseDelayMs;
    }

    function resync(api: PaseoApi): void {
      if (stopped || resyncInFlight) return;
      resyncInFlight = true;
      void (async () => {
        try {
          const first = await api.agents.list(fullAgentListOptions());
          await emitSnapshot(api, first);
          if (!stopped) resetResyncBackoff();
        } catch (error) {
          if (!stopped) {
            // G1-06: a throwing onError must not escape the void async IIFE as
            // an unhandledRejection (same containment as the runAttempt path).
            try {
              callbacks.onError?.(error);
            } catch {
              // best-effort callback; the resync log below still runs
            }
            if (!stopped) {
              const delay = armResyncRetry(api);
              log.warn(
                `[archived-session-cleanup] gateway observation resync failed: ${sanitizeErrorForLog(error)}; retrying in ${delay}ms (bounded backoff)`,
              );
            }
          }
        } finally {
          resyncInFlight = false;
        }
      })();
    }

    const releaseLocalUnsubscribers = (): void => {
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch {
          // already released
        }
      }
    };

    const runDisposal = (api: PaseoApi): Promise<void> => {
      const task = disposeObservationApi(api);
      pendingDisposals.add(task);
      void task.then(
        () => pendingDisposals.delete(task),
        () => pendingDisposals.delete(task),
      );
      return task;
    };

    const awaitPendingDisposals = async (): Promise<void> => {
      while (pendingDisposals.size > 0) {
        await Promise.allSettled([...pendingDisposals]);
      }
    };

    // Release any partially-built observation before a retry or give-up so a
    // failed attempt never leaks an api instance or subscription. The API
    // disposal is awaited (bounded) so a retry cannot race the previous scope.
    const cleanupPartial = async (): Promise<void> => {
      releaseLocalUnsubscribers();
      const api = observationApi;
      observationApi = null;
      if (api) await runDisposal(api);
    };

    const setup = async (): Promise<void> => {
      const daemon = await ensureClient();
      if (stopped) return;
      // A fresh, never-aborted signal for custom factories; the default
      // factory ignores it and gives the SDK no lifecycle-owning signal.
      const api = apiFactory(daemon, new AbortController().signal);
      if (stopped) {
        await runDisposal(api);
        return;
      }
      observationApi = api;

      const listed = await api.agents.list({ ...fullAgentListOptions(), subscribe: {} });
      if (stopped) {
        // stop() already awaits the API disposal that releases this handle.
        return;
      }
      await emitSnapshot(api, listed);
      // R17 R2-1: stop() may have run during the pagination await above. Recheck
      // BEFORE registering any listener so recovery never depends on the SDK's
      // throw-on-released-subscribe fallback; stop() already owns disposal.
      if (stopped) {
        return;
      }

      listed.subscription.subscribe({
        snapshot: (snapshot) => {
          // Reconnect restore: a fresh (possibly partial) full snapshot.
          void emitSnapshot(api, snapshot)
            .then(() => {
              // A complete reconnect snapshot proves the observation index is
              // current again: cancel any pending resync retry and reset backoff.
              if (!stopped) resetResyncBackoff();
            })
            .catch((error) => {
              if (!stopped) {
                // G1-06: contain a throwing onError (same pattern as runAttempt).
                try {
                  callbacks.onError?.(error);
                } catch {
                  // best-effort callback; never an unhandledRejection
                }
                // R237 R2 F03: never sit idle until another server_info event.
                // Reuse the bounded resync backoff to restore a complete snapshot.
                if (!stopped) {
                  const delay = armResyncRetry(api);
                  log.warn(
                    `[archived-session-cleanup] gateway observation snapshot restore failed: ${sanitizeErrorForLog(error)}; retrying in ${delay}ms (bounded backoff)`,
                  );
                }
              }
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
      unsubscribers.push(
        daemon.subscribe((event) => {
          if (!stopped && event.type === "agent_deleted") callbacks.onDeleted(event.agentId);
        }),
      );

      // server_info observation: after a daemon (re)start, resync the full
      // snapshot so the in-memory index converges even if events were missed.
      // ASC-02: no abort signal here either — API disposal settles it.
      const events = api.observeEvents(["status.server_info"]);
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

    // R16 B1-1: bounded exponential backoff with UNLIMITED retries. A transient
    // startup failure (daemon not yet listening, owner IPC endpoint not yet published)
    // recovers automatically instead of leaving observation dead until the next
    // plugin reload. Mirrors paseo-island-reporter's capped-backoff reconnect.
    const runAttempt = async (): Promise<void> => {
      initAttempt += 1;
      try {
        await setup();
        if (stopped) return;
        const attempts = initAttempt;
        initAttempt = 0;
        retryDelayMs = retryBaseDelayMs;
        // Success: one short line. After a failure streak, log the recovery so the
        // restored observation is observable (dispatch 44 B1-1).
        if (attempts > 1) {
          (log.info ?? log.warn)(
            `[archived-session-cleanup] gateway observation recovered after ${attempts - 1} failed attempt(s); connected`,
          );
        } else {
          (log.info ?? log.warn)(
            `[archived-session-cleanup] gateway observation connected`,
          );
        }
      } catch (error) {
        if (stopped) return;
        await cleanupPartial();
        // Dispatch 51-A G1-12: a throwing onError must not break the retry chain or escape as an
        // unhandledRejection from `void runAttempt()`. Contain it, then re-check stopped (onError may
        // have synchronously stopped observation) before arming the next retry.
        try {
          callbacks.onError?.(error);
        } catch {
          // best-effort callback; never let it abort the bounded retry loop
        }
        if (stopped) return;
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, retryMaxDelayMs);
        // Throttled by failure count: log the first failure, then every 10th, so a
        // long outage never emits one line per retry (dispatch 44 log rule). The
        // reason is redacted and length-capped; no stack is dumped.
        if (initAttempt === 1 || initAttempt % 10 === 0) {
          const reason = sanitizeAuditError(error instanceof Error ? error.message : String(error));
          log.warn(
            `[archived-session-cleanup] gateway observation unavailable (attempt ${initAttempt}); still retrying in ${delay}ms: ${reason}`,
          );
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void runAttempt();
        }, delay);
      }
    };

    void runAttempt();

    const stop = (): Promise<void> => {
      if (stopPromise) return stopPromise;
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      clearResyncRetry();
      releaseLocalUnsubscribers();
      const api = observationApi;
      observationApi = null;
      // ASC-02: orderly shutdown — explicitly dispose the observation API
      // (awaiting handle release settlement, bounded), never abort a signal
      // owned by the SDK. dispose() waits for this same promise before close().
      stopPromise = (async () => {
        if (api) await runDisposal(api);
        await awaitPendingDisposals();
        observationStops.delete(stop);
      })();
      return stopPromise;
    };
    observationStops.add(stop);
    return stop;
  }

  async function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    disposed = true;
    const pending = connectPromise;
    const instance = client;
    const stops = [...observationStops];
    client = null;
    connectPromise = null;
    disposePromise = (async () => {
      // ASC-02: await every observation stop/disposal settlement (bounded by
      // observationShutdownTimeoutMs) BEFORE closing the shared transport.
      await Promise.allSettled(stops.map((stop) => stop()));
      // P2-D: await any in-flight connect so its resulting instance is closed
      // here too, instead of leaking a connection that resolves after dispose.
      if (pending) await pending.catch(() => {});
      if (instance) await instance.close().catch(() => {});
    })();
    return disposePromise;
  }

  return {
    listAgents,
    listLocalAgents,
    refreshLocalAgent,
    resolveWorkspaceStatuses,
    deleteAgent,
    startObservation,
    dispose,
  };
}
