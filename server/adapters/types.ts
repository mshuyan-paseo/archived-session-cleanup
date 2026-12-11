import type { ArchivedAgentRecord } from "../cleanup";
import type { ProviderLaunchResolver } from "../provider-launch";
import type { RunCommand } from "../run-command";

/**
 * What a provider adapter can do with its native sessions.
 *
 * Architecture convergence (task G): native soft-archive sync was removed
 * entirely — Paseo core owns archive semantics, and the plugin no longer
 * rewrites any provider's private archive state (in particular DSH's
 * `storages/workspace.json`). Only hard deletion of confirmed residuals and
 * read-only ephemeral-orphan detection remain.
 */
export interface ProviderCapabilities {
  /** The plugin can permanently delete the native session. */
  hardDelete: boolean;
  /** The adapter can scan for clearly-identified ephemeral orphan shells. */
  detectEphemeral: boolean;
}

/**
 * One clearly-identified ephemeral orphan shell owned by a provider.
 * Items must match a strict signature (see each adapter); generic foreign
 * sessions are never reported here.
 */
export interface EphemeralOrphanItem {
  provider: string;
  nativeSessionId: string;
  reason: string;
  detail: string | null;
}

/**
 * Result of a read-only ephemeral scan. `warnings` carries every readable
 * failure (missing module, locked/corrupt database, permission errors) so the
 * audit can surface them instead of silently reporting "no orphans".
 */
export interface EphemeralScanResult {
  items: EphemeralOrphanItem[];
  warnings: string[];
}

export interface EphemeralScanContext {
  /**
   * Unwrapped native session ids owned by Paseo records (archived included).
   * Anything in this set is never an orphan.
   */
  activeNativeSessionIds: ReadonlySet<string>;
  /** Provider storage root override for tests; defaults to the real home. */
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
}

/** A resolved native deletion target. */
export interface NativeTarget {
  record: ArchivedAgentRecord;
  /** Unwrapped native session id (may be null when extraction failed). */
  nativeSessionId: string | null;
}

/**
 * Per-batch cache for adapters that locate sessions by enumerating opaque
 * directories (Claude transcripts). The caller (cleanup service / consistency
 * repair) creates ONE per RPC batch so the directory tree is walked once for
 * the whole batch instead of once per item. Lookups are a snapshot: every
 * located candidate is re-verified with a real stat before it is used.
 */
export interface DirectoryIndex {
  /**
   * Candidate transcript paths for one session id under `projectsRoot`.
   * Resolves to an empty list when nothing is indexed for the id.
   */
  transcriptsFor(projectsRoot: string, sessionId: string): Promise<readonly string[]>;
}

export interface AdapterDependencies {
  runCommand?: RunCommand;
  env?: NodeJS.ProcessEnv;
  /** Provider storage root override for tests (e.g. a temp `~/.dsh`). */
  home?: string;
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /**
   * Task K: Paseo-config-backed executable resolution. When present, provider
   * CLI commands resolve through the daemon config (fail-closed); when absent
   * (legacy unit fixtures), the former bare-name PATH search is kept.
   */
  launchResolver?: ProviderLaunchResolver;
  /** Shared per-batch directory index (see `DirectoryIndex`); optional. */
  claudeProjects?: DirectoryIndex;
}

export interface ProviderLifecycleAdapter {
  id: string;
  matches(provider: string): boolean;
  capabilities: ProviderCapabilities;
  /** Unwrap plugin envelopes and pick the native session id, or null. */
  extractNativeSessionId(record: ArchivedAgentRecord): string | null;
  /**
   * Canonicalize a native session id for protective sharing comparisons
   * (e.g. DSH's optional `session-` prefix). Providers whose ids have a
   * single spelling omit this; the registry then compares verbatim.
   */
  normalizeNativeSessionId?(nativeSessionId: string): string;
  deleteNative(
    target: NativeTarget,
    dependencies?: AdapterDependencies,
  ): Promise<"deleted" | "missing" | "unsupported">;
  /** Read-only scan for strictly-identified ephemeral orphan shells. */
  scanEphemeralOrphans?(context: EphemeralScanContext): Promise<EphemeralScanResult>;
}