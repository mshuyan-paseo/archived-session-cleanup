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
 *  - Abnormal loads never clobber the original. A queue that PARSES but has
 *    the wrong shape, or does not parse at all, is provably corrupt and is
 *    renamed aside to a timestamped backup before the store starts empty. A
 *    queue that cannot be READ (non-ENOENT error) has unknown content — it may
 *    be a perfectly valid file that is merely locked — so it is never moved or
 *    overwritten: the store starts empty in memory, persistence is blocked, and
 *    the blocker is re-checked on every later load/mutation until the file is
 *    readable (adopted/merged, or isolated when it proves corrupt) or gone.
 *    A corrupt file that could not be renamed aside stays blocked the same way.
 *  - One-time lossless migration: when this file does not exist yet, pending
 *    items are migrated from the legacy v0.2.0 ledger (both the historical
 *    `plugin-data/...` location actually written by the old store and the
 *    `plugins/...` location). `active`/`soft_archived`/`hard_deleted` history
 *    is ignored; the legacy file itself is preserved for rollback.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { sanitizeAuditError } from "../audit/audit-log";
import { redactAbsolutePaths, sanitizeErrorForLog } from "../../shared/sanitize";
import { resolvePaseoHome } from "../storage";

export interface PendingNativeCleanupItem {
  agentId: string;
  provider: string;
  nativeSessionId: string;
  cwd: string;
  detectedAt: string;
  lastError: string | null;
}

/**
 * Z2-211-03: compare two entry snapshots for the same queued generation. Copies
 * returned by `get()` carry an opaque token; plain snapshots fall back to the
 * immutable generation-bearing fields (lastError is excluded on purpose:
 * setError keeps the same queued residual).
 */
export function isSamePendingCleanupGeneration(
  a: PendingNativeCleanupItem | null | undefined,
  b: PendingNativeCleanupItem | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  const aToken = (a as GenerationStampedItem)[ENTRY_GENERATION];
  const bToken = (b as GenerationStampedItem)[ENTRY_GENERATION];
  if (aToken !== undefined || bToken !== undefined) return aToken === bToken;
  return (
    a.agentId === b.agentId &&
    a.provider === b.provider &&
    a.nativeSessionId === b.nativeSessionId &&
    a.cwd === b.cwd &&
    a.detectedAt === b.detectedAt
  );
}

/**
 * Z2-211-03 (dispatch 215-A): non-enumerable generation token attached to the
 * copies returned by `get()`. Every new enqueue of an agent id (and every item
 * adopted from disk) gets a fresh identity; `setError` keeps it. A conditional
 * `remove(agentId, expected)` only deletes when the stored entry still carries
 * the exact expected identity, so a delayed dequeue/revocation can never delete
 * a newer residual written for the same agent id in the meantime.
 */
const ENTRY_GENERATION = Symbol("pending-native-cleanup-generation");
type GenerationToken = { readonly agentId: string; readonly seq: number };
interface GenerationStampedItem extends PendingNativeCleanupItem {
  readonly [ENTRY_GENERATION]?: GenerationToken;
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
  /**
   * Dequeue; resolves true when an item was actually removed. With `expected`
   * (a copy previously obtained from `get()`), removal is generation-conditional:
   * if the current entry is a newer generation the call is a silent no-op that
   * returns false and never touches memory or disk.
   */
  remove(agentId: string, expected?: PendingNativeCleanupItem): Promise<boolean>;
  /**
   * Record a retry failure while keeping the item queued. With `expected` (a copy previously
   * obtained from `get()`), the write is generation-conditional: a delayed failure belonging to
   * an older residual must never overwrite a newer same-id generation's `lastError` (218-A /
   * ASC-Z2-01). Without `expected` the historical unconditional behavior is preserved.
   */
  setError(agentId: string, lastError: string | null, expected?: PendingNativeCleanupItem): Promise<void>;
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

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Valid items of a parsed queue document, keyed by agent id. */
function buildItemMap(items: unknown[], log: { warn: (...args: unknown[]) => void }): Map<string, PendingNativeCleanupItem> {
  const map = new Map<string, PendingNativeCleanupItem>();
  for (const rawItem of items) {
    const item = coerceItem(rawItem);
    if (item) map.set(item.agentId, item);
    // ASC04 (dispatch 144-M): a parsed-but-invalid item can still carry a legitimate absolute
    // `cwd` / credentials / e-mail. The warn exit uses the full shared funnel (all paths +
    // credentials + e-mail, strict 500 cap) instead of the former credential-only filter.
    else log.warn("[archived-session-cleanup] Skipping invalid pending cleanup item", sanitizeErrorForLog(JSON.stringify(rawItem), 500));
  }
  return map;
}

class FilePendingNativeCleanupStore implements PendingNativeCleanupStore {
  readonly filePath: string;
  private readonly paseoHome: string;
  private readonly now: () => Date;
  private readonly log: { warn: (...args: unknown[]) => void };

  private itemsMap = new Map<string, PendingNativeCleanupItem>();
  /** Z2-211-03: per-entry generation identity, never serialized to disk. */
  private generations = new Map<string, GenerationToken>();
  private generationSeq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private loadPromise: Promise<void> | null = null;
  /** True once the first loadFromDisk (incl. migration) completed. */
  private loaded = false;
  private lastPersistedSignature: string | null = null;
  private tmpSeq = 0;
  /**
   * Why persistence is currently refused (fail-closed, memory-only queue):
   *  - `unreadable`: the on-disk queue could not be read (non-ENOENT). Its
   *    content is unknown, so it is neither moved nor overwritten.
   *  - `isolation-failed`: a provably corrupt queue could not be renamed
   *    aside; the original evidence must never be overwritten.
   * Either way `attemptRecoveryLocked()` re-checks on every later
   * load/mutation and clears the block as soon as the condition is gone.
   */
  private persistBlocked: "unreadable" | "isolation-failed" | null = null;

  constructor(options: PendingNativeCleanupStoreOptions) {
    this.paseoHome = options.paseoHome ?? resolvePaseoHome();
    this.filePath = options.filePath ?? defaultPendingNativeCleanupPath(this.paseoHome);
    this.now = options.now ?? (() => new Date());
    this.log = options.logger ?? console;
  }

  /**
   * ASC-A2 (dispatch 140-B, extended by 144-M): queue/backup/legacy paths embed
   * private absolute paths (PASEO_HOME defaults under the OS home; on Windows
   * the temp dir is under the home too). Redact EVERY absolute path in LOG text
   * through the shared scanner — the raw `filePath` stays intact for every
   * filesystem operation and path comparison.
   */
  private logPath(p: string): string {
    return redactAbsolutePaths(p);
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

  private nextGeneration(agentId: string): GenerationToken {
    this.generationSeq += 1;
    return Object.freeze({ agentId, seq: this.generationSeq });
  }

  /** Assign fresh identities to adopted disk items while keeping the listed memory entries' tokens. */
  private adoptGenerations(keepExisting: ReadonlySet<string> = new Set()): void {
    const next = new Map<string, GenerationToken>();
    for (const agentId of this.itemsMap.keys()) {
      const existing = keepExisting.has(agentId) ? this.generations.get(agentId) : undefined;
      next.set(agentId, existing ?? this.nextGeneration(agentId));
    }
    this.generations = next;
  }

  /** A copy for callers carrying the entry's current generation identity. */
  private viewWithGeneration(agentId: string, item: PendingNativeCleanupItem): PendingNativeCleanupItem {
    const copy: GenerationStampedItem = { ...item };
    const token = this.generations.get(agentId);
    if (token) {
      Object.defineProperty(copy, ENTRY_GENERATION, {
        value: token,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    }
    return copy;
  }

  /**
   * True only when `expected` still names the entry currently stored for
   * `agentId`. Copies returned by `get()` carry the opaque generation token;
   * a plain snapshot without the hidden token (tests, reconstructed values)
   * falls back to the immutable generation-bearing fields (lastError excluded
   * because setError keeps the same queued residual).
   */
  private isExpectedGeneration(
    agentId: string,
    current: PendingNativeCleanupItem,
    expected: PendingNativeCleanupItem,
  ): boolean {
    const expectedToken = (expected as GenerationStampedItem)[ENTRY_GENERATION];
    if (expectedToken !== undefined) return this.generations.get(agentId) === expectedToken;
    return (
      current.agentId === expected.agentId &&
      current.provider === expected.provider &&
      current.nativeSessionId === expected.nativeSessionId &&
      current.cwd === expected.cwd &&
      current.detectedAt === expected.detectedAt
    );
  }

  /** Atomic persist, skipped entirely when the collection did not change. */
  private async persistIfDirty(): Promise<void> {
    // Never write while an unreadable or not-yet-isolated original is in place.
    if (!(await this.attemptRecoveryLocked())) return;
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
      if (errnoCode(error) === "ENOENT") {
        // First run: one-time lossless migration from the legacy ledger.
        await this.migrateFromLegacyLedger();
        return;
      }
      // Non-ENOENT: the content is unknown (possibly a valid queue that is
      // locked or temporarily unreadable). Never start empty and overwrite it.
      this.persistBlocked = "unreadable";
      this.itemsMap = new Map();
      this.generations = new Map();
      this.lastPersistedSignature = null;
      this.log.warn(
        `[archived-session-cleanup] Could not read pending cleanup queue ${this.logPath(this.filePath)}; refusing to overwrite it until it becomes readable`,
        sanitizeErrorForLog(error),
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.startEmptyAfterIsolation("Corrupt pending cleanup queue");
      return;
    }
    const items = (parsed as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) {
      await this.startEmptyAfterIsolation("Invalid pending cleanup queue shape");
      return;
    }
    this.itemsMap = buildItemMap(items, this.log);
    this.adoptGenerations();
    this.lastPersistedSignature = this.signature();
  }

  /** Isolate a provably corrupt queue, then start empty (blocked if it failed). */
  private async startEmptyAfterIsolation(reason: string): Promise<void> {
    await this.isolateCorruptFile(reason);
    this.itemsMap = new Map();
    this.generations = new Map();
    this.lastPersistedSignature = null;
  }

  /**
   * P2-B / R2 P2-1: a corrupt queue is renamed aside to a timestamped backup
   * BEFORE the store starts empty, so the original evidence is preserved and
   * the next write creates a fresh file instead of clobbering the corrupt
   * original. If the rename fails, persistence is blocked (never overwrite
   * evidence) and retried by `attemptRecoveryLocked()` on later mutations.
   */
  private async isolateCorruptFile(reason: string): Promise<void> {
    const ts = this.now().toISOString().replace(/[:.]/g, "-");
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath, ".json");
    const backupPath = path.join(dir, `${base}.corrupt-${ts}.json`);
    try {
      await rename(this.filePath, backupPath);
      this.persistBlocked = null;
      this.log.warn(
        `[archived-session-cleanup] ${reason} ${this.logPath(this.filePath)}; isolated to ${this.logPath(backupPath)} and starting empty`,
      );
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        // Removed or moved by hand in the meantime: nothing left to protect.
        this.unblock(`${reason} ${this.logPath(this.filePath)} is already gone`);
        return;
      }
      this.persistBlocked = "isolation-failed";
      this.log.warn(
        `[archived-session-cleanup] ${reason} ${this.logPath(this.filePath)}; could not isolate to ${this.logPath(backupPath)}, refusing to overwrite the original`,
        sanitizeErrorForLog(error),
      );
    }
  }

  private unblock(message: string): void {
    const was = this.persistBlocked;
    this.persistBlocked = null;
    if (was) {
      this.log.warn(`[archived-session-cleanup] Pending cleanup queue persistence resumed: ${message}`);
    }
  }

  /**
   * Re-check the blocker, one attempt per later load/mutation (no timers, no
   * background loop). Recovery succeeds when
   *  - the file is gone (removed/isolated by hand) → fresh start;
   *  - it reads and parses → its items are merged into memory (items recorded
   *    while blocked are newer and win per agent id), so nothing is lost;
   *  - it reads but is corrupt → it is isolated now (still blocked if that fails).
   * Returns false while still blocked: the caller must not write.
   */
  private async attemptRecoveryLocked(): Promise<boolean> {
    if (!this.persistBlocked) return true;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        this.lastPersistedSignature = null;
        this.unblock(`${this.logPath(this.filePath)} was removed by hand`);
        return true;
      }
      this.log.warn(
        `[archived-session-cleanup] Pending cleanup queue ${this.logPath(this.filePath)} is still unreadable; refusing to overwrite it`,
        sanitizeErrorForLog(error),
      );
      return false;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const items = (parsed as { items?: unknown } | null | undefined)?.items;
    if (Array.isArray(items)) {
      const diskMap = buildItemMap(items, this.log);
      // Keep the on-disk order; an item recorded while blocked is newer and
      // replaces its stale on-disk copy in place. Memory-only items follow.
      const merged = new Map<string, PendingNativeCleanupItem>();
      for (const [agentId, item] of diskMap) merged.set(agentId, this.itemsMap.get(agentId) ?? item);
      for (const [agentId, item] of this.itemsMap) {
        if (!diskMap.has(agentId)) merged.set(agentId, item);
      }
      const memoryIds = new Set(this.itemsMap.keys());
      this.itemsMap = merged;
      // Z2-211-03: memory entries keep their exact generation; disk-only items
      // adopted by this merge receive fresh identities.
      this.adoptGenerations(memoryIds);
      // Dirty check against what is on disk now; memory-only items force a write.
      this.lastPersistedSignature = JSON.stringify({ version: 1, items: [...diskMap.values()] });
      this.unblock(`${this.logPath(this.filePath)} is readable again; ${diskMap.size} queued item(s) merged`);
      return true;
    }
    await this.isolateCorruptFile("Corrupt pending cleanup queue");
    return !this.persistBlocked;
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
          `[archived-session-cleanup] Could not parse legacy ledger ${this.logPath(legacyPath)}; skipping migration`,
          sanitizeErrorForLog(error),
        );
        continue;
      }
      for (const item of migrateLegacyLedgerEntries(parsed, nowIso)) {
        if (!migrated.has(item.agentId)) migrated.set(item.agentId, item);
      }
      // The legacy file is intentionally preserved for rollback compatibility.
    }
    this.itemsMap = migrated;
    this.adoptGenerations();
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
    if (this.loaded) {
      if (!this.persistBlocked) return this.loadPromise ?? Promise.resolve();
      // The first load hit an unreadable/unisolated queue: re-check it now.
      return this.enqueue(async () => {
        await this.attemptRecoveryLocked();
      });
    }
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
    return item ? this.viewWithGeneration(agentId, item) : undefined;
  }

  async add(item: PendingNativeCleanupItem): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoadedLocked();
      const existing = this.itemsMap.get(item.agentId);
      if (existing && JSON.stringify(existing) === JSON.stringify(item)) return;
      this.itemsMap.set(item.agentId, { ...item });
      // Any actual enqueue/replace is a new generation, even for the same id or
      // an identical timestamp. The no-op add above keeps the existing identity.
      this.generations.set(item.agentId, this.nextGeneration(item.agentId));
      await this.persistIfDirty();
    });
  }

  async remove(agentId: string, expected?: PendingNativeCleanupItem): Promise<boolean> {
    return this.enqueue(async () => {
      await this.ensureLoadedLocked();
      const previous = new Map(this.itemsMap);
      const previousGenerations = new Map(this.generations);
      const current = previous.get(agentId);
      if (!current) return false;
      // Z2-211-03: a stale dequeue/revocation for an older generation must never
      // delete the newer residual currently queued under the same agent id.
      if (expected !== undefined && !this.isExpectedGeneration(agentId, current, expected)) return false;
      this.itemsMap.delete(agentId);
      try {
        await this.persistIfDirty();
        // ASC-01 (dispatch 207-D): a blocked/unreadable persistence layer makes
        // persistIfDirty return WITHOUT writing. A dequeue that did not reach
        // the disk must not look successful: the stale on-disk entry would be
        // merged/restored later, so fail this removal explicitly and roll the
        // in-memory item back (keeping the queue equal to disk and retryable).
        if (this.itemsMap.has(agentId) || this.signature() !== this.lastPersistedSignature) {
          throw new Error("Pending cleanup queue removal was not persisted");
        }
      } catch (error) {
        // Z2-211-04: roll back ONLY this removal. persistIfDirty() may have run
        // attemptRecoveryLocked(), which merged disk-only items into `itemsMap`
        // and adopted them. Restoring the pre-call map wholesale would silently
        // drop those recovered items (and the next write would erase them on
        // disk). Start from the current (possibly merged) map, restore the
        // removed entry with its prior in-memory value at its original relative
        // position, and keep every disk-only item appended in merge order.
        const mergedAfterFailure = this.itemsMap;
        const restored = new Map<string, PendingNativeCleanupItem>();
        for (const [key, priorItem] of previous) {
          if (key === agentId) restored.set(key, priorItem);
          else if (mergedAfterFailure.has(key)) restored.set(key, mergedAfterFailure.get(key)!);
          else restored.set(key, priorItem);
        }
        for (const [key, mergedItem] of mergedAfterFailure) {
          if (!restored.has(key)) restored.set(key, mergedItem);
        }
        this.itemsMap = restored;
        const restoredGenerations = new Map<string, GenerationToken>();
        for (const key of restored.keys()) {
          const priorToken = previous.has(key) ? previousGenerations.get(key) : undefined;
          const token = priorToken ?? this.generations.get(key) ?? this.nextGeneration(key);
          restoredGenerations.set(key, token);
        }
        this.generations = restoredGenerations;
        throw error;
      }
      this.generations.delete(agentId);
      return true;
    });
  }

  async setError(agentId: string, lastError: string | null, expected?: PendingNativeCleanupItem): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoadedLocked();
      const existing = this.itemsMap.get(agentId);
      // 218-A / ASC-Z2-01: only the exact captured generation may receive this error. A newer
      // same-id generation queued meanwhile keeps its own lastError untouched.
      if (expected !== undefined && (!existing || !this.isExpectedGeneration(agentId, existing, expected))) return;
      // Dispatch 51-A G1-05: the queue is a durable trail — redact credential material before
      // persisting (same contract as the audit log), so raw CLI stderr never lands verbatim on disk.
      const sanitized = sanitizeAuditError(lastError);
      if (!existing || existing.lastError === sanitized) return;
      this.itemsMap.set(agentId, { ...existing, lastError: sanitized });
      if (!this.generations.has(agentId)) this.generations.set(agentId, this.nextGeneration(agentId));
      await this.persistIfDirty();
    });
  }
}

export function createPendingNativeCleanupStore(
  options: PendingNativeCleanupStoreOptions = {},
): PendingNativeCleanupStore {
  return new FilePendingNativeCleanupStore(options);
}
