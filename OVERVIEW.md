# Archived session cleanup

Adds a sidebar and Command Center entry for reviewing archived Paseo sessions, restoring them, deleting selected sessions permanently, and running a consistency audit across Paseo and its coding-agent providers.

Cleanup removes the provider's original session data first, then uses the Paseo CLI to remove the archived Paseo session record and timeline. If provider deletion fails, the Paseo record is kept so it can be retried. Working directories are never deleted.

Provider lifecycle adapters handle Codex (`codex delete`), OpenCode (`opencode session delete`), Claude Code transcripts under `~/.claude`, DSH (native soft-archive sync in `~/.dsh/storages/workspace.json` plus transcript and projection cleanup), Antigravity (`agy conversations clean`), and Devin (`devin rm`). Unknown providers are reported as unsupported and kept.

A lifecycle guard keeps Paseo and provider state consistent: it corrects hidden background workspaces at creation, restores archived workspaces when an agent revives, fallback-archives idle/closed agents and same-host child sessions left behind by workspace or parent archives (while never auto-archiving running/initializing agents), syncs DSH native archives, and deletes native data after a Paseo agent is deleted, with capped exponential-backoff retries. A plugin-owned ledger under `PASEO_HOME/plugin-data/archived-session-cleanup/` records session ownership; sessions without a ledger entry are never deletion targets.

The consistency audit reports four issue classes: unarchived agents in archived or missing workspaces, Paseo-archived sessions whose provider soft-archive is out of sync, strictly identified ownerless ephemeral shells (Antigravity zero-step conversations, DSH header-only transcripts, Devin title-generation sessions idle over two minutes), and pending native-deletion retries. Each class supports a dry-run preview and an idempotent one-click repair.

On clients that expose the workspace layout API, cross-host child sessions and unarchived background helpers are opened as background tabs without stealing focus. Dismissing an idle tab hides it without auto-archiving (protecting reconnect transients and remote collaborations); running collaborators move into a workspace header capsule with reopen and manual stop-and-archive actions. Older clients skip these enhancements gracefully.

The session list and audit panel scroll on desktop, iOS, Android, and narrow web layouts. Open clients observe Paseo agent changes and refresh automatically. The plugin requires Paseo 0.15.0 or newer; layout and header-button enhancements activate only when the viewing app provides those APIs.