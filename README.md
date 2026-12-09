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

2026-12-08: Architecture upgrade to a full-lifecycle session governance and
consistency audit center, built only on the public `@getpaseo/plugin` /
`@getpaseo/client` 0.20.2 APIs (manifest requirement stays `>=0.15.0`; newer
client APIs are feature-detected at runtime). Five decoupled modules:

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
- `server/guard/` — lifecycle hooks (background-workspace correction, island
  workspace restore with dedup, fallback archives for orphaned agents and
  same-host children, DSH native archive sync) plus deletion observation and
  60s reconciliation with capped 5s/15s/60s native-deletion retries. Devin
  title-generation shell auto-cleanup has an explicit switch.
- `server/audit/` — `archived-cleanup.audit` / `archived-cleanup.repair` RPCs:
  four issue classes with counts, dry-run previews and idempotent repairs.
- `client/visibility/` — pure classification functions plus a controller that
  background-opens cross-host/hidden sessions, ignores layout disconnect blips
  (`UNAVAILABLE_STATE`) and never auto-archives idle tabs on layout changes, and
  shows a "运行中协作会话 (N)" header capsule for running ones (reopen /
  manual stop-and-archive). All decision logic is unit-tested
  outside Electron.

`shared/version.ts` is the single authoritative version for client surfaces
(unit-tested against `package.json`). `@types/node` was aligned to the Node 24
runtime (zstd/sqlite). All tests run against temp-directory fixtures and mocks;
no production `~/.paseo`, `~/.dsh`, `~/.gemini` or Devin data is touched.
