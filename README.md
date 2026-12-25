# Archived session cleanup plugin

This is a local Paseo plugin that adds an `归档清理` (Archive cleanup) screen under
**Settings → Plugin settings** and a global Command Center entry (`Ctrl+K`). It is
intentionally separate from the Paseo application source so an official Paseo update
does not remove the feature.

The installed copy lives in the user plugin directory. Reload it from the daemon host:

```powershell
paseo plugin reload archived-session-cleanup
paseo plugin ls
```

The development copy can stay in this workspace. After editing it, copy the changed files into
`$env:USERPROFILE\.paseo\plugins\archived-session-cleanup`, then reload the plugin.

The plugin reads archived sessions through the official Paseo SDK (one gateway
module, full pagination), deletes the provider session first, then deletes the
Paseo record through the daemon API. It never forks the Paseo CLI, never reads
Paseo's private agent record files, and never deletes a working directory.

2026-10-30: Provider CLI deletion preserves a saved working directory when it still
exists. If that directory was moved/removed or is a file, Codex/OpenCode ID-based
cleanup starts from the existing OS user directory instead. This avoids Windows
reporting `spawn cmd.exe ENOENT` for a missing cwd. It does not recreate the old
directory, change session paths, retry a deletion after execution, or hide launch
errors. Permission errors remain failures. Claude transcript lookup is unchanged.
Isolated tests exercise real child-process and Windows-shell startup without
executing any real provider deletion.

2026-11-05: The archived-session screen owns its vertical scrolling on desktop,
iOS, Android, and narrow web layouts. The list also observes Paseo agent updates
so an open screen refreshes after another client deletes a session. Successful
cleanup is reported only after the Paseo agent record is confirmed absent on disk.

2026-11-05 (0.1.3): The page shows its host and plugin version on all layouts.
Archives belong to the selected daemon, not to the viewing device. Deploy this
plugin to every connected host; restarting a mobile app does not update plugins
on another daemon. Deleting an archive on one host does not delete independent
records on another host.

2026-11-05 (0.1.4): Support Paseo >=0.15.0, including the current iOS
0.15.0 client and desktop/daemon 0.15.1. Requirements are checked by each
viewing app before plugin evaluation, so setting the minimum to only the
desktop version can remove the entire menu from a supported mobile client.
The UI hooks and scrolling APIs used here are available in the official 0.15.0
SDK. Compatibility tests exercise the actual manifest against mobile, desktop,
future stable versions, and a client below the supported API floor.

2026-12-08 (superseded by the 2026-12-09 architecture convergence below):
Architecture upgrade to a session lifecycle governance and
consistency audit center, built only on the public `@getpaseo/plugin` /
`@getpaseo/client` 0.20.2 APIs (manifest requirement stays `>=0.15.0`; newer
client APIs are feature-detected at runtime). Decoupled modules:

- `server/adapters/` — one lifecycle adapter per provider (codex, opencode,
  claude, dsh, antigravity, devin) behind a registry; `server/provider-delete.ts`
  remains a thin backward-compatible facade. Plugin-wrapped persistence
  (`plugin:{"version":1,"data":{"sessionId":...}}`) is unwrapped recursively.
  DSH archive/unarchive uses a file lock plus atomic tmp+rename writes that
  preserve every other `workspace.json` field; deletion validates strict id
  shapes and matches session directories by exact name inside the sessions
  root (never derived from cwd). Antigravity/Devin follow strategy 1A: no
  native soft-archive, hard delete via the official CLIs, read-only SQLite
  scans for strictly identified ephemeral shells.
- `server/ledger/` — authoritative ownership ledger at
  `PASEO_HOME/plugin-data/archived-session-cleanup/ledger.json`, serial write
  queue + atomic writes, disk calibration. Safety invariant: entries only come
  from Paseo records; external tool sessions are never deletion targets.
  Disk calibration never marks entries deleted: a missing directory, corrupt
  files or an incomplete read only produce warnings, and `deletedAt` is written
  exclusively by the explicit background cleanup operation or a real-time `agent_deleted` event.
- `server/guard/` — lifecycle hooks (ledger recording, DSH native archive sync,
  guarded fallback archives for orphaned agents and same-host children) plus
  deletion observation and a 60s reconciliation that only calibrates the ledger
  from disk. Automatic archiving shares one fail-closed safety contract
  (`evaluateAutoArchiveSafety` / `archiveAgentSafely`): live status is read via
  the public `PaseoAgentHandle.refresh()` (`refreshed?.agent.status`), only
  `idle`/`closed` sessions are archivable, `running`/`initializing`/`error` and
  unknown statuses are protected, and any unarchived descendant with a
  protected or unverified status blocks archiving its parent. The guard never
  hard-deletes native sessions on timers or deletion events; `agent_deleted`
  only marks the ledger `pending_retry` for user-confirmed cleanup. Paseo core
  owns unarchiving; this plugin no longer offers a restore/unarchive RPC.
- `server/audit/` — consistency audit and repair implementation
  (`runConsistencyAudit` / `runConsistencyRepair`), exposed only through the
  background `archived-cleanup.op.start` operation (`kind:"audit"|"repair"`).
  The legacy synchronous `archived-cleanup.audit` / `archived-cleanup.repair`
  RPCs were removed by dispatch 240-J-r2. Four issue classes with counts,
  dry-run previews and idempotent repairs; read/scan failures are returned as
  `warnings` and shown in the UI. Irreversible repairs (`ephemeralOrphans`,
  `uncleanedNativeResiduals`) require a preview plus explicit confirmation
  (`confirmTargetIds`, and valid `confirmResidualRefs` for persisted
  residuals), delete only the confirmed targets, and append every execution to
  the persistent `audit-log.jsonl` (`server/audit/audit-log.ts`), as does the
  background cleanup operation.

2026-12-09 (scheme A rework): removed the `client/visibility/` module entirely
(cross-host/background visibility governance is owned by
`remote-workspaces-sidebar` v0.4.0+); removed the `workspace.create.before`
background-workspace rewrite, automatic island workspace restoration, Devin
ephemeral auto-cleanup and all timer-driven native hard deletion with its
exponential-backoff retry loop. `scripts/release.mjs` now also synchronizes
`shared/version.ts` (plain-text UTF-8 edit) with `package.json` and the
manifest, covered by `scripts/release-selftest.mjs`.

2026-12-09 (architecture convergence, task G): collapsed the four Paseo access
channels (direct `.paseo/agents` disk reads, forked CLI subprocesses, two
ad-hoc WebSocket clients, SDK) into a single gateway, removed all background
auto-archive behavior, and split the high-frequency ledger into a pure
in-memory observer plus a bounded residual queue. Version stays 0.2.0; the
manifest requirement tightening to the verified SDK floor was deferred to the
v0.3.0 release (see the requirement-tightening entry below). Current boundaries:

- `server/paseo/gateway.ts` — the single Paseo communication gateway.
  `listAgents(paseo)` / `reloadAgent(paseo, id)` use the official
  `context.paseo` SDK with a complete `page: { limit, cursor }` /
  `pageInfo: { hasMore, nextCursor }` pagination loop and map snapshots to one
  unified record type (all `ArchivedAgentRecord` fields plus live `status`).
  `deleteAgent` fills the documented SDK gap (the
  high-level `PaseoApi` does not expose it yet) over ONE managed local lean
  host client (`createLeanHostClient`, "archived-session-cleanup-gateway"): lazy connect with
  concurrent-connect dedup, transport auto-reconnect, a failed first connect
  releases the stale instance so the next attempt re-reads `paseo.pid` /
  `local-credential`, and `dispose()` releases everything. `deleteAgent` resolves only after the daemon's `agent_deleted`
  ack — the former 3s/100ms disk-polling existence check is gone.
  `startObservation` reuses the same client via `createPaseoApi` for the full
  agent list subscription plus `status.server_info` resync.
  `server/paseo/local-daemon.ts` owns local-only address/credential
  discovery (loopback TCP, `unix://`, `pipe://` / `\\.\pipe\…` via the
  official `@getpaseo/protocol/host-target` grammar). `server/paseo-cli.ts` and `server/workspace-restore.ts` were
  deleted.
- `server/storage.ts` — only `resolvePaseoHome` and the read-only
  `projects/workspaces.json` projection remain (the official
  `WorkspaceDescriptorPayload` does not return archived workspaces yet, and
  the audit must distinguish `workspace_archived` from `workspace_missing`).
  Zero direct reads of `.paseo/agents/` remain anywhere in the source.
  (Superseded on 2026-12-14 by the W3 entry below: the workspace projection
  was removed once Paseo 0.21.3 exposed official archived-workspace queries.)
- `server/safety/archive-guard.ts` — manual-repair-only archive safety for the
  audit panel's `orphanWorkspaceAgents` fix. Fail-closed: in-flight reentrancy
  protection, live target status via `ref.refresh()` (throw/empty refuses),
  then a REAL-TIME full gateway list checks every same-host descendant's live
  status before `ref.archive()`. The former `server/guard/lifecycle-guard.ts`
  (workspace/agent archive hooks, DSH soft-archive sync, 60s reconcile timer)
  was deleted: Paseo core natively owns archive cascades and detach protection.
- `server/state/session-observer.ts` — pure in-memory `SessionIndex` fed by the
  gateway observation and two read-only hooks (`agent.create.after`,
  `agent.open.before`). Snapshots/updates/hooks never write disk. A full
  snapshot upserts every record then prunes index entries absent from it
  (memory only — snapshot absence is never deletion evidence, P2), so zombie
  rows cannot false-positive the sharing check. External deletions enqueue a
  residual only when the native session is unshared (protection layer 1,
  alias-aware) and the adapter supports hard deletion; the plugin's own
  cleanup registers a suppression marker to avoid the `agent_deleted` echo
  and rolls it back if the delete fails. Resurrected agents are dequeued
  automatically, and a one-time startup reconciliation after the queue load
  covers snapshots that arrived before the load finished.
- `server/state/pending-native-cleanup-store.ts` — bounded persistent queue at
  `PASEO_HOME/plugin-data/archived-session-cleanup/pending-native-cleanups.json`
  (the same plugin-data directory as the audit log; the Paseo-core-managed
  `plugins/` installation directory is never written).
  Idempotent load, serial writes, dirty check (no change → no write), atomic
  tmp+rename. Every mutation first ensures the initial load completed inside
  the serial queue, so an early write can never overwrite an existing on-disk
  queue or skip the migration. Successful cleanup dequeues; failures keep
  `lastError`. One-time lossless migration from the legacy ledger (the actually
  written `plugin-data/` location first, the alternate `plugins/` location as
  fallback); the legacy file is preserved for rollback.
  `server/ledger/store.ts` was deleted.
- `server/adapters/` — capabilities converge to `{ hardDelete, detectEphemeral }`;
  `archiveNative` / `unarchiveNative` / `listNativeArchivedIds` are gone.
  DSH option A: `storages/workspace.json` is never read/written/locked;
  deletion only removes `sessions/<slug>/<id>` and projcache pairs.
  Antigravity/Devin scans probe database existence first and surface every
  open/query failure as explicit `warnings` (no more `catch { return []; }`);
  DSH warns when zstd is unavailable but sessions exist. All native-id
  extraction goes through `registry.extractNativeSessionId` (single source of
  truth).
- `server/audit/` + `shared/contracts.ts` — three issue classes
  (`orphanWorkspaceAgents`, `ephemeralOrphans`, `uncleanedNativeResiduals`).
  Audit and repair share one real-time snapshot collection. The repair RPC
  input is rejected at parse time (`.superRefine`) and again at the function
  entry when an irreversible `dryRun: false` call lacks non-empty
  `confirmTargetIds` — even with zero pending items. Shared-native protection
  keeps three layers: observer enqueue gate, audit live-list filter, and a
  fresh live re-check immediately before every irreversible deletion.
  Cleanup results carry pre-extracted `provider`/`nativeSessionId` so the
  audit log never records nulls after a successful delete.

2026-12-09 (v0.3.0 requirement tightening): `requirements.paseo` raised from
`>=0.15.0` to `>=0.20.0`, matching the verified `@getpaseo/client@0.20.2` /
`@getpaseo/protocol@0.20.2` contracts the gateway actually uses (full agent
pagination, `persistence` on archived snapshots, `ref.reload()`,
`deleteAgent`/`restoreWorkspace` on the managed connection). Each viewing app
still checks the requirement before plugin evaluation, so clients below
0.20.0 no longer load the plugin. Compatibility tests cover supported
0.20.0/0.20.2/0.21.0/1.0.0 and rejected 0.19.9/0.15.0 against the real
manifest. The plugin description now reflects the converged architecture
(single gateway, in-memory observation, bounded residual queue, three audit
classes, no background auto-archive).

2026-12-09 (task K, v0.3.1 development; version files stay 0.3.0 until release):
cross-host child reclaim and Paseo-config provider executable resolution.

- `server/provider-launch.ts` — provider executables now resolve with ONE
  authority: the Paseo daemon config read through the public `config.get()`
  RPC (the RPC surface exposes the config-file `agents.providers` overrides
  under the top-level `providers` record; verified on daemon 0.20.2). Replace
  argv whose head is the target program uses that executable; wrapper launches
  (node + `agy-bridge.mjs` + account dir + real program) extract the real
  program element — the bridge was verified read-only to be ACP-only with a
  fixed helper whitelist, so it cannot carry cleanup subcommands, and it never
  changes the child's env/cwd/data directory. Append/default/no-config keep the
  legacy PATH search but with the provider env overlay applied. Config read
  failures, malformed overrides, a replace argv without the target program and
  missing configured absolute paths are fail-closed errors; env VALUES never
  appear in logs, details or error messages. All four CLI adapters
  (antigravity, devin, codex, opencode) resolve through this module; provider
  session launch args (`acp` etc.) are never prepended to cleanup subcommands.
- `server/state/cross-host-reclaim.ts` — when the in-memory observer sees a
  LOCAL agent transition from unarchived to archived, every registered online
  remote host is queried through the public `hosts.list()` / `hosts.client()`
  contracts for unarchived children labeled
  `paseo.parent-server-id === self && paseo.parent-agent-id === parent`
  (self comes from `hosts.list().self.serverId`). Hits are archived through the
  SAME fail-closed guard against the remote API (live refresh, idle/closed
  only, real-time descendant protection). Every outcome is appended to the
  local audit log with the distinct `cross_host_reclaim` source. Offline or
  unreachable hosts are recorded and skipped (no retry storms). Grandchildren
  are handled layer-by-layer by the plugin on each child's own host (assumes
  every host runs this version); the only trigger is the parent's archive
  transition, never a child's finished turn.
- `server/audit/cross-host-children.ts` + fourth audit category
  `crossHostOrphanChildren` — fallback for plugin-offline windows and deleted
  parents: local unarchived agents with a cross-host parent label are verified
  through the parent host's FULL read-only agent list (never `refresh()` /
  `reload()` on the parent, which could unarchive). Verified archived/missing
  parents yield repairable orphans; unregistered/offline parent hosts or failed
  queries yield `unverified` items that are never repairable. Repair archives
  through the same fail-closed guard, supports dry-run previews and writes the
  audit log. The consistency screen shows the fourth category.
- `server/paseo/gateway.ts` gained `getBackgroundApi()`: one lazily-created
  PaseoApi on the same managed connection for background (non-RPC) work,
  released by `dispose()`.

`shared/version.ts` is the single authoritative version for client surfaces
(unit-tested against `package.json`). `@types/node` was aligned to the Node 24
runtime (zstd/sqlite). All tests run against temp-directory fixtures and mocks;
no production `~/.paseo`, `~/.dsh` or `~/.gemini` data is touched.

2026-12-09 (v0.3.3 maintenance): moved the last deprecated React Native client
compatibility import to the supported `client/ui` entry (the old alias only
re-exported the UI module and is scheduled for removal), so every client surface
imports from the supported entry. The SDK moved to
`@getpaseo/plugin@0.20.3` / `@getpaseo/client@0.20.3` and
`requirements.paseo` to `>=0.20.3`; compatibility tests now accept
0.20.3/0.21.0/1.0.0 and reject 0.20.2 and older. The archived-cleanup screen
copy is unified in Chinese (labels, hints, confirmations, toasts, result
statuses, repair action descriptions and accessibility labels); diagnostic text
from the server (audit warnings and error messages) is shown verbatim in its
original language. Orphan-workspace session repairs now append every executed
outcome (repaired/skipped/failed) to `audit-log.jsonl` with the source
`consistency_repair`, the session id, the native session id, the workspace id,
the timestamp and the result, without changing the repair decision logic; dry
runs and calls without an archive API still write nothing.

2026-12-14 (W3, Paseo 0.21.3 upgrade): removed the LAST direct read of Paseo
private storage — the read-only `projects/workspaces.json` projection. The SDK
moved to `@getpaseo/plugin@0.21.3` / `@getpaseo/client@0.21.3` (zod `^4.6.7`)
and `requirements.paseo` to `>=0.21.3`; compatibility tests now accept
0.21.3/0.21.4/1.0.0 and reject 0.21.2 and older.

- `server/paseo/gateway.ts` gained `resolveWorkspaceStatuses(paseo, ids)`:
  active membership comes from a complete pagination of the official
  `paseo.workspaces.list` (`includeBackground: true` top level AND filter, so
  background workspaces are never mistaken for missing); every remaining
  unique id is probed through the SAME managed connection's official
  `DaemonClient.listArchivedWorkspaces({ workspaceId, limit: 1,
  includeBackground: true })` with an exact `workspaceId` match. Fail-safe by
  construction: a failed active list marks ALL requested ids `unknown`, a
  failed per-id probe marks only that id `unknown` — neither is ever reported
  as `missing`. Unsafe ids and pagination stalls also degrade to `unknown`.
- `server/audit/reconciler.ts` resolves only the unique workspace ids
  referenced by non-archived agents through that gateway method; `active` and
  `unknown` memberships never produce orphans, and an unexpected resolver
  failure withholds all workspace orphans with a warning. The
  `readWorkspaceRecordsWithDiagnostics` dependency override is gone.
- `server/storage.ts` keeps only `resolvePaseoHome` (plugin-owned queue/audit
  paths and local daemon discovery still need it); the workspace record
  interfaces and readers were deleted. No source or test reads
  `projects/workspaces.json` anymore.
- The sidebar entry, screen title and Command Center item are unchanged.
  (Superseded later the same day by the phase-2 entry below: the entry moved
  to the sidebar footer and was renamed 归档清理.)

2026-12-14 (phase 2, sidebar footer + rename): the entry now lives at the
sidebar BOTTOM alongside account management, matching the Paseo 0.21.x native
layout, and every user-visible entry title is unified to 归档清理 so it never
collides with the native footer's 已归档 view. (Superseded the same day by the
phase-3 entry below: the footer row was removed and the entry moved into
Settings → Plugin settings.)

- `index.client.tsx` — `addSidebarHeaderItem` → `addSidebarFooterItem` (same
  `{ id, title, Component }` contribution shape, verified against the installed
  0.21.3 `dist/client/contracts.d.ts:293-294`); `addScreen`, the footer item and
  `addCommandCenterItem` titles are all 归档清理. The ids `archived-cleanup` /
  `open-archived-cleanup` and the Command Center keywords are unchanged, so
  external references and existing contracts stay intact.
- `client/sidebar-entry.tsx` — `SidebarRow label` 已归档 → 归档清理 (id, icon,
  active detection and openScreen target unchanged).
- The cleanup screen's internal session-list section heading 已归档会话 stays
  as-is: it names the listed content, not the entry, and does not collide with
  the native view. Loading/empty/toast/accessibility copy is likewise unchanged.
- Tests: new `tests/ui-structure/sidebar-footer.structure.test.tsx` proves
  contribute() registers through `addSidebarFooterItem` (never
  `addSidebarHeaderItem`), the unified titles, stable ids/keywords, cleanup
  releasing every registration, and the rendered footer row label 归档清理;
  the existing sidebar structure test also asserts the new label.

2026-12-14 (phase 3, settings screen + mobile 0.21.2): the persistent sidebar
footer row is gone. The cleanup screen is now registered with
`addSettingsScreen` (`{ id: "archived-cleanup", title: "归档清理", icon:
"Trash2" }`), so the entry lives in **Settings → Plugin settings**, and the
global Command Center item (`Ctrl+K`) opens that settings screen through
`openSettings("archived-cleanup")` instead of `openScreen`.
`client/sidebar-entry.tsx` was deleted. The screen's batch cleanup, restore and
consistency-audit behavior is unchanged.

- `requirements.paseo` relaxed from `>=0.21.3` to `>=0.21.2` so the 0.21.2
  mobile app loads the plugin again. Compatibility tests now accept
  0.21.2/0.21.3/0.21.4/1.0.0 and reject 0.21.1 and older. The host-compile gate
  still runs against the installed 0.21.3 desktop host.
- Tests: `tests/ui-structure/settings-entry.structure.test.tsx` proves
  contribute() registers only `addSettingsScreen` (strictly never
  `addSidebarHeaderItem` / `addSidebarFooterItem` / `addScreen`), the Command
  Center calls `openSettings("archived-cleanup")` (never `openScreen`), the
  cleanup removes the command before the settings screen, and the registered
  component renders cleanly with the settings-page `PluginSurfaceProps`
  contract.

2026-12-14 (v0.6.0, post-audit batch B2): the restore (unarchive) flow was
removed by decision and the remaining cleanup/audit path was modernised. The
four-category consistency audit, the ghost-session archive repairs
(`orphanWorkspaceAgents`, `crossHostOrphanChildren`) and the six provider
hard-delete adapters are unchanged in behaviour.

- Restore removal: `archived-cleanup.unarchive` RPC, `unarchiveArchivedSessions`
  service, the gateway's `reloadAgent` / `restoreWorkspace`, the
  `unarchive_rpc` audit source, the screen's restore button and its tests are
  gone. Paseo core owns unarchiving. The retired `antigravity-forms` provider
  alias (zero archived sessions on every online host) was removed from the
  adapter, registry comments and fixtures; `antigravity` is the only
  Antigravity provider id (the daemon config may still carry the alias for
  executable resolution).
- Cross-host reclaim is driven by the official `agent.archive.after` hook
  (`index.server.ts`), which hands the plugin the daemon-backed
  `context.paseo`; `SessionObserver` lost its `onArchived` callback and the
  gateway lost `getBackgroundApi()` (one less `PaseoApi` instance).
- Consistency repair and cleanup run only as server-side single-flight background
  operations (`op.start` audit/repair/cleanup). The former synchronous
  `archived-cleanup.repair` / `archived-cleanup.cleanup` RPCs and their
  `MAX_BATCH_SIZE` (200) / 20-second sync budgets were removed (240-J-r2 / 240-J).
  Confirmation is validated by the op.start repair schema and again by
  `OperationManager.start`: every confirmation array is capped at
  `MAX_OPERATION_TARGETS` (2000), `dryRun:false` hard deletion requires non-empty
  `confirmTargetIds`, and persisted residuals additionally require valid
  `confirmResidualRefs` (`recordId` + positive integer `generation`). Background
  repair has no wall-clock, hard-delete or archive count budget; it stops
  starting new targets on cancel or plugin dispose, and the settings screen
  submits the whole selection at once.
  The layer-3 shared-session guard re-reads the live list through one observation-gated
  reader (`createLiveListReader`) reused across items while healthy/quiescent (TTL 2s),
  and re-verifies each concurrent/batch target immediately before its irreversible delete;
  the `uncleanedNativeResiduals` branch short-circuits when that list is unavailable.
- Ephemeral ownership is scoped per provider family
  (`NativeSessionOwnership`, built by `createNativeSessionOwnership`): a raw
  session id reused by an unrelated provider no longer hides a real orphan.
- `opencode --version` is probed once per process window
  (`createOpenCodeVersionProbe`, 10-minute TTL, failures never cached) instead
  of once per deleted session.
- Shared `server/adapters/sqlite.ts` replaces the duplicated `node:sqlite`
  type stubs (the repo is on `@types/node@^24`, which declares the module).
  Codex/OpenCode/Claude/Devin extract their native ids through
  `unwrapNativeSessionId`. The thin `server/provider-delete.ts` facade and
  the unused `paseoRecordExists` hook were deleted; the cleanup service calls
  the registry directly.
- Client: the 991-line screen is split into `client/cleanup-screen.tsx`
  (orchestrator), `client/audit-section.tsx` and `client/archived-list.tsx`.
  The former `client/batch.ts` (`CLIENT_BATCH_SIZE = 25`, `submitInBatches`) was
  removed with the last synchronous repair RPC by dispatch 240-J-r2. The nested `ScrollView` was
  replaced by a plain `View`: the host settings page already wraps plugin
  settings screens in its own scroll container (`PageLayout`,
  `settings-detail-scroll-body`). The live subscription reloads the list only
  when a session's `archivedAt` changes or a record is removed; streaming
  updates of active sessions are ignored.
- Not done (reported to main control): reusing the SDK's
  `resolveSpawnInvocation` in `server/run-command.ts` is blocked by the
  canonical UI-structure test gate, which only doubles `@getpaseo/plugin` and
  `@getpaseo/plugin/client` and rejects any runtime import of
  `@getpaseo/plugin/server` from server code (CANON-V3-R2 §2.4). The
  hand-written Windows `.cmd`/`.bat` quoting, POSIX process-group kill and
  `taskkill /T /F` therefore stay as they were. (Superseded by the v0.6.1
  entry below: the vitest gate split unblocked the SDK process primitives.)

2026-12-14 (v0.6.1, Paseo 0.21.4 forward-compatibility + 0.21.3 defect fixes):
`requirements.paseo` stays `>=0.21.2` and the SDK stays `0.21.3`. On 0.21.2
hosts the official workspace list is unavailable, so `resolveWorkspaceStatuses`
degrades EVERY workspace id to `unknown` and the fail-safe protection applies;
the real workspace-orphan audit requires 0.21.3+.

- Gateway lean client: the managed connection now uses `createLeanHostClient`
  (`@getpaseo/client/node/lean`). Envelope-level protocol parsing tolerates
  `projectId: null` in responses such as `workspace.archive.list.response`
  (Paseo 0.21.4 projectless workspaces) instead of rejecting them through the
  full up-front Zod/AOT validator, and lowers the plugin process's cold-start
  memory. `DaemonClientCore` exposes the same public surface as `DaemonClient`,
  so the derived `GatewayDaemonClient` / `GatewayDaemonEvent` types and the
  disconnect/reconnect lifecycle are unchanged (regression-tested in
  `server/paseo/gateway-lean.test.ts`).
- `PaseoAgentRecord` extracts and passes through `waitingOn` (number|null) and
  `backgroundWork` (protocol summary|null). `evaluateArchiveSafety` protects
  any session — target or unarchived descendant — with `waitingOn > 0` or
  `backgroundWork.count > 0` (fail-closed), and `archiveAgentSafely` returns
  `skipped` ("already archived") when `ref.refresh()` shows a non-null
  `archivedAt`, so concurrent callers never archive twice.
- Local daemon discovery uses the official `parseHostTarget` /
  `isLocalHostTarget` (`@getpaseo/protocol/host-target`, now an explicit
  dependency) instead of the loopback-only regex: `unix://`, `pipe://`,
  `\\.\pipe\…` and protocol-headed loopback (`tcp://`, `ws://`) listens are
  accepted; SSH, relay/pairing and every non-local remote target are refused.
- Client (historical v0.6.1 note): hard-delete confirmation once submitted the
  previewed targets in serial `CLIENT_BATCH_SIZE` (25) batches via
  `submitInBatches`, clamped to `MAX_BATCH_SIZE`. Those helpers and the
  synchronous repair RPC were removed by dispatch 240-J-r2; the current screen
  submits the whole selection through one background `op.start` repair operation.
  The live `useAgents`-equivalent subscription now
  uses `filter: { includeArchived: true, includeBackground: true,
  includeInternal: false }`, aligned with the server's `FULL_AGENT_FILTER`.
- Vitest gate split: `uiStructureAliases()` now applies ONLY to
  `tests/ui-structure/**` through `vitest.ui-structure.config.ts`
  (`npm run test:ui-structure`); the main `vitest.config.ts` runs the regular
  suites against the real installed SDK without the doubles.
  `redirects.mjs` and the alignment guard are unchanged. `npm test` chains
  both configs.
- `server/run-command.ts` default production path reuses the SDK's public
  `spawnProcess` (Windows command-script handling, argv quoting, PATH-only
  bare-name resolution and the `NoDefaultCurrentDirectoryInExePath=1`
  baseline) and `terminateProcess` (Windows `taskkill /T /F` retry
  semantics). POSIX keeps `detached: true` + `process.kill(-pid)` whole-group
  SIGKILL because the SDK's `terminateProcess` only kills the single PID, not
  the process group; the injectable `primitives` unit-test path is preserved.
- `scripts/release.mjs` runs the FULL workspace checks (typecheck,
  build:check, test incl. test:ui-structure) AFTER the idempotent tag check,
  aligned with plan-checklist / remote-workspaces-sidebar;
  `scripts/release-selftest.mjs` covers the new gate order.
- zod pinned to `4.6.7` (was `^4.6.7`).

2026-12-16 (post-audit hardening, task 1B): the active provider list is now
FIVE — codex, opencode, claude, dsh/dsh-managed, antigravity.

- Devin adapter removed by explicit user authorization: `server/adapters/devin.ts`
  and its tests are deleted, the registry entry is gone, and every test fixture
  moved to active providers. Retired/unknown providers keep the fail-safe
  semantics: `deleteProviderSession` returns `unsupported` without throwing,
  spawning a CLI or touching the disk (explicit boundary test in
  `server/adapters/retired-provider.test.ts`). The plugin still only cleans up
  and scans/repairs ghosts; single-session restore stays removed.
- A2-ASC-3: the opencode "CLI uninstalled + database gone → missing" verdict now
  additionally requires `~/.local/share/opencode/storage/` to be absent or
  provably free of any file/symlink residue (recursive, fail-closed: any
  residue or any scan error other than ENOENT/ENOTDIR keeps the Paseo record
  and surfaces the launch error).
- A2-ASC-4 (historical; the synchronous limits were removed by dispatch
  240-J-r2): archiving repairs (`orphanWorkspaceAgents`,
  `crossHostOrphanChildren`) once used `ARCHIVE_REPAIR_BATCH_LIMIT` (50) and
  the shared `repairBudgetMs` (20s) budget. Current background repair has no
  such count/time budget: every eligible target is attempted unless cancelled
  or the plugin is disposed. `archiveAgentSafely`
  accepts an optional batch-prefetched real-time full agent list (ONE
  `gateway.listAgents` fetch per executed archive batch instead of one per
  target); the guard keeps the per-target `refresh()` and descendant
  protection, and marks each successfully archived target in the shared local
  copy. A failed prefetch fails the archive targets closed. Without the
  parameter the original per-target behavior is unchanged (cross-host
  reclaim).
- `requirements.paseo` raised from `>=0.21.2` to `>=0.21.4` — the cross-platform
  floor min(PC 0.21.5, mobile 0.21.4). `resolveWorkspaceStatuses` keeps its
  fail-safe `unknown` protection as defense in depth; only the outdated 0.21.2
  narrative was removed. SDK aligned to `@getpaseo/plugin` / `@getpaseo/client`
  / `@getpaseo/protocol` `0.21.5` (package.json and lockfile). Compatibility
  tests now accept 0.21.4/0.21.5/1.0.0 and reject 0.21.3 and older.

2026-12-17 (Impl-3, A-ASC-1 IPC unification + fleet floor): the hand-written
`DaemonTransport` in `server/paseo/local-transport.ts` (send drain wait, close
code/reason normalization, binaryType, early-close error suppression — about
100 lines duplicating the official wrapper) is replaced by the official
`createWebSocketTransportFactory` from
`@getpaseo/client/internal/daemon-client-websocket-transport` with only a custom
`createConnection` dial function, the same shape as antigravity-accounts
(`server/paseo-client.ts`) and dsh-orchestrator (`server/local-daemon.ts`).

- The upstream 21b2705 dial shape is unchanged: fixed `ws://localhost/ws` URL,
  `createConnection: () => net.connect(socketPath)`, `maxPayload` 100 MiB
  (required on Windows named pipes with Node >= 24 autoSelectFamily).
- `socket.once("close", () => socket.terminate())` (pipe/socket handle release
  even when the peer never answers the close frame) is kept INSIDE the custom
  dial function.
- `withOwnerFallback` is untouched: the one-shot pre-open fallback still decides
  strictly on `!opened` (never on error codes), stays local-only, and the
  official wrapper's ErrorEvent-wrapped errors do not affect that decision.
- `requirements.paseo` raised from `>=0.21.4` to `>=0.21.5` (fleet-unified
  floor). Compatibility tests now accept 0.21.5/1.0.0 and reject 0.21.4 and
  older. OVERVIEW/README narrative corrected: verified against 0.21.5, the
  daemon still writes `local-credential` unconditionally and `paseo.pid` carries
  no `ownerEndpoint` — the legacy listen track is the effective main path; the
  owner track is forward-compatible retention.
- Hard constraints unchanged: Devin stays retired, no single-session unarchive,
  brain/jetbox orphans stay manual-confirmation-only with the UI risk warning,
  and the pre-delete `refresh()` fail-closed liveness check plus symlink safety
  boundaries are untouched. Real OS-level IPC integration tests
  (`local-ipc-integration.test.ts`) and the gateway suite re-run green against
  the unified transport.
