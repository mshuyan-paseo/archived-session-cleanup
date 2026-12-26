// Committed, single-writer v2 residual ledger (three persistent states only).
// Public operations are CAS commands keyed by recordId + generation. A write
// failure never mutates the committed snapshot.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "../atomic-write.ts";
import { buildMigratedLedger, isValidRecordId, makeRecordId, migrateLegacyItems } from "./migration.ts";
import { sanitizeErrorForLog } from "../../shared/sanitize";
import type {
  EnqueueInput,
  LedgerCommand,
  LedgerFile,
  RecordState,
  ResidualRecord,
  ResidualRef,
  TransactResult,
} from "./types.ts";

export interface LedgerHooks {
  /** Test seam: lets a test abort a signal or fail a write at a precise point. */
  beforePersist?: (next: LedgerFile, command: LedgerCommand | "migration") => void | Promise<void>;
}

export interface ResidualLedgerOptions {
  /** Path of the NEW v2 ledger file, e.g. .../residual-ledger.v2.json */
  filePath: string;
  /** Old v1 queue; defaults to sibling pending-native-cleanups.json. Never modified. */
  legacyFilePath?: string;
  now?: () => Date;
  logger?: { warn: (...args: unknown[]) => void };
  hooks?: LedgerHooks;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function cloneState(state: LedgerFile): LedgerFile {
  return structuredClone(state);
}

/**
 * Durable diagnostic text persisted in the ledger (lastError / U reason /
 * residue labels) always passes the shared redaction + 500-char cap funnel, so
 * credentials, absolute paths and e-mail addresses never land verbatim on disk.
 */
function safeDiagnostic(text: string): string {
  return sanitizeErrorForLog(text, 500);
}

function isRecordState(value: unknown): value is RecordState {
  return value === "pending" || value === "purging" || value === "needs_attention";
}

function validateLedger(value: unknown): LedgerFile {
  if (!value || typeof value !== "object") throw new Error("ledger is not an object");
  const doc = value as Record<string, unknown>;
  if (doc.version !== 2) throw new Error("ledger version is not 2");
  if (!Number.isInteger(doc.nextGeneration) || (doc.nextGeneration as number) < 1) {
    throw new Error("invalid nextGeneration");
  }
  if (!Array.isArray(doc.records)) throw new Error("records is not an array");
  const seenIds = new Set<string>();
  let maxGeneration = 0;
  for (const raw of doc.records) {
    if (!raw || typeof raw !== "object") throw new Error("record is not an object");
    const r = raw as Record<string, unknown>;
    if (typeof r.recordId !== "string" || r.recordId.length === 0) throw new Error("invalid recordId");
    if (!Number.isInteger(r.generation) || (r.generation as number) < 1) throw new Error("invalid generation");
    if (!isValidRecordId(r.recordId, r.generation as number)) throw new Error("recordId/generation mismatch");
    if (seenIds.has(r.recordId)) throw new Error("duplicate recordId");
    seenIds.add(r.recordId);
    maxGeneration = Math.max(maxGeneration, r.generation as number);
    if (typeof r.agentId !== "string" || typeof r.provider !== "string" || typeof r.nativeSessionId !== "string" ||
        typeof r.cwd !== "string" || typeof r.detectedAt !== "string") {
      throw new Error("invalid record fields");
    }
    if (!isRecordState(r.state)) throw new Error("invalid persistent state");
    if (r.state === "purging") {
      if (typeof r.activeAttemptId !== "string" || r.activeAttemptId.length === 0) {
        throw new Error("purging record lacks activeAttemptId");
      }
    } else if (r.activeAttemptId !== null) {
      throw new Error("non-purging record carries activeAttemptId");
    }
    if (r.reason !== null && typeof r.reason !== "string") throw new Error("invalid reason");
    if (r.lastError !== null && typeof r.lastError !== "string") throw new Error("invalid lastError");
    if (typeof r.updatedAt !== "string") throw new Error("invalid updatedAt");
    if (!Array.isArray(r.residueLocations)) throw new Error("invalid residueLocations");
    for (const loc of r.residueLocations) {
      if (!loc || typeof loc !== "object") throw new Error("invalid residue location");
      const view = loc as Record<string, unknown>;
      if (typeof view.category !== "string" || typeof view.location !== "string") {
        throw new Error("invalid residue location fields");
      }
    }
  }
  if ((doc.nextGeneration as number) <= maxGeneration) throw new Error("nextGeneration not above max generation");
  return doc as unknown as LedgerFile;
}

function findRecord(state: LedgerFile, ref: ResidualRef): ResidualRecord | undefined {
  const rec = state.records.find((r) => r.recordId === ref.recordId);
  return rec;
}

function requireRef(state: LedgerFile, ref: ResidualRef): { record?: ResidualRecord; failure?: TransactResult } {
  const record = findRecord(state, ref);
  if (!record) return { failure: { applied: false, reason: "not_found" } };
  if (record.generation !== ref.generation) return { failure: { applied: false, reason: "stale" } };
  return { record };
}

function applyEnqueue(state: LedgerFile, item: EnqueueInput, nowIso: string): { recordId: string; generation: number } {
  // Supersede only not-yet-committed records of the same agentId. An older
  // purging record remains as its own row; the new pending row coexists.
  state.records = state.records.filter(
    (r) => !(r.agentId === item.agentId && (r.state === "pending" || r.state === "needs_attention")),
  );
  const generation = state.nextGeneration;
  state.nextGeneration += 1;
  const recordId = makeRecordId(generation);
  state.records.push({
    recordId,
    generation,
    agentId: item.agentId,
    provider: item.provider,
    nativeSessionId: item.nativeSessionId,
    cwd: item.cwd,
    detectedAt: item.detectedAt,
    state: "pending",
    activeAttemptId: null,
    reason: null,
    residueLocations: [],
    lastError: item.lastError == null ? null : safeDiagnostic(item.lastError),
    updatedAt: nowIso,
  });
  return { recordId, generation };
}

export class ResidualLedger {
  filePath: string;
  legacyFilePath: string;
  now: () => Date;
  log: { warn: (...args: unknown[]) => void };
  hooks: LedgerHooks;
  committedState: LedgerFile | null = null;
  loaded = false;
  loadPromise: Promise<void> | null = null;
  queue: Promise<unknown> = Promise.resolve();
  pendingEnqueues: EnqueueInput[] = [];
  backupPath: string | null = null;
  recoveryWarnings: string[] = [];

  constructor(options: ResidualLedgerOptions) {
    this.filePath = options.filePath;
    this.legacyFilePath = options.legacyFilePath ?? path.join(path.dirname(options.filePath), "pending-native-cleanups.json");
    this.now = options.now ?? (() => new Date());
    this.log = options.logger ?? console;
    this.hooks = options.hooks ?? {};
  }

  enqueueTask<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => task());
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async ensureLoadedLocked(): Promise<void> {
    if (this.loaded) return;
    try {
      await this.loadFromDisk();
      this.loaded = true;
      this.loadPromise = Promise.resolve();
    } catch (error) {
      this.loadPromise = null;
      throw error;
    }
  }

  load(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = this.enqueueTask(async () => {
        await this.ensureLoadedLocked();
      }).catch((error) => {
        this.loadPromise = null;
        throw error;
      });
    }
    return this.loadPromise;
  }

  committed(): LedgerFile {
    if (!this.loaded || this.committedState === null) throw new Error("ledger not loaded");
    return cloneState(this.committedState);
  }

  /**
   * Lightweight synchronous probe for the observer's resurrection path: true
   * only when the committed snapshot currently holds a record for `agentId`
   * that `revokeForAgent` would remove (pending / needs_attention). Never
   * clones the snapshot and never writes. `purging` records are not revocable.
   */
  hasRevocable(agentId: string): boolean {
    if (!this.loaded || this.committedState === null) return false;
    return this.committedState.records.some(
      (r) => r.agentId === agentId && (r.state === "pending" || r.state === "needs_attention"),
    );
  }

  /**
   * R137 / ASC-3: true while the committed snapshot still holds a `purging`
   * record for `agentId`. Used by the observer's deferred-revocation retry so
   * an id is kept pending until the gate withdraws the row back to pending.
   */
  hasPurgingForAgent(agentId: string): boolean {
    if (!this.loaded || this.committedState === null) return false;
    return this.committedState.records.some(
      (r) => r.agentId === agentId && r.state === "purging",
    );
  }

  whenIdle(): Promise<void> {
    return this.queue.then(() => undefined);
  }

  async persistFile(next: LedgerFile, command: LedgerCommand | "migration"): Promise<void> {
    await this.hooks.beforePersist?.(next, command);
    // r3-11: single atomic-write utility (tmp + fsync + rename with Windows retry).
    await writeFileAtomic(this.filePath, `${JSON.stringify(next, null, 2)}\n`);
  }

  async loadFromDisk(): Promise<void> {
    let rawBytes: Buffer;
    try {
      rawBytes = await readFile(this.filePath);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        await this.migrateLegacyOrEmpty();
        return;
      }
      // Unreadable: never overwrite or guess. Retry is possible on next load().
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString("utf8"));
      this.committedState = validateLedger(parsed);
    } catch (error) {
      // r3-9/10: byte-exact Buffer backup once, persist empty v2 immediately,
      // continue working; later restarts read valid empty v2 (no new backup).
      const backup = await this.writeUniqueBackup(this.filePath, rawBytes, "corrupt");
      this.backupPath = backup;
      const notice = `v2 ledger corrupt; isolated byte-exact backup ${path.basename(backup)} and started empty`;
      this.recoveryWarnings.push(notice);
      this.log.warn(`[archived-session-cleanup] ${notice}`);
      const empty: LedgerFile = { version: 2, nextGeneration: 1, records: [] };
      await this.persistFile(empty, "migration");
      this.committedState = empty;
      void error;
    }
  }

  async writeUniqueBackup(source: string, bytes: Buffer, kind: string): Promise<string> {
    await mkdir(path.dirname(source), { recursive: true });
    const stem = path.basename(source, path.extname(source));
    const ts = this.now().toISOString().replace(/[:.]/g, "-");
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const suffix = attempt === 0 ? "" : `-${attempt}`;
      const backupPath = path.join(path.dirname(source), `${stem}.${kind}-${ts}${suffix}.json`);
      try {
        await writeFile(backupPath, bytes, { flag: "wx" });
        return backupPath;
      } catch (error) {
        if (errnoCode(error) === "EEXIST") continue;
        throw error;
      }
    }
    throw new Error("could not allocate unique backup path");
  }

  async migrateLegacyOrEmpty(): Promise<void> {
    let rawBytes: Buffer;
    try {
      rawBytes = await readFile(this.legacyFilePath);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        await this.migrateV02LegacyOrEmpty();
        return;
      }
      throw error;
    }
    // r2-3: backup BEFORE writing the new format. The backup is byte-exact.
    this.backupPath = await this.writeUniqueBackup(this.legacyFilePath, rawBytes, "v1-backup");
    let parsed: unknown;
    let invalidReason: string | null = null;
    try {
      parsed = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      invalidReason = "legacy pending queue is not valid JSON";
    }
    const items = invalidReason === null ? (parsed as { items?: unknown } | null)?.items : undefined;
    if (invalidReason === null && !Array.isArray(items)) {
      invalidReason = "legacy pending queue has no items array";
    }
    if (invalidReason !== null) {
      const notice = `${invalidReason}; byte-exact backup ${path.basename(this.backupPath)} created, persisted empty v2 and continuing`;
      this.recoveryWarnings.push(notice);
      this.log.warn(`[archived-session-cleanup] ${notice}`);
      const empty: LedgerFile = { version: 2, nextGeneration: 1, records: [] };
      await this.persistFile(empty, "migration");
      this.committedState = empty;
      return;
    }
    const migrated = migrateLegacyItems(items as readonly unknown[], this.now().toISOString());
    if (migrated.needsAttentionIndexes.length > 0) {
      // Static, count-only warning: raw legacy content (paths, credentials,
      // e-mail) is never echoed into logs; the sanitized values live on the U records.
      this.log.warn(
        `[archived-session-cleanup] legacy residual queue: ${migrated.needsAttentionIndexes.length} incomplete or corrupt item(s) converted to needs_attention`,
      );
    }
    const next: LedgerFile = {
      version: 2,
      nextGeneration: migrated.records.length + 1,
      records: migrated.records,
    };
    await this.persistFile(next, "migration");
    this.committedState = next;
  }

  /**
   * One-time lossless adoption of the historical v0.2.0 ledger (the old store
   * only consulted it when `pending-native-cleanups.json` did not exist). The
   * legacy files are read-only and never rewritten; complete `pending_retry`
   * entries become pending records, entries with an empty/legacy provider or
   * missing fields become needs_attention through the same per-entry rules.
   */
  async migrateV02LegacyOrEmpty(): Promise<void> {
    const items: unknown[] = [];
    const seenAgents = new Set<string>();
    for (const legacyPath of this.v02LegacyPaths()) {
      let raw: string;
      try {
        raw = await readFile(legacyPath, "utf8");
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        this.log.warn(
          `[archived-session-cleanup] legacy ledger ${path.basename(legacyPath)} is not valid JSON; skipping legacy migration`,
        );
        continue;
      }
      const entries = (parsed as { entries?: unknown } | null)?.entries;
      if (!Array.isArray(entries)) continue;
      for (const rawEntry of entries) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const entry = rawEntry as Record<string, unknown>;
        if (entry.nativeSyncState !== "pending_retry") continue;
        if (typeof entry.agentId !== "string" || entry.agentId.length === 0) continue;
        if (typeof entry.nativeSessionId !== "string" || entry.nativeSessionId.length === 0) continue;
        if (seenAgents.has(entry.agentId)) continue;
        seenAgents.add(entry.agentId);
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
                : this.now().toISOString(),
          lastError: typeof entry.lastError === "string" ? entry.lastError : null,
        });
      }
    }
    if (items.length === 0) {
      this.committedState = { version: 2, nextGeneration: 1, records: [] };
      return;
    }
    const next = buildMigratedLedger(items, this.now().toISOString());
    await this.persistFile(next, "migration");
    this.committedState = next;
    this.log.warn(
      `[archived-session-cleanup] Migrated ${items.length} pending native cleanup(s) from the legacy v0.2.0 ledger`,
    );
  }

  /** Read-only candidate paths of the historical v0.2.0 ledger (never modified). */
  v02LegacyPaths(): string[] {
    const dir = path.dirname(this.filePath);
    const paths = [path.join(dir, "ledger.json")];
    if (path.basename(dir) === "archived-session-cleanup" && path.basename(path.dirname(dir)) === "plugin-data") {
      const paseoHome = path.dirname(path.dirname(dir));
      paths.push(path.join(paseoHome, "plugins", "archived-session-cleanup", "ledger.json"));
    }
    return paths;
  }

  /** Resolved v2 ledger path under a Paseo home (plugin-data, never plugins/). */
  static defaultPath(paseoHome: string): string {
    return path.join(paseoHome, "plugin-data", "archived-session-cleanup", "residual-ledger.v2.json");
  }

  transact(command: LedgerCommand): Promise<TransactResult> {
    return this.enqueueTask(async () => {
      await this.ensureLoadedLocked();
      const next = cloneState(this.committedState as LedgerFile);
      const nowIso = this.now().toISOString();
      // Replay enqueue intents that failed to persist earlier (never lost).
      for (const pending of this.pendingEnqueues) applyEnqueue(next, pending, nowIso);
      let result: TransactResult;
      if (command.type === "enqueue") {
        const created = applyEnqueue(next, command.item, nowIso);
        result = { applied: true, recordId: created.recordId, generation: created.generation };
      } else {
        result = this.applyCommand(next, command, nowIso);
      }
      if (!result.applied) return result;
      try {
        await this.persistFile(next, command);
      } catch (error) {
        if (command.type === "enqueue") this.pendingEnqueues.push(command.item);
        throw error;
      }
      this.pendingEnqueues = [];
      this.committedState = next;
      return result;
    });
  }

  applyCommand(state: LedgerFile, command: Exclude<LedgerCommand, { type: "enqueue" }>, nowIso: string): TransactResult {
    switch (command.type) {
      case "revokeForAgent": {
        const before = state.records.length;
        state.records = state.records.filter(
          (r) => !(r.agentId === command.agentId && (r.state === "pending" || r.state === "needs_attention")),
        );
        if (state.records.length === before) return { applied: false, reason: "not_found" };
        return { applied: true };
      }
      case "beginAttempts": {
        if (command.refs.length === 0) return { applied: false, reason: "state" };
        const ids = new Set<string>();
        for (const ref of command.refs) {
          if (ids.has(ref.recordId)) return { applied: false, reason: "state" };
          ids.add(ref.recordId);
          const checked = requireRef(state, ref);
          if (checked.failure) return checked.failure;
          if (checked.record!.state !== "pending") return { applied: false, reason: "state" };
        }
        for (const ref of command.refs) {
          const rec = findRecord(state, ref)!;
          rec.state = "purging";
          rec.activeAttemptId = command.attemptId;
          rec.updatedAt = nowIso;
        }
        return { applied: true };
      }
      case "completeClean": {
        const checked = requireRef(state, command.ref);
        if (checked.failure) return checked.failure;
        const rec = checked.record!;
        // P: verified clean by read-only inspection; Q: matching attempt only;
        // U: only the engine's explicit recheck calls this after inspect=clean.
        if (rec.state === "purging") {
          if (!command.attemptId || rec.activeAttemptId !== command.attemptId) {
            return { applied: false, reason: "stale" };
          }
        }
        state.records = state.records.filter((r) => r.recordId !== rec.recordId);
        return { applied: true };
      }
      case "markNeedsAttention": {
        const checked = requireRef(state, command.ref);
        if (checked.failure) return checked.failure;
        const rec = checked.record!;
        if (rec.state === "purging" && rec.activeAttemptId !== command.attemptId) {
          return { applied: false, reason: "stale" };
        }
        rec.state = "needs_attention";
        rec.activeAttemptId = null;
        rec.reason = safeDiagnostic(command.reason);
        rec.residueLocations = command.residues.map((view) => ({
          category: view.category,
          location: safeDiagnostic(view.location),
        }));
        rec.lastError = null;
        rec.updatedAt = nowIso;
        return { applied: true };
      }
      case "recordFailure": {
        const checked = requireRef(state, command.ref);
        if (checked.failure) return checked.failure;
        const rec = checked.record!;
        if (rec.state === "purging") {
          if (!command.attemptId || rec.activeAttemptId !== command.attemptId) {
            return { applied: false, reason: "stale" };
          }
        } else if (rec.state === "needs_attention") {
          return { applied: false, reason: "state" };
        }
        rec.state = "pending";
        rec.activeAttemptId = null;
        rec.lastError = safeDiagnostic(command.lastError);
        rec.updatedAt = nowIso;
        return { applied: true };
      }
      case "abortAttempts": {
        let changed = false;
        for (const rec of state.records) {
          if (rec.state === "purging" && rec.activeAttemptId === command.attemptId) {
            rec.state = "pending";
            rec.activeAttemptId = null;
            rec.lastError = "已取消";
            rec.updatedAt = nowIso;
            changed = true;
          }
        }
        return changed ? { applied: true } : { applied: false, reason: "not_found" };
      }
      case "reopen": {
        const checked = requireRef(state, command.ref);
        if (checked.failure) return checked.failure;
        const rec = checked.record!;
        if (rec.state !== "needs_attention") return { applied: false, reason: "state" };
        rec.state = "pending";
        rec.activeAttemptId = null;
        rec.reason = null;
        rec.residueLocations = [];
        rec.lastError = null;
        rec.updatedAt = nowIso;
        return { applied: true };
      }
    }
  }
}

export function createResidualLedger(options: ResidualLedgerOptions): ResidualLedger {
  return new ResidualLedger(options);
}
