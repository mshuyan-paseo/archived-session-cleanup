import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ArchivedAgentRecord } from "../cleanup";
import { readEnvValue } from "../env";
import { unwrapNativeSessionId } from "./extract";
import {
  cleanUnknown,
  invalidIdInspection,
  invalidIdRefusal,
  isAbsentError,
  isPlainSessionId,
  unknownFromError,
} from "./lifecycle";
import type {
  AdapterDependencies,
  LifecycleAdapter,
  LifecycleNativeTarget,
  NativeInspection,
  PurgeReport,
  ResidueView,
} from "./types";

/** Two copies already prove ambiguity; a third adds nothing to the decision. */
const MATCHES_NEEDED_TO_DECIDE = 2;
const TRANSCRIPT_SUFFIX = ".jsonl";

/**
 * Claude transcripts live under `<configDir>/projects/<encoded-cwd>/<sessionId>.jsonl`
 * with a sibling `<sessionId>/` directory holding sidechain/subagent data.
 *
 * P1-B root fix: the `<encoded-cwd>` directory name is produced by Claude Code's
 * own algorithm (non-alphanumeric replacement plus a >200-char truncation and
 * hash suffix this plugin cannot reproduce reliably). Computing it risked
 * deleting the wrong path and silently reporting "deleted". Session ids are
 * globally unique UUIDs, so the adapter now ENUMERATES the project directories
 * and matches by session id — exactly like the DSH adapter enumerates opaque
 * project slugs — and verifies the deletion really took effect on disk.
 *
 * CL-F2 (Claude Code 2.1.348): the session-UUID-keyed byproducts
 * `<configDir>/file-history/<sid>/` and `<configDir>/tasks/<sid>/` are cleaned
 * after the transcript + sibling deletion is disk-verified. Global/shared
 * directories (shell-snapshots, paste-cache, statsig, image-cache, daemon,
 * backups, projects/<cwd>/memory/) are never touched.
 *
 * CL-F10: symlinked project directories are followed only after realpath
 * proves the target is a directory inside the real projects root; an
 * unresolvable or outside-root link makes a zero-match lookup fail closed
 * (throw) instead of silently reporting "missing".
 */
export const claudeAdapter: LifecycleAdapter = {
  id: "claude",
  matches: (provider) => provider === "claude",
  capabilities: { hardDelete: true, detectEphemeral: false },
  hardDelete: true,
  extractNativeSessionId(record: ArchivedAgentRecord): string | null {
    return unwrapNativeSessionId(record.persistence?.sessionId);
  },
  async inspect(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<NativeInspection> {
    try {
      const probe = await probeClaude(target.nativeSessionId, dependencies);
      if (!probe.ok) return probe.inspection;
      return probe.findings.blockers.length > 0
        ? { verdict: "present", residues: probe.findings.blockers }
        : { verdict: "clean" };
    } catch (error) {
      return unknownFromError("Claude 只读核实异常", error, [
        { category: "claude.inspect_error", location: "claude config" },
      ]);
    }
  },
  async purge(
    target: LifecycleNativeTarget,
    dependencies: AdapterDependencies = {},
  ): Promise<PurgeReport> {
    const sessionId = target.nativeSessionId;
    if (!isPlainSessionId(sessionId)) return invalidIdRefusal("Claude");
    const probe = await probeClaude(sessionId, dependencies);
    if (!probe.ok) {
      if (probe.inspection.verdict === "unknown" && !probe.inspection.terminal) {
        throw new Error(probe.inspection.reason);
      }
      return { refused: { reason: probe.inspection.reason } };
    }
    const findings = probe.findings;
    if (findings.blockers.length === 0) return {};
    if (findings.transcript === null) {
      return {
        refused: {
          reason: `Claude 会话 ${sessionId} 没有唯一 transcript 锚点，拒绝删除孤立残留（需人工核实处理）`,
        },
      };
    }
    for (const sibling of findings.siblings) {
      if (sibling.kind !== "dir") {
        return {
          refused: {
            reason: `Claude sibling ${sibling.location} 不是常规目录（符号链接/非常规条目），拒绝删除`,
          },
        };
      }
    }
    for (const byproduct of findings.byproducts) {
      if (byproduct.kind !== "dir") {
        return {
          refused: {
            reason: `Claude ${byproduct.location} 不是常规目录（符号链接/非常规条目），拒绝删除`,
          },
        };
      }
    }
    const rmOptions = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 } as const;
    for (const sibling of findings.siblings) {
      await rm(sibling.path, rmOptions);
      if (await pathExists(sibling.path)) {
        throw new Error(`Claude session ${sessionId} sibling deletion did not take effect on disk`);
      }
    }
    for (const byproduct of findings.byproducts) {
      await rm(byproduct.path, rmOptions);
      if (await pathExists(byproduct.path)) {
        throw new Error(`Claude ${byproduct.location} deletion did not take effect on disk`);
      }
    }
    // The unique transcript is the anchor: always removed LAST.
    await rm(findings.transcript, { force: true, maxRetries: 3, retryDelay: 50 });
    if (await pathExists(findings.transcript)) {
      throw new Error(`Claude session ${sessionId} deletion did not take effect on disk`);
    }
    return {};
  },
};

function isFileMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** True when the path exists; ENOENT/ENOTDIR is false, any other error throws. */
async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
}

/**
 * The project directories under projectsRoot (opaque on-disk names, never
 * derived from cwd). CL-F10: symlinked entries are followed ONLY after
 * realpath proves the target is a directory inside the REAL projects root;
 * anything unresolvable or outside the root is reported as `unverified` so a
 * zero-match lookup fails closed instead of silently reporting "missing".
 * Resolves to null when the root itself is missing.
 */
async function listProjectDirectories(projectsRoot: string): Promise<{
  resolvedRoot: string;
  dirs: string[];
  unverified: string[];
} | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if (isFileMissing(error)) return null;
    throw error;
  }
  const resolvedRoot = path.resolve(projectsRoot);
  const dirs: string[] = [];
  const unverified: string[] = [];
  let realRoot: string | null = null;
  for (const entry of entries) {
    const candidate = path.join(projectsRoot, entry.name);
    if (entry.isDirectory()) {
      dirs.push(candidate);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    try {
      realRoot ??= await realpath(projectsRoot);
      const real = await realpath(candidate);
      if ((await stat(real)).isDirectory() && real.startsWith(realRoot + path.sep)) {
        // Enumerate through the link: the target is verified inside the real
        // root, and every candidate keeps its lexical inside-root path.
        dirs.push(candidate);
      } else {
        unverified.push(candidate);
      }
    } catch {
      // Dangling link, permission error, symlink loop: cannot verify.
      unverified.push(candidate);
    }
  }
  return { resolvedRoot, dirs, unverified };
}

/**
 * A candidate counts only when it is a regular file located INSIDE the
 * projects root. ENOENT/ENOTDIR (including a stale index entry) means "not
 * here"; any other error throws (fail closed).
 */
async function isTranscriptFile(candidate: string, resolvedRoot: string): Promise<boolean> {
  // Defense in depth: refuse anything that resolved outside the projects root.
  if (!path.resolve(candidate).startsWith(resolvedRoot + path.sep)) return false;
  try {
    return (await stat(candidate)).isFile();
  } catch (error) {
    if (isFileMissing(error)) return false;
    throw error;
  }
}

/**
 * Single lookup: one stat per project directory, stopping as soon as the
 * outcome is decided (the second copy proves ambiguity, so the remaining
 * directories are never touched).
 */
async function findTranscripts(
  projectsRoot: string,
  sessionId: string,
): Promise<{ matches: string[]; unverified: string[] }> {
  const root = await listProjectDirectories(projectsRoot);
  if (!root) return { matches: [], unverified: [] };
  const fileName = `${sessionId}${TRANSCRIPT_SUFFIX}`;
  const matches: string[] = [];
  for (const dir of root.dirs) {
    const candidate = path.join(dir, fileName);
    if (await isTranscriptFile(candidate, root.resolvedRoot)) matches.push(candidate);
    if (matches.length >= MATCHES_NEEDED_TO_DECIDE) break;
  }
  return { matches, unverified: root.unverified };
}


// ── 229-5 lifecycle probe (dispatch 232-A) ────────────────────────────────

type ClaudeEntryKind = "dir" | "symlink" | "other";

interface ClaudeSiblingFinding {
  path: string;
  location: string;
  kind: ClaudeEntryKind;
}

interface ClaudeByproductFinding {
  path: string;
  location: string;
  kind: ClaudeEntryKind;
}

interface ClaudeFindings {
  transcript: string | null;
  blockers: ResidueView[];
  siblings: ClaudeSiblingFinding[];
  byproducts: ClaudeByproductFinding[];
}

type ClaudeProbeResult =
  | { ok: true; findings: ClaudeFindings }
  | { ok: false; inspection: Extract<NativeInspection, { verdict: "unknown" }> };

function claudeLocation(fromDir: string, targetPath: string, directory = false): string {
  const relative = path.relative(fromDir, targetPath).split(path.sep).join("/");
  return directory ? `${relative}/` : relative;
}

/**
 * Read-only enumeration of ALL Claude residue classes for one session:
 *   ① unique transcript `projects/<project>/<sid>.jsonl` (≥2 = ambiguous);
 *   ② sibling `projects/<project>/<sid>/` under every project directory;
 *   ③ `file-history/<sid>/`; ④ `tasks/<sid>/`.
 * Never derives a project directory from cwd and never writes to disk.
 */
async function probeClaude(
  sessionIdInput: unknown,
  dependencies: AdapterDependencies,
): Promise<ClaudeProbeResult> {
  if (!isPlainSessionId(sessionIdInput)) {
    return {
      ok: false,
      inspection: invalidIdInspection("Claude", "claude.invalid_id", "sessionId"),
    };
  }
  const sessionId = sessionIdInput;
  const env = dependencies.env ?? process.env;
  const configDir =
    readEnvValue(env, "CLAUDE_CONFIG_DIR") ?? path.join(dependencies.home ?? homedir(), ".claude");
  const configLoc: ResidueView = { category: "claude.config_dir", location: "Claude config dir" };

  let configInfo;
  try {
    configInfo = await stat(configDir);
  } catch (error) {
    if (isAbsentError(error)) {
      return {
        ok: false,
        inspection: cleanUnknown("Claude 配置目录不存在（找不到 Claude 数据目录，无法核实清净）", [
          configLoc,
        ]),
      };
    }
    return { ok: false, inspection: unknownFromError("Claude 配置目录不可读", error, [configLoc]) };
  }
  if (!configInfo.isDirectory()) {
    return { ok: false, inspection: cleanUnknown("Claude 配置路径不是目录，无法核实清净", [configLoc]) };
  }
  let realConfigDir: string;
  try {
    realConfigDir = await realpath(configDir);
  } catch (error) {
    return { ok: false, inspection: unknownFromError("Claude 配置目录无法解析", error, [configLoc]) };
  }

  const projectsRoot = path.join(configDir, "projects");
  const projectsLoc: ResidueView = { category: "claude.projects_root", location: "projects/" };
  let projectsInfo;
  try {
    projectsInfo = await stat(projectsRoot);
  } catch (error) {
    if (isAbsentError(error)) {
      return {
        ok: false,
        inspection: cleanUnknown("Claude projects 目录不存在，无法核实 transcript 与项目残留", [
          projectsLoc,
        ]),
      };
    }
    return { ok: false, inspection: unknownFromError("Claude projects 目录不可读", error, [projectsLoc]) };
  }
  if (!projectsInfo.isDirectory()) {
    return { ok: false, inspection: cleanUnknown("Claude projects 路径不是目录，无法核实清净", [projectsLoc]) };
  }
  let realProjectsRoot: string;
  try {
    realProjectsRoot = await realpath(projectsRoot);
  } catch (error) {
    return { ok: false, inspection: unknownFromError("Claude projects 目录无法解析", error, [projectsLoc]) };
  }
  if (!realProjectsRoot.startsWith(realConfigDir + path.sep)) {
    return {
      ok: false,
      inspection: cleanUnknown("Claude projects 目录解析到配置目录之外，无法核实清净", [projectsLoc]),
    };
  }

  let root: Awaited<ReturnType<typeof listProjectDirectories>>;
  try {
    root = await listProjectDirectories(projectsRoot);
  } catch (error) {
    return { ok: false, inspection: unknownFromError("Claude projects 目录读取失败", error, [projectsLoc]) };
  }
  if (!root) {
    return { ok: false, inspection: cleanUnknown("Claude projects 目录不存在，无法核实清净", [projectsLoc]) };
  }
  if (root.unverified.length > 0) {
    return {
      ok: false,
      inspection: cleanUnknown(
        `Claude projects 目录下存在 ${root.unverified.length} 个无法验证的符号链接条目（解析失败或指向 projects 根之外），无法核实清净`,
        [{ category: "claude.unverified_project_entry", location: "projects/" }],
      ),
    };
  }

  const blockers: ResidueView[] = [];
  const siblings: ClaudeSiblingFinding[] = [];
  const byproducts: ClaudeByproductFinding[] = [];

  // ① transcript — enumerate opaque project directories, never derive from cwd.
  const transcriptName = `${sessionId}${TRANSCRIPT_SUFFIX}`;
  const matches: string[] = [];
  try {
    for (const dir of root.dirs) {
      const candidate = path.join(dir, transcriptName);
      if (await isTranscriptFile(candidate, root.resolvedRoot)) matches.push(candidate);
      if (matches.length >= MATCHES_NEEDED_TO_DECIDE) break;
    }
  } catch (error) {
    return {
      ok: false,
      inspection: unknownFromError("Claude transcript 只读扫描失败", error, [
        { category: "claude.transcript", location: "projects/" },
      ]),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      inspection: cleanUnknown(
        `Claude 会话 ${sessionId} 存在多份 transcript（至少 ${matches.length} 份），无法确定唯一目标`,
        [{ category: "claude.transcript_ambiguous", location: `projects/*/${transcriptName}` }],
      ),
    };
  }
  let transcript: string | null = null;
  if (matches.length === 1) {
    const candidate = matches[0]!;
    const location = claudeLocation(configDir, candidate);
    let info;
    try {
      info = await lstat(candidate);
    } catch (error) {
      if (!isAbsentError(error)) {
        return {
          ok: false,
          inspection: unknownFromError("Claude transcript 状态读取失败", error, [
            { category: "claude.transcript", location },
          ]),
        };
      }
      info = null;
    }
    if (info) {
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          inspection: cleanUnknown("Claude transcript 是符号链接，无法确认/拒绝删除", [
            { category: "claude.transcript", location: `${location}（符号链接，拒绝删除）` },
          ]),
        };
      }
      if (!info.isFile()) {
        return {
          ok: false,
          inspection: cleanUnknown("Claude transcript 路径不是常规文件，无法确认", [
            { category: "claude.transcript", location: `${location}（非常规文件）` },
          ]),
        };
      }
      transcript = candidate;
      blockers.push({ category: "claude.transcript", location });
    }
  }

  // ② sibling directories under EVERY verified project directory (even with zero transcript).
  for (const dir of root.dirs) {
    const candidate = path.join(dir, sessionId);
    let info;
    try {
      info = await lstat(candidate);
    } catch (error) {
      if (isAbsentError(error)) continue;
      return {
        ok: false,
        inspection: unknownFromError("Claude sibling 目录检查失败", error, [
          { category: "claude.sibling", location: claudeLocation(configDir, candidate, true) },
        ]),
      };
    }
    let kind: ClaudeEntryKind;
    let location = claudeLocation(configDir, candidate, true);
    if (info.isSymbolicLink()) {
      kind = "symlink";
      location = `${location}（符号链接，拒绝删除）`;
    } else if (info.isDirectory()) {
      kind = "dir";
      try {
        const realVictim = await realpath(candidate);
        if (!realVictim.startsWith(realProjectsRoot + path.sep)) {
          return {
            ok: false,
            inspection: cleanUnknown("Claude sibling 目录解析到 projects 根之外，无法核实", [
              { category: "claude.sibling", location },
            ]),
          };
        }
      } catch (error) {
        return {
          ok: false,
          inspection: unknownFromError("Claude sibling 目录无法解析", error, [
            { category: "claude.sibling", location },
          ]),
        };
      }
    } else {
      kind = "other";
      location = `${location}（非目录条目，拒绝删除）`;
    }
    siblings.push({ path: candidate, location, kind });
    blockers.push({ category: "claude.sibling", location });
  }

  // ③ file-history/<sid>/ and ④ tasks/<sid>/ (UUID-keyed byproducts).
  const byproductRoots = [
    { root: "file-history", category: "claude.file_history" },
    { root: "tasks", category: "claude.tasks" },
  ] as const;
  for (const spec of byproductRoots) {
    const rootPath = path.join(configDir, spec.root);
    let rootInfo;
    try {
      rootInfo = await lstat(rootPath);
    } catch (error) {
      if (isAbsentError(error)) continue;
      return {
        ok: false,
        inspection: unknownFromError(`Claude ${spec.root} 目录检查失败`, error, [
          { category: spec.category, location: `${spec.root}/` },
        ]),
      };
    }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return {
        ok: false,
        inspection: cleanUnknown(`Claude ${spec.root} 根不是常规目录（符号链接/非目录），无法核实`, [
          { category: spec.category, location: `${spec.root}/` },
        ]),
      };
    }
    let realRoot: string;
    try {
      realRoot = await realpath(rootPath);
    } catch (error) {
      return {
        ok: false,
        inspection: unknownFromError(`Claude ${spec.root} 目录无法解析`, error, [
          { category: spec.category, location: `${spec.root}/` },
        ]),
      };
    }
    if (!realRoot.startsWith(realConfigDir + path.sep)) {
      return {
        ok: false,
        inspection: cleanUnknown(`Claude ${spec.root} 目录解析到配置目录之外，无法核实`, [
          { category: spec.category, location: `${spec.root}/` },
        ]),
      };
    }
    const victim = path.join(rootPath, sessionId);
    let info;
    try {
      info = await lstat(victim);
    } catch (error) {
      if (isAbsentError(error)) continue;
      return {
        ok: false,
        inspection: unknownFromError(`Claude ${spec.root}/${sessionId} 检查失败`, error, [
          { category: spec.category, location: `${spec.root}/${sessionId}/` },
        ]),
      };
    }
    let kind: ClaudeEntryKind;
    let location = `${spec.root}/${sessionId}/`;
    if (info.isSymbolicLink()) {
      kind = "symlink";
      location = `${location}（符号链接，拒绝删除）`;
    } else if (info.isDirectory()) {
      kind = "dir";
      try {
        const realVictim = await realpath(victim);
        if (!realVictim.startsWith(realRoot + path.sep)) {
          return {
            ok: false,
            inspection: cleanUnknown(`Claude ${spec.root}/${sessionId} 解析到所属根之外，无法核实`, [
              { category: spec.category, location: `${spec.root}/${sessionId}/` },
            ]),
          };
        }
      } catch (error) {
        return {
          ok: false,
          inspection: unknownFromError(`Claude ${spec.root}/${sessionId} 无法解析`, error, [
            { category: spec.category, location: `${spec.root}/${sessionId}/` },
          ]),
        };
      }
    } else {
      kind = "other";
      location = `${location}（非目录条目，拒绝删除）`;
    }
    byproducts.push({ path: victim, location, kind });
    blockers.push({ category: spec.category, location });
  }

  return { ok: true, findings: { transcript, blockers, siblings, byproducts } };
}
