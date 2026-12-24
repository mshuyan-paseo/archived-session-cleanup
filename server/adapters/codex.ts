import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { ArchivedAgentRecord } from "../cleanup";
import { assertSafeId } from "../safe-id";
import { unwrapNativeSessionId } from "./extract";
import {
  cleanUnknown,
  invalidIdInspection,
  invalidIdRefusal,
  isAbsentError,
  isBusySqliteError,
  isValidUuid,
  retryableUnknown,
  unknownFromError,
} from "./lifecycle";
import { openReadOnlySqlite } from "./sqlite";
import type {
  AdapterDependencies,
  LifecycleAdapter,
  LifecycleNativeTarget,
  NativeInspection,
  PurgeReport,
  ResidueView,
} from "./types";
import { runProviderCommand } from "./util";

/**
 * Codex keeps threads globally. Deletion stays with the official CLI
 * (`codex delete <thread> --force`); the 229-5 `inspect` half is read-only and
 * opens the state database (`CODEX_HOME` / `<home>/.codex/state_5.sqlite`)
 * with a read-only connection. It selects ONLY the identifier/path columns
 * `threads.id` and `threads.rollout_path` — never title, first_user_message,
 * preview, content or any session-file body. It also scans `sessions/` and
 * `archived_sessions/` by filename only (filename contains the UUID).
 */

export function resolveCodexRoot(options: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = options.env ?? process.env;
  const raw = env.CODEX_HOME;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  return path.join(options.home ?? homedir(), ".codex");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isAbsentError(error)) return false;
    throw error;
  }
}

/** Filename-only scan; never opens a session file. */
async function findSessionFilesByName(root: string, threadId: string): Promise<string[]> {
  const needle = threadId.toLowerCase();
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isAbsentError(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().includes(needle)) {
        found.push(full);
      }
    }
  }
  await walk(path.join(root, "sessions"));
  await walk(path.join(root, "archived_sessions"));
  return found;
}

function fileLocation(filePath: string): string {
  // Only a category/relative label is returned to the engine/UI.
  return `会话文件名包含该 UUID（${path.basename(filePath)}）`;
}

const CODEX_UNKNOWN_LOCATIONS: readonly ResidueView[] = [
  { category: "codex.state_db", location: "~/.codex/state_5.sqlite" },
  { category: "codex.session_files", location: "~/.codex/sessions or archived_sessions（按 UUID 文件名）" },
];

async function inspectCodexThread(
  threadIdInput: unknown,
  root: string,
  knownRolloutPaths: Map<string, string>,
): Promise<NativeInspection> {
  if (!isValidUuid(threadIdInput)) {
    return invalidIdInspection("Codex", "codex.invalid_id", "threads.id");
  }
  const threadId = threadIdInput;
  const stateDbPath = path.join(root, "state_5.sqlite");
  const locations = [...CODEX_UNKNOWN_LOCATIONS];
  let db: DatabaseSync | null = null;
  try {
    // r3-3: a newer Codex state schema (state_<n>.sqlite, n > 5) means the
    // state_5 probe would read the wrong/old database and report a false clean.
    let rootInfo;
    try {
      rootInfo = await lstat(root);
    } catch (error) {
      if (isAbsentError(error)) {
        return cleanUnknown("Codex 状态目录不存在（目录缺失或路径不对），无法核实清净", locations);
      }
      return unknownFromError("Codex 状态目录不可读", error, locations);
    }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return cleanUnknown("Codex 状态目录不是常规目录（符号链接/非目录），无法核实清净", locations);
    }
    let rootEntries;
    try {
      rootEntries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (isAbsentError(error)) {
        return cleanUnknown(
          "Codex 状态目录不存在（目录缺失或路径不对），无法核实清净",
          locations,
        );
      }
      return unknownFromError("Codex 状态目录不可读", error, locations);
    }
    const newerState = rootEntries
      .map((entry) => /^state_(\d+)\.sqlite$/i.exec(entry.name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .filter((version) => version > 5);
    if (newerState.length > 0) {
      return cleanUnknown(
        `Codex 状态库已升级为 state_${Math.max(...newerState)}.sqlite，当前探针只认识 state_5，无法核实清净`,
        [{ category: "codex.unknown_state_version", location: "~/.codex/state_<n>.sqlite" }],
      );
    }
    if (!(await exists(stateDbPath))) {
      return cleanUnknown("Codex 状态库不可读（state_5.sqlite 不存在），无法核实清净", locations);
    }
    db = await openReadOnlySqlite(stateDbPath);
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
      .get();
    if (!table) {
      return cleanUnknown("Codex 状态库结构不认识：缺少 threads 表", locations);
    }
    const columns = db.prepare('PRAGMA table_info("threads")').all();
    const names = new Set(columns.map((column) => String((column as { name?: unknown }).name)));
    if (!names.has("id") || !names.has("rollout_path")) {
      return cleanUnknown("Codex 状态库结构不认识：threads 表缺少 id 或 rollout_path 列", locations);
    }
    // Identifier/path columns only — never title, preview, first_user_message, etc.
    const row = db
      .prepare("SELECT id, rollout_path FROM threads WHERE id = ?")
      .get(threadId) as { id?: unknown; rollout_path?: unknown } | undefined;
    if (row) {
      const rolloutPath = typeof row.rollout_path === "string" ? row.rollout_path : "";
      if (rolloutPath) knownRolloutPaths.set(threadId, rolloutPath);
      const residues: ResidueView[] = [
        { category: "codex.thread_row", location: "state_5.sqlite:threads(id)" },
      ];
      if (rolloutPath) {
        const candidate = path.isAbsolute(rolloutPath) ? rolloutPath : path.resolve(root, rolloutPath);
        try {
          if (await exists(candidate)) {
            residues.push({ category: "codex.session_file", location: fileLocation(candidate) });
          }
        } catch {
          // The surviving row already blocks clean; a stat failure cannot hide it.
        }
      }
      return { verdict: "present", residues };
    }

    // No row: also verify the session file path(s). Use the path observed from
    // the row before purge (if any) plus filename-UUID lookup under the roots.
    const residues: ResidueView[] = [];
    const checked = new Set<string>();
    const cached = knownRolloutPaths.get(threadId);
    if (cached) {
      const candidate = path.isAbsolute(cached) ? cached : path.resolve(root, cached);
      checked.add(candidate);
      if (await exists(candidate)) {
        residues.push({ category: "codex.session_file", location: fileLocation(candidate) });
      }
    }
    const fileMatches = await findSessionFilesByName(root, threadId);
    for (const match of fileMatches) {
      const normalized = path.isAbsolute(match) ? match : path.resolve(root, match);
      if (checked.has(match) || checked.has(normalized)) continue;
      checked.add(match);
      checked.add(normalized);
      if (await exists(match)) {
        residues.push({ category: "codex.session_file", location: fileLocation(match) });
      }
    }
    if (residues.length > 0) return { verdict: "present", residues };
    knownRolloutPaths.delete(threadId);
    return { verdict: "clean" };
  } catch (error) {
    if (isBusySqliteError(error)) {
      return retryableUnknown(`Codex 状态库暂被占用（可重试）: ${errorText(error)}`, locations);
    }
    return cleanUnknown(`Codex 状态库无法只读核实: ${errorText(error)}`, locations);
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
    }
  }
}

async function purgeCodexThread(
  threadIdInput: unknown,
  runner: ((threadId: string) => Promise<void>) | undefined,
): Promise<PurgeReport> {
  if (!isValidUuid(threadIdInput)) return invalidIdRefusal("Codex");
  if (!runner) return { refused: { reason: "未配置官方 codex delete 执行器" } };
  await runner(threadIdInput);
  return {};
}

/**
 * Deletion preflight: only refuse to start the official CLI when the Codex
 * state root/database it addresses is provably not there. Schema/content
 * correctness is never judged here (that is `inspect`'s read-only job).
 */
async function preflightCodexPurge(root: string): Promise<PurgeReport> {
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    return {
      refused: {
        reason: isAbsentError(error)
          ? "Codex 状态目录不存在，拒绝执行官方清理"
          : `Codex 状态目录不可读（${errorText(error)}），拒绝执行官方清理`,
      },
    };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { refused: { reason: "Codex 状态目录不是常规目录，拒绝执行官方清理" } };
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    return {
      refused: { reason: `Codex 状态目录不可读（${errorText(error)}），拒绝执行官方清理` },
    };
  }
  const newerState = entries
    .map((entry) => /^state_(\d+)\.sqlite$/i.exec(entry.name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]))
    .filter((version) => version > 5);
  if (newerState.length > 0) {
    return {
      refused: {
        reason: `Codex 状态库已升级为 state_${Math.max(...newerState)}.sqlite，当前探针只认识 state_5，拒绝执行官方清理`,
      },
    };
  }
  try {
    await lstat(path.join(root, "state_5.sqlite"));
  } catch (error) {
    return {
      refused: {
        reason: isAbsentError(error)
          ? "Codex 状态库 state_5.sqlite 不存在，拒绝执行官方清理"
          : "Codex 状态库状态不可读，拒绝执行官方清理",
      },
    };
  }
  return {};
}

/**
 * Formal Codex adapter implementing the frozen 229-5 lifecycle contract
 * (`inspect` read-only verdict, `purge` official CLI + disk verification).
 */
export const codexAdapter: LifecycleAdapter = {
  id: "codex",
  matches: (provider) => provider === "codex",
  capabilities: { hardDelete: true, detectEphemeral: false },
  hardDelete: true,
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return (
      unwrapNativeSessionId(record.persistence?.nativeHandle) ??
      unwrapNativeSessionId(record.persistence?.sessionId)
    );
  },
  async inspect(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<NativeInspection> {
    const root = resolveCodexRoot({ home: dependencies.home, env: dependencies.env });
    return inspectCodexThread(target.nativeSessionId, root, defaultKnownRolloutPaths);
  },
  async purge(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<PurgeReport> {
    if (!isValidUuid(target.nativeSessionId)) return invalidIdRefusal("Codex");
    const root = resolveCodexRoot({ home: dependencies.home, env: dependencies.env });
    const preflight = await preflightCodexPurge(root);
    if (preflight.refused) return preflight;
    return purgeCodexThread(target.nativeSessionId, async (threadId) => {
      // Official CLI deletion only. Exit code/stdout/stderr/not-found text is
      // never a cleanliness verdict; the engine always re-runs `inspect`.
      await runProviderCommand(
        dependencies,
        ["codex"],
        "codex",
        ["delete", threadId, "--force"],
        target.cwd,
      );
    });
  },
};

const defaultKnownRolloutPaths = new Map<string, string>();

export type CodexLifecycleAdapter = Pick<
  LifecycleAdapter,
  "id" | "matches" | "hardDelete" | "inspect" | "purge"
>;

export interface CodexAdapterOptions {
  /** Fixed Codex home containing state_5.sqlite. When omitted resolve per call. */
  root?: string;
  /** Injected official `codex delete <id> --force` execution. */
  runOfficialDelete?: (threadId: string) => Promise<void>;
}

/**
 * Factory used by the core tests and composition roots that need a fixed root
 * or an injected official delete runner. Shares the same inspect/purge code as
 * the singleton `codexAdapter`.
 */
export function createCodexAdapter(options: CodexAdapterOptions = {}): CodexLifecycleAdapter {
  const fixedRoot = options.root;
  const injected = options.runOfficialDelete;
  const knownRolloutPaths = new Map<string, string>();
  return {
    id: "codex",
    matches: (provider) => provider === "codex",
    hardDelete: true,
    async inspect(
      target: LifecycleNativeTarget,
      dependencies: AdapterDependencies = {},
    ): Promise<NativeInspection> {
      const root = fixedRoot ?? resolveCodexRoot({ home: dependencies.home, env: dependencies.env });
      return inspectCodexThread(target.nativeSessionId, root, knownRolloutPaths);
    },
    async purge(
      target: LifecycleNativeTarget,
      dependencies: AdapterDependencies = {},
    ): Promise<PurgeReport> {
      if (!isValidUuid(target.nativeSessionId)) return invalidIdRefusal("Codex");
      const root = fixedRoot ?? resolveCodexRoot({ home: dependencies.home, env: dependencies.env });
      const preflight = await preflightCodexPurge(root);
      if (preflight.refused) return preflight;
      const runner = injected
        ? (threadId: string) => injected(threadId)
        : fixedRoot === undefined
          ? async (threadId: string) => {
              await runProviderCommand(
                dependencies,
                ["codex"],
                "codex",
                ["delete", threadId, "--force"],
                target.cwd,
              );
            }
          : undefined;
      return purgeCodexThread(target.nativeSessionId, runner);
    },
  };
}
