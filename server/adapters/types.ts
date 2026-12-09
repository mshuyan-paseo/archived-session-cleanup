import type { ArchivedAgentRecord } from "../cleanup";
import type { RunCommand } from "../run-command";

/** What a provider adapter can do with its native sessions. */
export interface ProviderCapabilities {
  /** The provider has its own soft-archive state the plugin can sync. */
  softArchive: boolean;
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

export interface EphemeralScanContext {
  /**
   * Unwrapped native session ids owned by Paseo records (archived included).
   * Anything in this set is never an orphan.
   */
  activeNativeSessionIds: ReadonlySet<string>;
  /** Provider storage root override for tests; defaults to the real home. */
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** A resolved native deletion/archive target. */
export interface NativeTarget {
  record: ArchivedAgentRecord;
  /** Unwrapped native session id (may be null when extraction failed). */
  nativeSessionId: string | null;
}

export interface AdapterDependencies {
  runCommand?: RunCommand;
  env?: NodeJS.ProcessEnv;
  /** Provider storage root override for tests (e.g. a temp `~/.dsh`). */
  home?: string;
}

export interface ProviderLifecycleAdapter {
  id: string;
  matches(provider: string): boolean;
  capabilities: ProviderCapabilities;
  /** Unwrap plugin envelopes and pick the native session id, or null. */
  extractNativeSessionId(record: ArchivedAgentRecord): string | null;
  /** Optional native soft-archive sync (providers with softArchive). */
  archiveNative?(target: NativeTarget, dependencies?: AdapterDependencies): Promise<void>;
  unarchiveNative?(target: NativeTarget, dependencies?: AdapterDependencies): Promise<void>;
  /** Optional native archive membership listing for the consistency audit. */
  listNativeArchivedIds?(dependencies?: AdapterDependencies): Promise<ReadonlySet<string>>;
  deleteNative(
    target: NativeTarget,
    dependencies?: AdapterDependencies,
  ): Promise<"deleted" | "missing" | "unsupported">;
  /** Read-only scan for strictly-identified ephemeral orphan shells. */
  scanEphemeralOrphans?(context: EphemeralScanContext): Promise<EphemeralOrphanItem[]>;
}