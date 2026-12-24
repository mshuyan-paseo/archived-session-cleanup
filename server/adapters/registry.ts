import type { ArchivedAgentRecord } from "../cleanup";
import type { ProviderLifecycleAdapter as FrozenLifecycleAdapter } from "../cleanup/types";
import { antigravityAdapter } from "./antigravity";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { dshAdapter } from "./dsh";
import { extractNativeSessionId as extractGeneric } from "./extract";
import { opencodeAdapter } from "./opencode";
import type {
  AdapterDependencies,
  LifecycleAdapter,
  NativeSessionOwnership,
} from "./types";

export type { AdapterDependencies, LifecycleAdapter } from "./types";

/**
 * Compile-time lock (dispatch 232-A): every real adapter must stay assignable
 * to the frozen 229-5 lifecycle contract consumed by the record engine. The
 * former tri-state compatibility surface has been removed.
 */
type AssignableToFrozen<T extends FrozenLifecycleAdapter> = T;
export type RegistryLifecycleAssignability = [
  AssignableToFrozen<typeof codexAdapter>,
  AssignableToFrozen<typeof opencodeAdapter>,
  AssignableToFrozen<typeof claudeAdapter>,
  AssignableToFrozen<typeof dshAdapter>,
  AssignableToFrozen<typeof antigravityAdapter>,
];

/** Every provider adapter, independent and self-contained. */
export const allAdapters: readonly LifecycleAdapter[] = [
  codexAdapter,
  opencodeAdapter,
  claudeAdapter,
  dshAdapter,
  antigravityAdapter,
];

export function getAdapter(provider: string): LifecycleAdapter | null {
  return allAdapters.find((adapter) => adapter.matches(provider)) ?? null;
}

/**
 * Dispatch 232-A production bridge: bind the optional dependency bag
 * (launchResolver/env/home/runCommand/...) and expose the frozen one-argument
 * `ProviderLifecycleAdapter` consumed by `RecordEngineDeps.getAdapter`.
 * Without binding, the real adapters default to process.env / user home and
 * bare PATH command resolution (legacy fallback), which is only appropriate
 * for tests or a direct host invocation.
 */
export function bindLifecycleAdapter(
  adapter: LifecycleAdapter,
  dependencies: AdapterDependencies = {},
): FrozenLifecycleAdapter {
  return {
    id: adapter.id,
    matches: (provider) => adapter.matches(provider),
    hardDelete: adapter.hardDelete,
    inspect: (target) => adapter.inspect(target, dependencies),
    purge: (target) => adapter.purge(target, dependencies),
  };
}

/** Engine-ready adapter lookup with the composition root's dependency bag. */
export function getLifecycleAdapter(
  provider: string,
  dependencies: AdapterDependencies = {},
): FrozenLifecycleAdapter | null {
  const adapter = getAdapter(provider);
  return adapter ? bindLifecycleAdapter(adapter, dependencies) : null;
}

/**
 * Normalize provider aliases to their adapter family so ownership checks
 * treat e.g. `dsh`/`dsh-managed` as the same native session namespace. Unknown
 * providers stay themselves. (The legacy `antigravity-forms` alias was retired
 * in v0.6.0 after every online host was confirmed to hold zero sessions under
 * it; `antigravity` is the only Antigravity provider id now.)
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
 * Build the family-scoped ownership index every ephemeral scan reads: one
 * canonical id set per provider family, so a raw id shared by two unrelated
 * providers only protects the family that really owns it.
 */
export function createNativeSessionOwnership(
  agents: readonly ArchivedAgentRecord[],
): NativeSessionOwnership {
  const byFamily = new Map<string, Set<string>>();
  for (const agent of agents) {
    const nativeSessionId = extractNativeSessionId(agent);
    if (!nativeSessionId) continue;
    const family = resolveProviderFamily(agent.provider);
    const canonical = normalizeNativeSessionId(family, nativeSessionId);
    const set = byFamily.get(family);
    if (set) set.add(canonical);
    else byFamily.set(family, new Set([canonical]));
  }
  return {
    has: (provider, nativeSessionId) =>
      byFamily
        .get(resolveProviderFamily(provider))
        ?.has(normalizeNativeSessionId(provider, nativeSessionId)) === true,
    forFamily: (provider) => byFamily.get(resolveProviderFamily(provider)) ?? new Set(),
  };
}

/**
 * Family-agnostic ownership for adapters' unit fixtures: the listed ids count
 * as owned for EVERY provider family (the pre-v0.6.0 flat-set semantics), each
 * compared in the queried family's canonical spelling so `session-<uuid>` and
 * `<uuid>` still match for dsh.
 */
export function ownershipOfIds(ids: Iterable<string>): NativeSessionOwnership {
  const owned = [...ids];
  const forFamily = (provider: string): ReadonlySet<string> =>
    new Set(owned.map((id) => normalizeNativeSessionId(provider, id)));
  return {
    has: (provider, nativeSessionId) =>
      forFamily(provider).has(normalizeNativeSessionId(provider, nativeSessionId)),
    forFamily,
  };
}
