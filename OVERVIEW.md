# Archived session cleanup

Adds a sidebar and Command Center entry for reviewing archived Paseo sessions and deleting selected sessions permanently.

Cleanup removes the provider's original session data first, then uses the Paseo CLI to remove the archived Paseo session record and timeline. If provider deletion fails, the Paseo record is kept so it can be retried. Working directories are never deleted.

Codex sessions are deleted with `codex delete`, OpenCode sessions with `opencode session delete`, and Claude Code transcripts under `~/.claude` are removed directly. Other providers are reported as unsupported and are kept.

The session list scrolls on desktop, iOS, Android, and narrow web layouts. Open clients observe Paseo agent changes and refresh automatically when another client deletes or restores a session.
