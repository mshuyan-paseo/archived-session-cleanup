import type { ArchivedAgentRecord } from "../cleanup";
import type {
  NativeInspection,
  NativeTarget as LifecycleNativeTarget,
  PurgeReport,
} from "../cleanup/types";
import type { ProviderLaunchResolver } from "../provider-launch";
import type { RunCommand } from "../run-command";

export type { NativeInspection, PurgeReport, ResidueView } from "../cleanup/types";
/** The frozen adapter target from `server/cleanup/types.ts` (dispatch 232-A). */
export type { LifecycleNativeTarget };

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
  /** Shared `opencode --version` probe (see `OpenCodeVersionProbe`); optional. */
  openCodeVersion?: OpenCodeVersionProbe;
}

/**
 * Dispatch 232-A final surface (232 closeout): the legacy tri-state
 * delete methods are gone. The five real provider adapters expose the frozen
 * 229-5 lifecycle (`inspect` = read-only sole cleanliness authority, `purge` =
 * delete only) plus the non-destructive metadata/scan helpers still used by
 * the observer, registry and reconciler.
 *
 * The optional second `dependencies` argument lets tests and the composition
 * root inject a sandbox home / env / runCommand. The record engine calls
 * `inspect(target)` / `purge(target)` with one argument, which resolves the
 * real process environment and user home.
 */
export interface LifecycleAdapter {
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
  /** Read-only scan for strictly-identified ephemeral orphan shells. */
  scanEphemeralOrphans?(context: EphemeralScanContext): Promise<EphemeralScanResult>;
  /** Mirrors `capabilities.hardDelete` for the frozen cleanup contract. */
  hardDelete: boolean;
  inspect(
    target: LifecycleNativeTarget,
    dependencies?: AdapterDependencies,
  ): Promise<NativeInspection>;
  purge(
    target: LifecycleNativeTarget,
    dependencies?: AdapterDependencies,
  ): Promise<PurgeReport>;
}
