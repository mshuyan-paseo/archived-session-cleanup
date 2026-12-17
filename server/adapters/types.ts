import type { Dirent } from "node:fs";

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

/**
 * Family-scoped ownership index (v0.6.0). A native session id counts as
 * owned only for its OWN provider family (canonical adapter id), so two
 * providers that happen to use the same raw id never hide each other's
 * orphans. Ids are compared in the family's canonical spelling.
 */
export interface NativeSessionOwnership {
  /** True when a live Paseo agent of `provider`'s family owns `nativeSessionId`. */
  has(provider: string, nativeSessionId: string): boolean;
  /** Every owned id of `provider`'s family, in that family's canonical spelling. */
  forFamily(provider: string): ReadonlySet<string>;
}

export interface EphemeralScanContext {
  /**
   * Native session ids owned by Paseo records (archived included), scoped to
   * each provider family. Anything owned for the scanned provider is never an
   * orphan.
   */
  activeNativeSessionIds: NativeSessionOwnership;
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
  /**
   * CL-F10: project entries under `projectsRoot` that could not be verified
   * (symlink resolution failed, or the resolved target is not a directory
   * inside the real projects root). When a session lookup finds no transcript
   * but this list is non-empty, the adapter must refuse to report "missing"
   * (fail-closed) instead of silently deleting the Paseo record.
   */
  unverifiedProjectEntries?(projectsRoot: string): Promise<readonly string[]>;
}

/**
 * Per-batch `opencode --version` probe (v0.6.0). The caller may create ONE per
 * RPC batch so a 200-item cleanup spawns the version check at most once
 * instead of once per session; without an injection the opencode adapter uses
 * a process-level probe with a bounded TTL (failures are never cached).
 */
export interface OpenCodeVersionProbe {
  /** Resolves true when the CLI reports a v2+ version; never throws. */
  supportsStandalone(dependencies: AdapterDependencies, cwd: string): Promise<boolean>;
}

/**
 * Fix-ASC-Speedup §4: per-batch read-only directory listing cache for DSH.
 * Deleting many DSH sessions formerly re-`readdir`'d the whole `sessions/`
 * slug level and `projcache/` directory once PER item. The caller creates ONE
 * index per batch; the listings are cached while every candidate is still
 * re-verified with a real realpath/stat before deletion (the index never
 * weakens the CL-F10 symlink/root checks). Without an injection the adapter
 * keeps its original dynamic directory walk.
 */
export interface DshSessionsIndex {
  /** Cached slug-level listing of the sessions root (one readdir per root). */
  listSlugs(sessionsRoot: string): Promise<readonly Dirent[]>;
  /** Cached session-entry listing of one slug directory. */
  listSessionEntries(slugDir: string): Promise<readonly Dirent[]>;
  /** Cached projcache listing (one readdir per directory). */
  listProjcache(projcacheDir: string): Promise<readonly Dirent[]>;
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
  /** Shared `opencode --version` probe (see `OpenCodeVersionProbe`); optional. */
  openCodeVersion?: OpenCodeVersionProbe;
  /** Shared per-batch DSH directory listing cache (see `DshSessionsIndex`). */
  dshSessions?: DshSessionsIndex;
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
  /**
   * Fix-ASC-Speedup §1: optional batch native deletion. Returns a per-target
   * outcome keyed by the unwrapped native session id. Implementations MUST
   * keep the same safety guarantees as `deleteNative` (manual-only orphan
   * routing, signature re-verification, fail-closed on uncertainty) and never
   * report "deleted" without disk/store verification. Callers fall back to
   * per-item `deleteNative` for any target the batch could not confirm.
   */
  deleteNativeBatch?(
    targets: NativeTarget[],
    dependencies?: AdapterDependencies,
  ): Promise<Map<string, "deleted" | "missing" | "unsupported">>;
  /** Read-only scan for strictly-identified ephemeral orphan shells. */
  scanEphemeralOrphans?(context: EphemeralScanContext): Promise<EphemeralScanResult>;
}
