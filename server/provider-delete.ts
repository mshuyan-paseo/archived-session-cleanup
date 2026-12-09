/**
 * Backward-compatible facade. All provider lifecycle logic now lives in
 * `server/adapters/` (one independent adapter per provider); this module only
 * delegates so existing callers and tests keep working unchanged.
 */
import type { ArchivedAgentRecord } from "./cleanup";
import {
  deleteProviderSession as deleteViaRegistry,
  type AdapterDependencies,
} from "./adapters/registry";

export type { RunCommand } from "./run-command";

export interface ProviderDeleteDependencies extends AdapterDependencies {}

export async function deleteProviderSession(
  record: ArchivedAgentRecord,
  dependencies: ProviderDeleteDependencies = {},
): Promise<"deleted" | "missing" | "unsupported"> {
  return deleteViaRegistry(record, dependencies);
}