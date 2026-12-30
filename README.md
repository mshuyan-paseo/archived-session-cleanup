# Archived session cleanup

`archived-session-cleanup` is a local Paseo plugin (manifest id
`archived-session-cleanup`) that adds an **归档清理** (Archive cleanup) settings
screen under **Settings → Plugin settings** and a global Command Center entry
(`Ctrl+K`). It reviews archived Paseo sessions, permanently deletes selected
sessions after native/Paseo safety checks, and runs a read-only consistency
audit with preview-and-confirm repairs.

The plugin only deletes native provider data and Paseo records. It never
deletes a working directory and never restores/unarchives a session (Paseo core
owns unarchiving). This document describes the current architecture (see
`OVERVIEW.md` Version notes for release history). Historical changes and
retired components are kept only in the clearly marked section at the end.

## Install and update (Git-managed)

Paseo manages the installation from the Git repository. Do not edit or modify files inside the managed installation: Paseo owns that folder and replaces it on update. Install/update through the Paseo CLI on each daemon host:

```powershell
paseo plugin install git@github.com:mshuyan-paseo/archived-session-cleanup.git
paseo plugin ls archived-session-cleanup
paseo plugin update archived-session-cleanup
```

Pin a released tag or branch when needed with `--ref <branch-or-tag>`, for
example `paseo plugin install git@github.com:mshuyan-paseo/archived-session-cleanup.git --ref main`.
The manifest declares `build: [["npm", "ci", "--omit=dev"]]`; Paseo runs that
build step for managed installations. A Git-managed installation is refreshed
with `paseo plugin update`, not by copying files into the daemon home.

Archives belong to the selected daemon, not to the viewing app. When multiple
connected hosts run the plugin, Paseo shows a host picker; cleanup only affects
the selected host. The daemon and every viewing app must satisfy
`paseo-plugin.json` `requirements.paseo` (`>=0.23.0`).

## What the user sees

- **已归档会话** list: select individual or all archived sessions, review
  inline or batch confirmation, start one background cleanup, follow live
  progress, and cooperatively cancel. Cancellation stops starting new targets;
  already-admitted targets settle truthfully. Targets that never started stay
  selected with a 「继续清理剩余 N 项」 banner that resubmits only the remainder.
- **Cleanup result rows** are receipt-aware:
  - `deleted`: provider data was verified absent and the Paseo record was
    deleted;
  - `not_found`: neutral "record no longer exists", never phrased as cleaned;
  - `needs_attention`: shows the redacted reason and blocking residue
    locations;
  - `deleted_with_ancillary_residue`: the session was deleted but ancillary
    provider data remains; a persistent notice explains that it is not
    auto-deleted and points to 一致性体检;
  - **partial deletion** (`partialDeletion: true`): the native provider data
    was already permanently deleted, but Paseo-side finish was cancelled,
    refused by a live re-check, or failed. The UI never shows the generic
    「已取消，未完成」 wording in that case; it states clearly
    「原生数据已永久删除，Paseo 记录保留，重试仅完成剩余收尾」 in the row, the
    dedicated persistent partial-deletion card, and the terminal toast. The
    same row survives the list refresh because the Paseo record is still there.
- **Interrupted-cleanup recovery banner**: after a process crash or abnormal
  restart, a durable unfinished archived-cleanup intent is reconciled read-only
  and exposed as 「上次清理被中断」 with known progress and each target's real
  observed state (`completed` / `partial_deletion` / `native_present` /
  `not_started` / `no_native_persistence` / `native_deletion_unconfirmed` /
  `paseo_missing_native_present` / `unknown`). Recovery may land after the
  screen mounted: a read-only server subscription
  (`archived-cleanup.op.recovery`) signals the client to perform a controlled
  `op.status` refresh on the same mounted screen, and unmount fully releases
  the subscription. Nothing is automatically deleted from this banner.
- **一致性体检** panel: four issue classes with counts and warnings, dry-run
  previews, explicit confirmation for irreversible classes, read-only
  「重新检查」 for `needs_attention` residuals, and result rows/summaries.
- **Layout**: the settings screen renders a plain `View`; the host settings
  `PageLayout` owns vertical scrolling on desktop, web, iOS and Android. There
  is no nested `ScrollView` or self-drawn text/box component. Host-native
  `SettingsCard` / `SettingsRow` / `SettingsAction` rows wrap long reasons and
  paths on compact mobile layouts.

## Current runtime architecture

### Entry points and RPC surface

- `index.client.tsx` registers the settings screen (`addSettingsScreen`, id
  `archived-cleanup`) and the Command Center item that calls
  `openSettings("archived-cleanup")`. Client UI lives in
  `client/cleanup-screen.tsx` (orchestration/state), `client/archived-list.tsx`,
  `client/audit-section.tsx` and `client/outcome.ts` (receipt-aware wording).
- `index.server.ts` wires the daemon-side plugin: one Paseo gateway, the v2
  residual ledger, the durable archived-cleanup intent journal, the session
  observer, cross-host reclaim, the single-flight `OperationManager`, startup
  recovery, and five RPC handlers registered through `handleSanitized`
  (`server/rpc-sanitize.ts`):
  - `archived-cleanup.list` (read-only archived list);
  - `archived-cleanup.residual.recheck` (read-only single-target inspect);
  - `archived-cleanup.op.start`, `archived-cleanup.op.status`,
    `archived-cleanup.op.cancel` (the ONLY mutating path, background-only).
- The only subscription is the read-only recovery signal
  `archived-cleanup.op.recovery` (`operationRecoverySubscription`): event
  `{ type: "recovery_available", operationId }` asks the client to refresh
  `op.status`; it never carries authority to mutate or delete. It is
  registered through `handleSanitizedSubscription` (same redaction funnel as
  RPCs) and cleaned up on release/abort.
- There are no synchronous cleanup, audit, or repair RPCs. `op.start` returns
  a snapshot in well under the host's 30-second RPC timeout; the client polls
  `op.status` with a serial 500ms `setTimeout` chain and adopts a running task
  when the screen remounts. `OperationManager` enforces single-flight, validates
  every irreversible confirmation gate at entry, and copies snapshots deeply.
  `MAX_OPERATION_TARGETS` (2000) bounds the submitted target/confirmation
  arrays; there is no wall-clock or batch-count truncation. Cancellation is
  cooperative via `AbortSignal`. `dispose()` aborts admitted work and waits at
  most `OPERATION_DISPOSE_WAIT_MS` (5 seconds); on timeout it only logs a
  sanitized warning and never kills a child, fakes a terminal state, or claims
  lossless shutdown. Durable `purging` intents are what make the leftover work
  recoverable and visible after restart. R137 r2: a monotonic
  `acceptedOperationEpoch` increments whenever a real operation passes entry
  validation and is admitted (running OR terminal); a late startup recovery
  report is rejected permanently after that and can never overwrite the newer
  snapshot, `cleanupResults` or `cleanupSummary`.
  Every registered RPC and the recovery subscription explicitly declares
  `permissions: ["daemon.manage"]` (R223). Background work always uses the
  long-lived (0.23.0+) `server.paseo` service API; the former 0.22.4 legacy
  capture fallback is removed and a host without `server.paseo` fails closed
  at contribution time. Handler `context.paseo` is caller-scoped and is only
  used for awaited reads inside that handler.

### Paseo gateway and observation

- `server/paseo/gateway.ts` is the single Paseo communication module. Local
  full lists, per-target cleanup refresh (`refreshLocalAgent`) and observation
  use the managed lean connection
  `createLeanHostClient` (`@getpaseo/client/node/lean`, SDK pinned `0.23.1`)
  with complete pagination and the `projectless_workspaces` opt-in, so archived,
  projectless, background and active sessions are all observed consistently.
  R223/R237 keep this connection deliberately: Paseo 0.23.1's plugin
  `server.paseo` service client does not advertise `projectless_workspaces`
  (`SDK_CLIENT_CAPABILITIES` omits it), so the host filters projectless
  records from its lists, archive queries, subscription events and exact-id
  fetch. The cleanup guard's read-only `refreshLocalAgent` (`ref.refresh()`
  → `fetch_agent_request`, never `reload()`) therefore also rides this
  connection; retiring it is deferred until upstream includes that capability
  for plugins or exposes a public opt-in. R237 also pins immutable
  `created_at ASC` (`id ASC` tie-break) on every full-agent page because the
  0.23.1 keyset pager defaults to mutable `updated_at DESC`; incomplete
  pagination (missing/repeated cursor, page cap, transport failure) fails
  closed instead of feeding a partial list to cleanup/share protection, and
  the `MAX_PAGES` cap counts the first page (no 1001st-page fetch). Because
  0.23.1 `workspaces.list` exposes no immutable sort key (only mutable
  `status_priority`/`activity_at`/`name`/`project_id`), workspace membership
  keeps the batched active scan and rechecks every requested id it did not
  hit with the exact read-only `fetch_workspace_request`
  (`daemon.fetchWorkspace(id)`) on the same managed connection before any
  archive probe or `missing` verdict; an exact failure or unexpected
  descriptor is fail-closed `unknown`. Observation `resync` and reconnect
  snapshot failures reuse the same bounded exponential backoff retry.
  `deleteAgent` uses the same managed connection and resolves only after the
  daemon's `agent_deleted` acknowledgement. Observation init retries with
  capped exponential backoff until the daemon is ready and never duplicates
  listeners; bounded shutdown awaits handle release and logs at most one
  sanitized warning instead of raw SDK `console.error`/AggregateError output.
- `server/paseo/local-daemon.ts` and `server/local-daemon-connection.ts` own
  local-only daemon discovery and transport. They prefer the owner IPC endpoint
  published in `paseo.pid` when present, fall back to the validated local
  listen address, refuse remote targets, and re-read discovery on reconnect.
- `server/state/session-observer.ts` keeps a pure in-memory index of live
  agents (snapshots, `agent_update`, and the read-only `agent.create.after` /
  `agent.open.before` hooks). Normal observation does no disk I/O. The single
  bounded exception is resurrection revocation: if a live agent reappears while
  the v2 ledger still holds a revocable `pending` / `needs_attention` residual
  for that agentId, a serialized CAS `revokeForAgent(agentId,"resurrected")`
  command is issued. A `purging` record is never revoked; a revocation that
  arrives while the record is still `purging` is remembered in
  `deferredRevocations`. `hasDeferredRevocations()` exposes that state.
- `server/state/revocation-convergence.ts` is the real production driver for
  `flushResurrectionDequeues()`: observation events and settled cleanup/repair
  batches schedule a coalesced, non-blocking microtask flush, and an unref'd
  periodic timer (default 15s) retries only while deferred revocations remain.
  `flushResurrectionDequeues()` keeps still-purging ids deferred and revokes
  them as soon as the gate withdraws the row back to `pending`, even if no new
  observation event arrives. `index.server.ts` also wires
  `OperationManager.onOperationSettled` so EVERY terminal background operation
  (audit/repair/cleanup) triggers a convergence pass, in addition to the
  cleanup service's `onBatchSettled` hook; the driver is disposed on unload.
- When an external `agent_deleted` is observed, `handleDeletion` enqueues a
  residual into the v2 ledger only if no other live session shares the native
  session (layer-1 protection, family-scoped canonical id aliases) and the
  provider supports hard deletion. This plugin's own delete uses a one-shot
  `markOwnDeletion` / `clearOwnDeletion` receipt so its echo is not enqueued.
  Observed agents with `agent.archive.after` trigger cross-host child reclaim
  through the guarded archive path.

### RecordEngine and irreversible gates

- `server/cleanup/record-engine.ts` is the ONLY owner of irreversible deletion.
  The single `commitGate` (`server/cleanup/commit-gate.ts`) persists intent or
  re-checks cancellation/stage/guard, then in one synchronous section checks
  `isStillAllowed` against observer memory before calling the executor.
- `cleanupArchived(record)` flow: read-only `inspect` → live guard → `commitGate`
  (PURGE) → provider `purge` → fresh read-only `inspect` → second live guard →
  `commitGate` (DELETE_PASEO) → `deleteAgent` → append-only audit. A fresh
  `inspect` is the sole cleanliness authority; purge reports, exit codes and
  exceptions never decide cleanliness. If native cleanup cannot be verified,
  Paseo record is retained.
- `cleanupResidual(recordId,generation)` is the ledger-backed equivalent for
  externally deleted Paseo records whose native data remains. The v2 ledger
  records only `pending`, `purging` (with `activeAttemptId`) and `needs_attention`
  (redacted reason + residue locations). Every mutation is a CAS command keyed
  by `recordId + generation`, serialized and written atomically; a failed write
  never mutates the committed snapshot.
- `cleanupEphemeral(target)` handles ownerless derived residues (Antigravity
  zero-step conversations via the official lifecycle CLI behind a live
  zero-step probe, manual-only stale `brain_orphan` / `jetbox_tmp_orphan`
  helpers, and DSH header-only shells) through the same gate and fresh inspect.
- `cleanupArchivedBatch` is only a per-target loop for Antigravity scheduling
  slices (25 ids). Each target still performs its own inspect, guards, both
  commits and official CLI invocation; a `beforeRecord` hook persists durable
  purging intent just in time before each target may start.
- Provider lifecycle adapters under `server/adapters/` cover five active
  providers: Codex, OpenCode, Claude Code, DSH (`dsh` / `dsh-managed`) and
  Antigravity. Each exposes only `inspect(target)` and `purge(target)` behind
  the frozen lifecycle contract plus provider-specific launch resolution.
  Cleanliness rules include strict id validation before path joins, symlink and
  root-containment refusal, Claude sibling/file-history/tasks cleanup before
  the transcript anchor, OpenCode DB-row verification and part-before-index
  removal, DSH SQLite-backend refusal, Codex read-only `threads` inspection and
  official CLI purge, and Antigravity summary-row/conversation blocking rules.

### Honest partial deletion (ASC-1 / R137)

- `server/cleanup/types.ts` defines `RecordReceipt` (including
  `providerDeleted`, `paseoDeleted`, `nativeClean` and the optional
  `partialDeletion` marker) and `AuditEntry` (including
  `providerDeleted`/`paseoDeleted`/`partialDeletion` on every engine row).
  `RecordReceipt.partialDeletion` is emitted explicitly by archived cleanup
  (`true` for a confirmed partial deletion, `false` for a completed/untouched
  archived target). Residual and ephemeral cleanup receipts keep the historical deletion booleans and may omit `partialDeletion` (undefined = not applicable
  or legacy, never inferred as partial). On `DeletionAuditEntry` all three
  deletion booleans are optional: archived-cleanup, residual/ephemeral engine,
  consistency-repair and instant-skip rows written since R137 populate them,
  while `cross_host_reclaim` rows are archive-only host/child events and omit these optional deletion booleans; historical lines also omit them.
- `cleanupArchived` sets `partialDeletion: providerDeleted` whenever the native
  purge already committed but the second guard refused, the DELETE_PASEO gate
  was cancelled/refused (`not_allowed`), or `deleteAgent` threw. A fully
  completed row records `providerDeleted: true, paseoDeleted: true,
  partialDeletion: false`; rows before any native deletion record false.
- `server/service.ts` projects `CleanupResult.partialDeletion` and builds a
  `cleanupSummary` (submitted/processed/deleted/failed/skipped counts,
  `providerDeletedCount`, `paseoDeletedCount`, `partialDeletionCount`, and the
  exact `providerDeletedAgentIds` / `partialDeletionAgentIds`). The operation
  snapshot carries both `cleanupResults` and `cleanupSummary`.
  `shared/contracts.ts` declares all fields additively so older servers and
  older audit lines without them keep parsing.
- `server/cleanup/runtime.ts` maps engine audit entries into the durable
  append-only JSONL row with the explicit deletion booleans.
  `server/audit/reconciler.ts` and `index.server.ts` likewise write explicit
  facts for consistency-repair and instant skip rows.
- `server/audit/audit-log.ts` persists redacted/500-capped errors, rotates at
  5 MiB keeping two copies, and exports `parseDeletionAuditEntry` /
  `isPartialDeletionAuditEntry`. Historical lines without `providerDeleted` or
  `partialDeletion` load normally and are never retroactively guessed partial.
- `client/outcome.ts` maps partial receipts (and older-server rows with
  `providerDeleted: true` but no explicit marker) to status
  `partial_deletion`, label 「部分删除」, attention/failure tone, and the honest
  message; it never emits 「已取消，未完成」 for them. `client/archived-list.tsx`
  renders the persistent partial-deletion card and `client/cleanup-screen.tsx`
  prioritizes the honest partial-deletion toast over generic cancel/failure
  wording.

### Durable archived-cleanup intent and read-only recovery (ASC-2 / R137)

- Archived cleanup targets still have Paseo records and are not v2-ledger
  residuals. `server/cleanup/archived-intent.ts` therefore writes a separate
  single-job write-ahead intent to
  `PASEO_HOME/plugin-data/archived-session-cleanup/archived-cleanup-intent.json`
  using `server/atomic-write.ts` (unique temp + fsync + rename with bounded
  Windows retries) and serialized in-process writes.
- `cleanupArchivedSessions` (driven by `OperationManager` with the operation id)
  calls `beginJob` BEFORE any target starts and fails closed if the intent
  cannot be persisted. Before writing targets it uses the same single
  persistence authority as the engine's `toEngineArchivedRecord()` —
  `describeArchivedNativePersistence(record)` in
  `server/cleanup/runtime.ts`: only `record.persistence != null` yields
  `hasNativePersistence:true` and a `nativeSessionId` captured from that
  persistence. A `persistence:null` DSH/Antigravity record with only
  `runtimeInfo.sessionId` is journaled explicitly as
  `hasNativePersistence:false, nativeSessionId:null`; the runtime-only id is
  never written as native data. Each target is marked `purging` just before the engine
  may run; each settled result persists `settled`, its outcome, the
  `providerDeleted` / `paseoDeleted` / `partialDeletion` booleans, a sanitized
  error, and processed/succeeded/skipped/failed progress. Normal settlement
  archives the file atomically as `completed` / `cancelled` / `failed` with
  `finishedAt`; a terminal file is not reported as interrupted on restart.
- The journal stores no cwd/title and redacts free-form errors through
  `shared/private-text-redaction.ts` via `shared/sanitize.ts` before writing.
  A corrupt file is isolated byte-exact as
  `archived-cleanup-intent.corrupt-<timestamp>.json`, logged as a sanitized
  warning, and ignored instead of crashing startup.
- On startup `index.server.ts` calls `loadRecovery()`. If the file is still
  `state:"purging"`, `reconcileArchivedCleanupIntent` (in
  `server/cleanup/runtime.ts`) performs a strictly read-only reconciliation:
  it reads the live Paseo list and calls each adapter's `inspect` only. It
  never calls `purge`, `deleteAgent`, or rewrites the intent file. Each target
  gets an explicit assessment and detail. `partial_deletion` is reserved for
  targets that really have native persistence (new journal
  `hasNativePersistence:true`, sealed by the engine-aligned helper above;
  legacy intents without the field fall back to the live Paseo record's
  non-null `persistence`) AND entered the native deletion phase:
  `state:"purging"` (in-flight; `providerDeleted:false` is expected until
  settlement) or `state:"settled"` with recorded `providerDeleted:true` /
  `partialDeletion:true`. A `pending` target is `not_started`; a record with
  `persistence:null` / `hasNativePersistence:false` is `no_native_persistence`
  (never inspected natively, even for legacy r1/r2 intents that recorded a
  runtime-only `runtimeInfo.sessionId` while the live Paseo record still has
  `persistence:null`); a
  settled target that recorded `providerDeleted:false` is
  `native_deletion_unconfirmed` when its native store is currently clean —
  none of those is labelled or worded as a partial deletion. Other values:
  `native_present`, `completed`, `paseo_missing_native_present`, `unknown`.
  The report is exposed on `OperationManager` as a synthetic
  `status:"interrupted"` snapshot (`archivedCleanupRecovery`), and the client
  shows the recovery card. A late report after any real operation was
  admitted is ignored (`acceptedOperationEpoch` lock); `index.server.ts`
  consumes the boolean result and logs “startup recovery restored …” only
  when it was accepted, otherwise it logs that the late recovery was skipped
  and the snapshot was not replaced. `OperationManager`
  notifies `subscribeRecoveredArchivedCleanup` listeners only for an accepted
  recovery landing; the index subscription pushes `recovery_available` late
  or the current snapshot immediately to new subscribers, and its cleanup
  removes the listener. The client `useSubscription` callback only refreshes
  `op.status`; unmount releases it and the alive/host-generation guards drop
  late answers. Recovery is not a running task, does not block new explicit
  work, and nothing is automatically deleted.
- `OperationManager` comments and `REQUIREMENTS.md` REQ-05 state the real
  guarantee: bounded shutdown wait (5s) plus durable `purging` intents and
  read-only restart recovery/reconciliation, not lossless shutdown or
  automatic completion.

### Consistency audit and repair

- `server/audit/reconciler.ts` reports four classes:
  `orphanWorkspaceAgents`, `crossHostOrphanChildren`, `ephemeralOrphans`, and
  `uncleanedNativeResiduals` (read from the committed v2 ledger, including
  `purging` rows as non-confirmable skips). Read failures become explicit
  `warnings`; missing/unreadable storage is never treated as proof of deletion.
- Repairs are background `op.start kind:"repair"` only. Archive repairs
  (`orphanWorkspaceAgents`, verified `crossHostOrphanChildren`) use the
  fail-closed `server/safety/archive-guard.ts` (live `refresh()`, idle/closed
  only, deep-descendant protection). Irreversible classes require a dry-run
  preview plus explicit confirmation (`confirmTargetIds`, plus authoritative
  `confirmResidualRefs` `{recordId,generation}` for residuals). Execution uses
  the same engine gates and writes every executed row to `audit-log.jsonl`.
- Cross-host child reclaim runs from the official `agent.archive.after` hook
  through the same guarded archive path and records every outcome, including
  offline/skipped hosts, in the audit trail.

### Privacy, redaction and persistent files

All logs, user-visible errors, RPC diagnostics and durable audit errors go
through the repository funnel `shared/sanitize.ts`, which delegates to the
fleet shared redaction module `shared/private-text-redaction.ts`. Credentials,
tokens, e-mail addresses and absolute paths are redacted before the strict
500-character cap; structured functional ids stay intact. The module is
synced from the shared redaction master and is not this plugin's private
regex collection.

| File (under daemon `PASEO_HOME/plugin-data/archived-session-cleanup/` unless noted) | Purpose |
| --- | --- |
| `residual-ledger.v2.json` | Committed CAS ledger of residual native cleanup: `pending` / `purging` / `needs_attention`. Legacy queues are migrated once behind byte-exact backups. |
| `archived-cleanup-intent.json` | Single-job durable archived-cleanup `purging` intent, progress, per-target outcomes; terminal states are archived here and interrupt recovery reads it. Corrupt copies are isolated as `archived-cleanup-intent.corrupt-*.json`. |
| `audit-log.jsonl` (plus rotated `.1` / `.2`) | Append-only redacted audit rows for irreversible repairs/cleanups, recovery inspections, cross-host reclaim and host-level warnings. Archived-cleanup/residual/ephemeral engine rows, consistency-repair rows and instant-skip rows written since R137 carry explicit `providerDeleted` / `paseoDeleted` / `partialDeletion`; `cross_host_reclaim` rows are archive-only host/child events and omit these optional deletion booleans; old rows without them remain readable and are never guessed partial. |
| `plugins/` (Paseo-managed) | Paseo owns Git/npm/registry plugin installation; the plugin never writes there. |

### Source map

- `server/cleanup/record-engine.ts`, `server/cleanup/commit-gate.ts`,
  `types.ts`, `runtime.ts`, `server/cleanup/ledger.ts`, `migration.ts`,
  `archived-intent.ts` — engine, gates, contracts,
  runtime composition, v2 ledger and durable archived intent.
- `server/service.ts` — archived-cleanup scheduler projection, summary,
  intent-journal progress, settled-batch hook.
- `server/operation-manager.ts` — single-flight background operation snapshots,
  cancellation/dispose bounds, recovered-interrupted snapshot reporting.
- `server/audit/audit-log.ts`, `reconciler.ts`, `cross-host-children.ts` —
  durable audit format/parser and consistency audit/repair.
- `server/paseo/gateway.ts`, `local-daemon.ts`, `local-transport.ts`,
  `server/local-daemon-connection.ts`, `server/storage.ts` — Paseo access.
- `server/state/session-observer.ts`, `revocation-convergence.ts`,
  `warning-throttle.ts`, `cross-host-reclaim.ts` — observation, protection
  layers, deferred revocation convergence and reclaim.
- `server/adapters/` — five provider lifecycle adapters and registry;
  `server/run-command.ts`, `provider-launch.ts`, `command-resolution.ts`,
  `env.ts`, `atomic-write.ts` — execution and platform utilities.
- `shared/contracts.ts`, `shared/sanitize.ts`,
  `shared/private-text-redaction.ts`, `shared/version.ts` — wire contracts,
  redaction funnel/master and version surface.
- `scripts/check-*.mjs`, `tests/ui-browser/verify-ui.mjs`,
  `tests/ui-structure/`, `client/*.test.*`, `server/**/*.test.ts` — gates and
  tests (synthetic temp-directory fixtures only; no real session data touched).

## Development and verification

Clone the repository into a folder outside the daemon home; do not develop or
commit inside Paseo's managed `plugins/` installation. The repository's tests
run with `vitest` and `node --test`; the native-adapter suites and sanitizer
probe require a Node runtime that provides `node:sqlite` and zstd (Node 23.8
or newer; validated here with Node 24):

```powershell
npm ci
npm run typecheck
npm run build:check
npm test
npm run check:requirements
npm run check:docs
npm run check:log-sanitize
```

`npm test` runs `vitest run`, the UI-structure suite (`test:ui-structure`) and
the real headless-browser `verify:ui` suite. `npm run check:log-sanitize`
verifies the package's declared sanitizer probes; all `scripts/check-*.mjs`
gates are expected to pass before a push. Tests and builds never install,
update or reload a production plugin and never restart Paseo.

## Retired and historical components

This section is history only. The following were real in earlier versions but
are NOT part of the current runtime; do not look for or wire them today.

- Pre-Git-managed installations copied files manually into the user plugin
  directory and relied on `paseo plugin reload` for edits. That workflow is
  retired; Paseo now manages installation/update from Git and owns the managed
  folder.
- Early architecture lines used `server/ledger/` (disk ownership ledger),
  `server/guard/` (lifecycle hooks, DSH soft-archive sync and a 60s calibration
  timer), `server/paseo-cli.ts`, `server/workspace-restore.ts`,
  `server/provider-delete.ts` (facade), `client/visibility/`,
  `client/batch.ts` and `client/sidebar-entry.tsx`. All were removed or
  replaced by the gateway/observer/record-engine design above.
- The old bounded queue `server/state/pending-native-cleanup-store.ts` and its
  `pending-native-cleanups.json` file were replaced by the committed v2 ledger;
  legacy files are only read for one-time migration behind a byte-exact backup
  and are never the current store.
- Old provider sets included a Devin adapter and a six-provider list, plus
  three-state `deleteProviderSession` / `deleteNativeBatch` methods. Devin is
  retired, the three-state deletion surface was removed, and only the five
  active providers listed above remain on the lifecycle `inspect`/`purge`
  surface.
- Restore/unarchive RPCs and UI actions were removed in v0.6.0; Paseo core
  owns unarchiving. Synchronous cleanup/audit/repair RPCs, client 25-id
  batching, `MAX_BATCH_SIZE`, `ARCHIVE_REPAIR_BATCH_LIMIT`, `repairBudgetMs`
  and timer-driven native hard deletion were retired by later dispatches.
- Detailed dated release history lives in `OVERVIEW.md` 「Version notes」 and
  `REQUIREMENTS.md`; those entries are historical records, not current
  operating instructions.
