/**
 * Bounded persistent queue of native residuals (task G module 3).
 *
 * Replaces the former high-frequency full ledger. This queue stores ONLY
 * "Paseo record already deleted externally, native session not yet cleaned"
 * items. Successful cleanup (`deleted`/`missing`) or a lost precondition
 * dequeues the item immediately (`remove`); the permanent audit history lives
 * in `audit-log.jsonl`, so this file stays strictly bounded.
 *
 * Persistence model:
 *  - `load()` is idempotent (repeated callers share one disk read).
 *  - Startup-race guard: every mutation first ensures the initial load (incl.
 *    the one-time migration) completed INSIDE the serial queue, so an early
 *    add/remove/setError can never overwrite an existing on-disk queue with
 *    empty memory or skip the migration.
 *  - Mutations run through a serial queue; a dirty check compares the
 *    serialized collection against the last persisted bytes, so a no-op
 *    add/remove/setError NEVER writes the disk.
 *  - Writes are atomic: sibling tmp file + rename.
 *  - One-time lossless migration: when this file does not exist yet, pending
 *    items are migrated from the legacy v0.2.0 ledger (both the historical
 *    `plugin-data/...` location actually written by the old store and the
 *    `plugins/...` location). `active`/`soft_archived`/`hard_deleted` history
 *    is ignored; the legacy file itself is preserved for rollback.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolvePaseoHome } from "../storage";

export interface PendingNativeCleanupItem {
  agentId: string;
  provider: string;
  nativeSessionId: string;
  cwd: string;
  detectedAt: string;
  lastError: string | null;
}

interface PendingNativeCleanupSnapshot {
  version: 1;
  items: PendingNativeCleanupItem[];
}

export interface PendingNativeCleanupStore {
  readonly filePath: string;
  /** Idempotent load + one-time legacy migration. */
  load(): Promise<void>;
  list(): readonly PendingNativeCleanupItem[];
  get(agentId: string): PendingNativeCleanupItem | undefined;
  /** Enqueue (or replace) one residual; writes only when the set changes. */
  add(item: PendingNativeCleanupItem): Promise<void>;
  /** Dequeue; resolves true when an item was actually removed. */
  remove(agentId: string): Promise<boolean>;
  /** Record a retry failure while keeping the item queued. */
  setError(agentId: string, lastError: string | null): Promise<void>;
}

export interface PendingNativeCleanupStoreOptions {
  filePath?: string;
  paseoHome?: string;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
}

export function defaultPendingNativeCleanupPath(paseoHome?: string): string {
  // Same plugin-data directory as audit-log.jsonl. NEVER write into the
  // Paseo-core-managed `plugins/` installation directory.
  return path.join(
    paseoHome ?? resolvePaseoHome(),
    "plugin-data",
    "archived-session-cleanup",
    "pending-native-cleanups.json",
  );
}

/** Legacy ledger locations checked once during migration (order = priority). */
export function legacyLedgerPaths(paseoHome: string): string[] {
  return [
    // Path actually written by the v0.2.0 ledger store (plugin-data).
    path.join(paseoHome, "plugin-data", "archived-session-cleanup", "ledger.json"),
    // Fallback: the alternate location named by the rework spec.
    path.join(paseoHome, "plugins", "archived-session-cleanup", "ledger.json"),
  ];
}

function coerceItem(value: unknown): PendingNativeCleanupItem | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.agentId !== "string" ||
    typeof v.provider !== "string" ||
    typeof v.nativeSessionId !== "string" ||
    !v.nativeSessionId ||
    typeof v.cwd !== "string" ||
    typeof v.detectedAt !== "string"
  ) {
    return null;
  }
  return {
    agentId: v.agentId,
    provider: v.provider,
    nativeSessionId: v.nativeSessionId,
    cwd: v.cwd,
    detectedAt: v.detectedAt,
    lastError: typeof v.lastError === "string" ? v.lastError : null,
  };
}

/**
 * Extract migratable residuals from one legacy ledger document: every
 * `pending_retry` entry with a non-empty nativeSessionId (deletedAt preferred
 * as detectedAt but not required, matching the existing on-disk content).
 */
export function migrateLegacyLedgerEntries(
  parsed: unknown,
  nowIso: string,
): PendingNativeCleanupItem[] {
  if (!parsed || typeof parsed !== "object") return [];
  const entries = (parsed as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return [];
  const items: PendingNativeCleanupItem[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.nativeSyncState !== "pending_retry") continue;
    if (typeof entry.agentId !== "string" || !entry.agentId) continue;
    if (typeof entry.nativeSessionId !== "string" || !entry.nativeSessionId) continue;
    items.push({
      agentId: entry.agentId,
      provider: typeof entry.provider === "string" ? entry.provider : "",
      nativeSessionId: entry.nativeSessionId,
      cwd: typeof entry.cwd === "string" ? entry.cwd : "",
      detectedAt:
        typeof entry.deletedAt === "string"
          ? entry.deletedAt
          : typeof entry.updatedAt === "string"
            ? entry.updatedAt
            : nowIso,
      lastError: typeof entry.lastError === "string" ? entry.lastError : null,
    });
  }
  return items;
}

class FilePendingNativeCleanupStore implements PendingNativeCleanupStore {
  readonly filePath: string;
  private readonly paseoHome: string;
  private readonly now: () => Date;
  private readonly log: { warn: (...args: unknown[]) => void };

  private itemsMap = new Map<string, PendingNativeCleanupItem>();
  private queue: Promise<unknown> = Promise.resolve();
  private loadPromise: Promise<void> | null = null;
  /** True once the first loadFromDisk (incl. migration) completed. */
  private loaded = false;
  private lastPersistedSignature: string | null = null;
  private tmpSeq = 0;
  /**
   * Set when a corrupt queue could NOT be renamed aside. The original evidence
   * must never be overwritten, so persistence is refused until the file is
   * repaired or isolated by hand (fail-closed, memory-only queue).
   */
  private isolationBlocked = false;

  constructor(options: PendingNativeCleanupStoreOptions) {
    this.paseoHome = options.paseoHome ?? resolvePaseoHome();
    this.filePath = options.filePath ?? defaultPendingNativeCleanupPath(this.paseoHome);
    this.now = options.now ?? (() => new Date());
    this.log = options.logger ?? console;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => task());
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private signature(): string {
    return JSON.stringify({ version: 1, items: [...this.itemsMap.values()] });
  }

  /** Atomic persist, skipped entirely when the collection did not change. */
  private async persistIfDirty(): Promise<void> {
    // Never overwrite a corrupt original that could not be isolated aside.
    if (this.isolationBlocked) return;
    const signature = this.signature();
    if (signature === this.lastPersistedSignature) return;
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${++this.tmpSeq}.tmp`;
    try {
      await writeFile(tmpPath, `${signature}\n`, "utf8");
      await rename(tmpPath, this.filePath);
    } catch (error) {
      try {
        await rm(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure; surface the original write error.
      }
      throw error;
    }
    this.lastPersistedSignature = signature;
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log.warn(
          `[archived-session-cleanup] Could not read pending cleanup queue ${this.filePath}`,
          error,
        );
        this.itemsMap = new Map();
        this.lastPersistedSignature = null;
        return;
      }
      // First run: one-time lossless migration from the legacy ledger.
      await this.migrateFromLegacyLedger();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.isolateCorruptFile("Corrupt pending cleanup queue");
      this.itemsMap = new Map();
      this.lastPersistedSignature = null;
      return;
    }
    const items = (parsed as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) {
      await this.isolateCorruptFile("Invalid pending cleanup queue shape");
      this.itemsMap = new Map();
      this.lastPersistedSignature = null;
      return;
    }
    this.itemsMap = new Map();
    for (const rawItem of items) {
      const item = coerceItem(rawItem);
      if (item) this.itemsMap.set(item.agentId, item);
      else this.log.warn("[archived-session-cleanup] Skipping invalid pending cleanup item", rawItem);
    }
    this.lastPersistedSignature = this.signature();
  }

  /**
   * P2-B: a corrupt queue is renamed aside to a timestamped backup BEFORE the
   * store starts empty, so the original evidence is preserved and the next
   * write creates a fresh file instead of clobbering the corrupt original. If
   * the rename itself fails, persistence is blocked (never overwrite evidence).
   */
  private async isolateCorruptFile(reason: string): Promise<void> {
    const ts = this.now().toISOString().replace(/[:.]/g, "-");
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath, ".json");
    const backupPath = path.join(dir, `${base}.corrupt-${ts}.json`);
    try {
      await rename(this.filePath, backupPath);
      this.log.warn(
        `[archived-session-cleanup] ${reason} ${this.filePath}; isolated to ${backupPath} and starting empty`,
      );
    } catch (error) {
      this.isolationBlocked = true;
      this.log.warn(
        `[archived-session-cleanup] ${reason} ${this.filePath}; could not isolate to ${backupPath}, refusing to overwrite the original`,
        error,
      );
    }
  }

  private async migrateFromLegacyLedger(): Promise<void> {
    const nowIso = this.now().toISOString();
    const migrated = new Map<string, PendingNativeCleanupItem>();
    for (const legacyPath of legacyLedgerPaths(this.paseoHome)) {
      let raw: string;
      try {
        raw = await readFile(legacyPath, "utf8");
      } catch {
        continue; // Missing/unreadable legacy file: nothing to migrate here.
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        this.log.warn(
          `[archived-session-cleanup] Could not parse legacy ledger ${legacyPath}; skipping migration`,
          error,
        );
        continue;
      }
      for (const item of migrateLegacyLedgerEntries(parsed, nowIso)) {
        if (!migrated.has(item.agentId)) migrated.set(item.agentId, item);
      }
      // The legacy file is intentionally preserved for rollback compatibility.
    }
    this.itemsMap = migrated;
    this.lastPersistedSignature = null;
    if (migrated.size > 0) {
      await this.persistIfDirty();
      this.log.warn(
        `[archived-session-cleanup] Migrated ${migrated.size} pending native cleanup(s) from the legacy ledger`,
      );
    }
  }

  /**
   * Startup-race guard: runs INSIDE the serial queue before any mutation. If
   * the first load has not completed yet, load from disk (incl. the one-time
   * migration) right here, so a mutation can never overwrite an existing
   * on-disk queue with empty memory or skip the migration. The resolved
   * loadPromise is shared with later external load() callers (no re-read).
   */
  private async ensureLoadedLocked(): Promise<void> {
    if (this.loaded) return;
    await this.loadFromDisk();
    this.loaded = true;
    this.loadPromise = Promise.resolve();
  }

  load(): Promise<void> {
    if (this.loaded) return this.loadPromise ?? Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = this.enqueue(async () => {
        // A queued mutation may have auto-loaded already; never read twice.
        if (this.loaded) return;
        await this.loadFromDisk();
        this.loaded = true;
      }).catch((error) => {
        // A failed load may be retried by a later caller.
        this.loadPromise = null;
        throw error;
      });
    }
    return this.loadPromise;
  }

  list(): readonly PendingNativeCleanupItem[] {
    return [...this.itemsMap.values()].map((item) => ({ ...item }));
  }

  get(agentId: string): PendingNativeCleanupItem | undefined {
    const item = this.itemsMap.get(agentId);
    return item ? { ...item } : undefined;
  }

  async add(item: PendingNativeCleanupItem): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoadedLocked();
      const existing = this.itemsMap.get(item.agentId);
      if (existing && JSON.stringify(existing) === JSON.stringify(item)) return;
      this.itemsMap.set(item.agentId, { ...item });
      await this.persistIfDirty();
    });
  }

  async remove(agentId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.ensureLoadedLocked();
      if (!this.itemsMap.has(agentId)) return false;
      this.itemsMap.delete(agentId);
      await this.persistIfDirty();
      return true;
    });
  }

  async setError(agentId: string, lastError: string | null): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoadedLocked();
      const existing = this.itemsMap.get(agentId);
      if (!existing || existing.lastError === lastError) return;
      this.itemsMap.set(agentId, { ...existing, lastError });
      await this.persistIfDirty();
    });
  }
}

export function createPendingNativeCleanupStore(
  options: PendingNativeCleanupStoreOptions = {},
): PendingNativeCleanupStore {
  return new FilePendingNativeCleanupStore(options);
}