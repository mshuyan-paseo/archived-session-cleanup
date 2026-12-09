/**
 * Authoritative Paseo session-ownership ledger.
 *
 * SAFETY INVARIANT: ledger entries may ONLY originate from Paseo disk records
 * (via `upsertFromRecord` / `syncFromDisk`). This module deliberately exposes no
 * API that inserts an external tool's native session id directly into the
 * ledger. Ownership of a native session is always derived from a Paseo agent
 * record, never asserted by a caller. Downstream guard/audit code must respect
 * the same rule.
 *
 * Persistence model:
 *  - All mutations are serialized through a single promise queue so concurrent
 *    upsert/patch calls never lose updates.
 *  - Each persist is atomic: write a sibling temp file, then rename over the
 *    target. The parent directory is created recursively before writing.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { extractNativeSessionId } from "../adapters/extract";
import { resolveProviderFamily } from "../adapters/registry";
import {
  resolvePaseoHome,
  readAgentRecords as defaultReadAgentRecords,
  readWorkspaceRecords as defaultReadWorkspaceRecords,
  type PaseoWorkspaceRecord,
} from "../storage";

export type NativeSyncState = "active" | "soft_archived" | "hard_deleted" | "pending_retry";

export interface LedgerEntry {
  agentId: string;
  provider: string;
  nativeSessionId: string | null;
  cwd: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  parentServerId: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
  nativeSyncState: NativeSyncState;
  retryCount: number;
  lastError: string | null;
  updatedAt: string;
}

export interface WorkspaceLedgerEntry {
  workspaceId: string;
  archivedAt: string | null;
  background: boolean;
}

export interface LedgerSnapshot {
  version: 1;
  entries: LedgerEntry[];
  workspaces: WorkspaceLedgerEntry[];
}

/**
 * Input accepted by `upsertFromRecord`. Extends the on-disk agent record with
 * optional direct parent links: `agent.open`/hook payloads carry `parentAgentId`
 * outside of `labels`, and a direct string value wins over the label lookup.
 */
export interface LedgerRecordInput extends ArchivedAgentRecord {
  parentAgentId?: string | null;
  parentServerId?: string | null;
}

export type LedgerPatch = Partial<
  Pick<LedgerEntry, "archivedAt" | "deletedAt" | "nativeSyncState" | "retryCount" | "lastError">
>;

export interface LedgerStore {
  readonly filePath: string;
  load(): Promise<void>;
  entries(): readonly LedgerEntry[];
  get(agentId: string): LedgerEntry | undefined;
  workspaces(): readonly WorkspaceLedgerEntry[];
  getWorkspace(workspaceId: string): WorkspaceLedgerEntry | undefined;
  upsertFromRecord(record: LedgerRecordInput): Promise<LedgerEntry>;
  patch(agentId: string, patch: LedgerPatch): Promise<LedgerEntry | undefined>;
  syncFromDisk(): Promise<{ added: number; updated: number; removed: number }>;
  isNativeSessionShared(provider: string, nativeSessionId: string, excludeAgentId: string): boolean;
  activeNativeSessionIds(): Set<string>;
}

export interface LedgerStoreOptions {
  filePath?: string;
  paseoHome?: string;
  readAgentRecords?: (home?: string) => Promise<ArchivedAgentRecord[]>;
  readWorkspaceRecords?: (home?: string) => Promise<PaseoWorkspaceRecord[]>;
  now?: () => Date;
}

export function defaultLedgerPath(paseoHome?: string): string {
  return path.join(
    paseoHome ?? resolvePaseoHome(),
    "plugin-data",
    "archived-session-cleanup",
    "ledger.json",
  );
}

const NATIVE_SYNC_STATES: readonly NativeSyncState[] = [
  "active",
  "soft_archived",
  "hard_deleted",
  "pending_retry",
];

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_LABEL = "paseo.parent-server-id";

/**
 * Resolve a parent link with hook-aware precedence:
 *  1. a direct string value on the input wins;
 *  2. otherwise, when `labels` is present, read the label key (missing -> null);
 *  3. otherwise (labels null/undefined, e.g. a partial hook record) keep the
 *     existing ledger value so partial updates never erase known parentage.
 */
function resolveParentField(
  direct: string | null | undefined,
  labels: Record<string, string> | null | undefined,
  labelKey: string,
  existing: string | null,
): string | null {
  if (typeof direct === "string") return direct;
  if (labels != null) return labels[labelKey] ?? null;
  return existing;
}

class FileLedgerStore implements LedgerStore {
  readonly filePath: string;
  private readonly paseoHome: string;
  private readonly readAgentRecords: (home?: string) => Promise<ArchivedAgentRecord[]>;
  private readonly readWorkspaceRecords: (home?: string) => Promise<PaseoWorkspaceRecord[]>;
  private readonly now: () => Date;

  private entriesMap = new Map<string, LedgerEntry>();
  private workspacesMap = new Map<string, WorkspaceLedgerEntry>();
  private queue: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;

  constructor(options: LedgerStoreOptions) {
    this.paseoHome = options.paseoHome ?? resolvePaseoHome();
    this.filePath = options.filePath ?? defaultLedgerPath(this.paseoHome);
    this.readAgentRecords = options.readAgentRecords ?? defaultReadAgentRecords;
    this.readWorkspaceRecords = options.readWorkspaceRecords ?? defaultReadWorkspaceRecords;
    this.now = options.now ?? (() => new Date());
  }

  /** Chain a task onto the serial write queue; a failure never poisons the chain. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => task());
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private snapshot(): LedgerSnapshot {
    return {
      version: 1,
      entries: [...this.entriesMap.values()],
      workspaces: [...this.workspacesMap.values()],
    };
  }

  /** Atomic persist: mkdir parent, write sibling temp file, rename over target. */
  private async persist(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${++this.tmpSeq}.tmp`;
    const data = JSON.stringify(this.snapshot(), null, 2);
    try {
      await writeFile(tmpPath, data, "utf8");
      await rename(tmpPath, this.filePath);
    } catch (error) {
      // Best-effort cleanup so a failed write leaves no temp residue.
      try {
        await rm(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure; surface the original write error.
      }
      throw error;
    }
  }

  /**
   * Merge a record into the in-memory map without persisting. The input always
   * represents a live Paseo record, so `deletedAt` is reset to null (a
   * reappearing record is resurrected). Only syncFromDisk's disappearance
   * detection or an explicit patch may set a non-null deletedAt; preserving a
   * stale deletedAt here would let guard reconciliation delete a live agent's
   * native session. Sync progress (nativeSyncState/retryCount/lastError) is
   * preserved on existing entries, and nativeSessionId/parent links are
   * preserved when the input omits them (partial hook records).
   */
  private applyRecord(
    input: LedgerRecordInput,
    nowIso: string,
  ): { entry: LedgerEntry; created: boolean } {
    const existing = this.entriesMap.get(input.id);
    const extracted = extractNativeSessionId(input);
    const nativeSessionId =
      extracted !== null ? extracted : (existing?.nativeSessionId ?? null);
    const parentAgentId = resolveParentField(
      input.parentAgentId,
      input.labels,
      PARENT_AGENT_LABEL,
      existing?.parentAgentId ?? null,
    );
    const parentServerId = resolveParentField(
      input.parentServerId,
      input.labels,
      PARENT_SERVER_LABEL,
      existing?.parentServerId ?? null,
    );

    const base = {
      agentId: input.id,
      provider: input.provider,
      nativeSessionId,
      cwd: input.cwd,
      workspaceId: input.workspaceId ?? null,
      parentAgentId,
      parentServerId,
      archivedAt: input.archivedAt ?? null,
      // A live record is never deleted; resurrection clears any prior mark.
      deletedAt: null,
      updatedAt: nowIso,
    };

    let entry: LedgerEntry;
    let created: boolean;
    if (existing) {
      entry = { ...existing, ...base };
      created = false;
    } else {
      entry = {
        ...base,
        nativeSyncState: "active",
        retryCount: 0,
        lastError: null,
      };
      created = true;
    }
    this.entriesMap.set(input.id, entry);
    return { entry, created };
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`[archived-session-cleanup] Could not read ledger ${this.filePath}`, error);
      }
      this.reset();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.warn(
        `[archived-session-cleanup] Corrupt ledger ${this.filePath}; starting empty`,
        error,
      );
      this.reset();
      return;
    }

    const snapshot = coerceSnapshot(parsed);
    if (!snapshot) {
      console.warn(`[archived-session-cleanup] Invalid ledger shape ${this.filePath}; starting empty`);
      this.reset();
      return;
    }
    this.entriesMap = new Map(snapshot.entries.map((entry) => [entry.agentId, entry]));
    this.workspacesMap = new Map(snapshot.workspaces.map((ws) => [ws.workspaceId, ws]));
  }

  private reset(): void {
    this.entriesMap = new Map();
    this.workspacesMap = new Map();
  }

  async load(): Promise<void> {
    return this.enqueue(() => this.loadFromDisk());
  }

  entries(): readonly LedgerEntry[] {
    return [...this.entriesMap.values()].map((entry) => ({ ...entry }));
  }

  get(agentId: string): LedgerEntry | undefined {
    const entry = this.entriesMap.get(agentId);
    return entry ? { ...entry } : undefined;
  }

  workspaces(): readonly WorkspaceLedgerEntry[] {
    return [...this.workspacesMap.values()].map((ws) => ({ ...ws }));
  }

  getWorkspace(workspaceId: string): WorkspaceLedgerEntry | undefined {
    const ws = this.workspacesMap.get(workspaceId);
    return ws ? { ...ws } : undefined;
  }

  async upsertFromRecord(record: LedgerRecordInput): Promise<LedgerEntry> {
    return this.enqueue(async () => {
      const { entry } = this.applyRecord(record, this.now().toISOString());
      await this.persist();
      return { ...entry };
    });
  }

  async patch(agentId: string, patch: LedgerPatch): Promise<LedgerEntry | undefined> {
    return this.enqueue(async () => {
      const existing = this.entriesMap.get(agentId);
      if (!existing) return undefined;
      const entry: LedgerEntry = { ...existing, updatedAt: this.now().toISOString() };
      if (patch.archivedAt !== undefined) entry.archivedAt = patch.archivedAt;
      if (patch.deletedAt !== undefined) entry.deletedAt = patch.deletedAt;
      if (patch.nativeSyncState !== undefined) entry.nativeSyncState = patch.nativeSyncState;
      if (patch.retryCount !== undefined) entry.retryCount = patch.retryCount;
      if (patch.lastError !== undefined) entry.lastError = patch.lastError;
      this.entriesMap.set(agentId, entry);
      await this.persist();
      return { ...entry };
    });
  }

  async syncFromDisk(): Promise<{ added: number; updated: number; removed: number }> {
    return this.enqueue(async () => {
      const nowIso = this.now().toISOString();
      // Read first; a read failure rejects before any mutation, leaving the
      // existing ledger intact.
      const records = await this.readAgentRecords(this.paseoHome);
      const workspaceRecords = await this.readWorkspaceRecords(this.paseoHome);

      let added = 0;
      let updated = 0;
      let removed = 0;
      const seen = new Set<string>();
      for (const record of records) {
        seen.add(record.id);
        const { created } = this.applyRecord(record, nowIso);
        if (created) added += 1;
        else updated += 1;
      }

      // Entries present in the ledger but gone from disk are soft-marked deleted.
      for (const [agentId, entry] of this.entriesMap) {
        if (!seen.has(agentId) && entry.deletedAt === null) {
          this.entriesMap.set(agentId, { ...entry, deletedAt: nowIso, updatedAt: nowIso });
          removed += 1;
        }
      }

      // Replace the workspace cache wholesale with the on-disk state.
      this.workspacesMap = new Map();
      for (const ws of workspaceRecords) {
        this.workspacesMap.set(ws.workspaceId, {
          workspaceId: ws.workspaceId,
          archivedAt: ws.archivedAt,
          background: ws.background,
        });
      }

      // Single merged persist for the whole sync.
      await this.persist();
      return { added, updated, removed };
    });
  }

  isNativeSessionShared(provider: string, nativeSessionId: string, excludeAgentId: string): boolean {
    if (!nativeSessionId) return false;
    const family = resolveProviderFamily(provider);
    for (const entry of this.entriesMap.values()) {
      if (entry.agentId === excludeAgentId) continue;
      if (entry.deletedAt !== null) continue;
      // Provider aliases (dsh/dsh-managed, antigravity/antigravity-forms)
      // share one native session namespace.
      if (resolveProviderFamily(entry.provider) !== family) continue;
      if (entry.nativeSessionId !== null && entry.nativeSessionId === nativeSessionId) return true;
    }
    return false;
  }

  activeNativeSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.entriesMap.values()) {
      if (entry.deletedAt === null && entry.nativeSessionId !== null) {
        ids.add(entry.nativeSessionId);
      }
    }
    return ids;
  }
}

function coerceSnapshot(value: unknown): LedgerSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.entries) || !Array.isArray(obj.workspaces)) return null;
  const entries: LedgerEntry[] = [];
  for (const raw of obj.entries) {
    const entry = coerceEntry(raw);
    if (entry) entries.push(entry);
  }
  const workspaces: WorkspaceLedgerEntry[] = [];
  for (const raw of obj.workspaces) {
    const ws = coerceWorkspace(raw);
    if (ws) workspaces.push(ws);
  }
  return { version: 1, entries, workspaces };
}

function coerceEntry(value: unknown): LedgerEntry | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.agentId !== "string") return null;
  const state =
    typeof v.nativeSyncState === "string" &&
    (NATIVE_SYNC_STATES as readonly string[]).includes(v.nativeSyncState)
      ? (v.nativeSyncState as NativeSyncState)
      : "active";
  return {
    agentId: v.agentId,
    provider: typeof v.provider === "string" ? v.provider : "",
    nativeSessionId: typeof v.nativeSessionId === "string" ? v.nativeSessionId : null,
    cwd: typeof v.cwd === "string" ? v.cwd : "",
    workspaceId: typeof v.workspaceId === "string" ? v.workspaceId : null,
    parentAgentId: typeof v.parentAgentId === "string" ? v.parentAgentId : null,
    parentServerId: typeof v.parentServerId === "string" ? v.parentServerId : null,
    archivedAt: typeof v.archivedAt === "string" ? v.archivedAt : null,
    deletedAt: typeof v.deletedAt === "string" ? v.deletedAt : null,
    nativeSyncState: state,
    retryCount: typeof v.retryCount === "number" ? v.retryCount : 0,
    lastError: typeof v.lastError === "string" ? v.lastError : null,
    updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : new Date().toISOString(),
  };
}

function coerceWorkspace(value: unknown): WorkspaceLedgerEntry | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.workspaceId !== "string") return null;
  return {
    workspaceId: v.workspaceId,
    archivedAt: typeof v.archivedAt === "string" ? v.archivedAt : null,
    background: v.background === true,
  };
}

export function createLedgerStore(options: LedgerStoreOptions = {}): LedgerStore {
  return new FileLedgerStore(options);
}