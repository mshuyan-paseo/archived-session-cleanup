# Archived session cleanup plugin

This is a local Paseo plugin that adds an `Archived cleanup` screen and a global Command Center
entry. It is intentionally separate from the Paseo application source so an official Paseo update
does not remove the feature.

The installed copy lives in the user plugin directory. Reload it from the daemon host:

```powershell
paseo plugin reload archived-session-cleanup
paseo plugin ls
```

The development copy can stay in this workspace. After editing it, copy the changed files into
`$env:USERPROFILE\.paseo\plugins\archived-session-cleanup`, then reload the plugin.

The plugin reads archived agent records from `PASEO_HOME` (`~/.paseo` by default), deletes the
provider session first, then calls `paseo agent delete` for the Paseo record. It never deletes a
working directory.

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

2026-12-08: Architecture upgrade to a session lifecycle governance and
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
  exclusively by the explicit cleanup RPC or a real-time `agent_deleted` event.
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
  only marks the ledger `pending_retry` for user-confirmed cleanup. Workspace
  restoration is an explicit human action through the unarchive RPC.
- `server/audit/` — `archived-cleanup.audit` / `archived-cleanup.repair` RPCs:
  four issue classes with counts, dry-run previews and idempotent repairs.
  Read/scan failures are returned as `warnings` and shown in the UI.
  Irreversible repairs (`ephemeralOrphans`, `pendingDeleteRetries`) require a
  preview plus a non-empty `confirmTargetIds` confirmation, delete only the
  confirmed targets, and append every execution to the persistent
  `audit-log.jsonl` (`server/audit/audit-log.ts`), as does the cleanup RPC.

2026-12-09 (scheme A rework): removed the `client/visibility/` module entirely
(cross-host/background visibility governance is owned by
`remote-workspaces-sidebar` v0.4.0+); removed the `workspace.create.before`
background-workspace rewrite, automatic island workspace restoration, Devin
ephemeral auto-cleanup and all timer-driven native hard deletion with its
exponential-backoff retry loop. `scripts/release.mjs` now also synchronizes
`shared/version.ts` (plain-text UTF-8 edit) with `package.json` and the
manifest, covered by `scripts/release-selftest.mjs`.

`shared/version.ts` is the single authoritative version for client surfaces
(unit-tested against `package.json`). `@types/node` was aligned to the Node 24
runtime (zstd/sqlite). All tests run against temp-directory fixtures and mocks;
no production `~/.paseo`, `~/.dsh`, `~/.gemini` or Devin data is touched.
