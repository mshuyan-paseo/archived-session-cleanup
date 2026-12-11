import type { ArchivedAgentRecord } from "../cleanup";
import { antigravityAdapter } from "./antigravity";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { devinAdapter } from "./devin";
import { dshAdapter } from "./dsh";
import { extractNativeSessionId as extractGeneric } from "./extract";
import { opencodeAdapter } from "./opencode";
import type { AdapterDependencies, ProviderLifecycleAdapter } from "./types";
import { isMissingSessionError } from "./util";

export type { AdapterDependencies, ProviderLifecycleAdapter } from "./types";

/** Every provider adapter, independent and self-contained. */
export const allAdapters: readonly ProviderLifecycleAdapter[] = [
  codexAdapter,
  opencodeAdapter,
  claudeAdapter,
  dshAdapter,
  antigravityAdapter,
  devinAdapter,
];

export function getAdapter(provider: string): ProviderLifecycleAdapter | null {
  return allAdapters.find((adapter) => adapter.matches(provider)) ?? null;
}

/**
 * Normalize provider aliases to their adapter family so ownership checks
 * treat e.g. `antigravity`/`antigravity-forms` and `dsh`/`dsh-managed` as the
 * same native session namespace. Unknown providers stay themselves.
 */
export function resolveProviderFamily(provider: string): string {
  return getAdapter(provider)?.id ?? provider;
}

/** Resolve the unwrapped native session id for any supported provider. */
export function extractNativeSessionId(record: ArchivedAgentRecord): string | null {
  const adapter = getAdapter(record.provider);
  if (adapter) return adapter.extractNativeSessionId(record);
  return extractGeneric(record);
}

/**
 * Canonical native-session-id form for protective sharing comparisons.
 * Adapters may normalize provider-specific spellings (DSH strips the
 * optional `session-` prefix); providers without a normalizer keep the id
 * verbatim. This is the ONLY place that decides id canonicalization.
 */
export function normalizeNativeSessionId(provider: string, nativeSessionId: string): string {
  const adapter = getAdapter(provider);
  return adapter?.normalizeNativeSessionId
    ? adapter.normalizeNativeSessionId(nativeSessionId)
    : nativeSessionId;
}

/**
 * THE one sharing comparison for every protective check (manual cleanup,
 * layer-1 observer, layer-2/3 audit guard): two ids refer to the same native
 * session iff their canonical forms are equal. Never compare raw spellings.
 */
export function sameNativeSessionId(provider: string, left: string, right: string): boolean {
  return normalizeNativeSessionId(provider, left) === normalizeNativeSessionId(provider, right);
}

/**
 * Delete a provider's native session. Backward-compatible entry point used by
 * the cleanup service and the thin `server/provider-delete.ts` facade.
 */
export async function deleteProviderSession(
  record: ArchivedAgentRecord,
  dependencies: AdapterDependencies = {},
): Promise<"deleted" | "missing" | "unsupported"> {
  const persistence = record.persistence ?? null;
  if (!persistence) return "unsupported";
  const adapter = getAdapter(record.provider);
  if (!adapter || !adapter.capabilities.hardDelete) return "unsupported";
  try {
    return await adapter.deleteNative(
      { record, nativeSessionId: adapter.extractNativeSessionId(record) },
      dependencies,
    );
  } catch (error) {
    if (isMissingSessionError(error)) return "missing";
    throw error;
  }
}