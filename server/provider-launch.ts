/**
 * Provider executable resolution — single authority: the Paseo daemon config
 * (task K module A).
 *
 * v0.3.0 resolved provider CLIs by bare name against the plugin process PATH
 * plus %APPDATA%\npm (`command-resolution.ts`). Paseo itself launches providers
 * from `config.json` `agents.providers.<id>.command` / `.env` (server source
 * `@getpaseo/server/dist/server/server/agent/provider-launch-config.js`:
 * `resolveProviderLaunch` / `checkProviderLaunchAvailable` / `createProviderEnv`).
 * When the binary directory is not in the daemon-inherited PATH the two views
 * diverge and cleanup fails with `spawn <name> ENOENT` (REPORT-I section 7).
 *
 * This module closes that gap for every adapter:
 *  - the daemon config is read through the PUBLIC `paseo.config.get()` RPC.
 *    Verified on daemon 0.20.2 (evidence-K/probe-providers.json): the RPC
 *    surface exposes the config-file `agents.providers` overrides under the
 *    TOP-LEVEL `providers` record (the `agents` key itself is not returned).
 *    `agents.providers` is accepted as a fallback should a future surface
 *    expose it directly.
 *  - `command` appears either as a raw argv array (config-file shape, implicit
 *    replace) or as the runtime `{mode:"replace",argv}` / `{mode:"append",args}`
 *    / `{mode:"default"}` object (protocol ProviderCommandSchema). Both are
 *    normalized here.
 *  - replace: argv[0] IS the target program (basename match incl. .exe/.cmd/
 *    .bat) -> use that executable. The remaining argv elements are provider
 *    session launch args ("acp" etc.), never CLI cleanup args, and are dropped.
 *    Otherwise the argv is a wrapper launch: the real program
 *    element is extracted and resolved with the provider env.
 *
 *    Wrapper verdict (read-only verification, evidence-K/bridge-verification):
 *    `agy-bridge.mjs` (antigravity-accounts v0.1.8, repo source byte-identical
 *    to the installed runtime copy) is NOT a transparent forwarder: with `acp`
 *    in args it runs an ACP-only proxy (account gating, quota watch, log-file
 *    injection); without `acp` it only allows a fixed helper whitelist
 *    (--version/--help/version/models and the /usage query) and throws
 *    "Unsupported agy helper command" for anything else. Cleanup subcommands
 *    (`agy conversations clean ...`) are outside that whitelist, so the bridge
 *    prefix cannot carry them. The bridge also never changes the child's env,
 *    cwd or data directory (spawn without env/cwd options), so executing the
 *    extracted real program with the provider env overlay addresses the same
 *    data the provider uses.
 *  - append / default / no config: the existing `resolveCommand` PATH search is
 *    kept, but searches the provider env (base env + config env overlay), the
 *    same PATH Paseo's `findExecutable` would use. Append launch args belong to
 *    the provider ACP session, not to CLI cleanup subcommands, and are not
 *    prepended.
 *  - FAIL-CLOSED: a config read failure, a malformed command config, a replace
 *    argv that never mentions the target program, or a configured absolute
 *    program path that does not exist all throw `ProviderLaunchResolutionError`
 *    with a clear reason. Nothing ever falls back to a guessed path.
 *  - SECRECY: env VALUES are never logged, never placed in `detail`, never
 *    included in error messages. Only paths, provider ids and key names may
 *    appear in diagnostics.
 */

import { existsSync } from "node:fs";
import path from "node:path";

import type { PaseoApi } from "@getpaseo/client";

import { isExecutableFile, resolveCommand } from "./command-resolution";

/** Fail-closed resolution failure; the caller must mark the deletion failed. */
export class ProviderLaunchResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderLaunchResolutionError";
  }
}

export interface ProviderLaunch {
  /**
   * argv prefix to execute: the resolved executable plus any fixed wrapper
   * args that belong to the program itself. CLI subcommands are appended by
   * the adapter, never part of this prefix.
   */
  argv: string[];
  /** Execution env: base env + provider config overlay. Values are secret. */
  env: NodeJS.ProcessEnv;
  /** Which config shape produced this launch. */
  source: "replace" | "append" | "default";
  /** Human-readable provenance. Paths/ids only — never env values. */
  detail: string;
}

export interface ProviderLaunchResolver {
  /**
   * Resolve the executable for `program` (bare name, e.g. "agy") using the
   * config of the first listed provider id that carries a command override.
   * Env overlays of ALL listed ids merge in list order (later wins).
   */
  resolve(providerIds: readonly string[], program: string): Promise<ProviderLaunch>;
}

export interface ProviderLaunchResolverDependencies {
  /** Only the public config surface is needed; injectable for tests. */
  paseo: Pick<PaseoApi, "config">;
  /** Base env (the daemon/plugin process env). Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
  /**
   * CL-F13: regular-file probe for executable candidates. Defaults to
   * `isExecutableFile` (stat().isFile()); a same-named directory never
   * qualifies. Injectable for tests.
   */
  isFile?: (candidate: string) => boolean;
}

type NormalizedCommand =
  | { mode: "replace"; argv: string[] }
  | { mode: "append"; args: string[] }
  | { mode: "default" };

interface ProviderConfigEntry {
  command?: unknown;
  env?: unknown;
}

/**
 * Env vars that indicate a running Claude Code session; Paseo strips them from
 * provider children (provider-launch-config.js PARENT_SESSION_ENV_VARS) so a
 * CLI spawned from inside another session does not refuse to start.
 */
const PARENT_SESSION_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_AGENT_SDK_VERSION",
];

const EXECUTABLE_EXTENSIONS = [".exe", ".cmd", ".bat"];

/**
 * CL-F13: executable shape of a wrapper argv token — a Windows executable
 * extension is the strongest signal, an explicit path separator is weaker,
 * and a bare token is weakest. A bare account-directory token that happens
 * to share the program's basename must lose to a real executable element
 * later in the argv; a full-path DIRECTORY still loses to a full-path .exe.
 */
function executableShapeRank(token: string): number {
  const lower = token.toLowerCase();
  if (EXECUTABLE_EXTENSIONS.some((extension) => lower.endsWith(extension))) return 0;
  if (token.includes("/") || token.includes("\\")) return 1;
  return 2;
}

/** Basename of a path token, lowercased, without a Windows executable ext. */
export function programBasename(token: string): string {
  const base = token.split(/[\\/]/).pop() ?? token;
  const lower = base.toLowerCase();
  for (const extension of EXECUTABLE_EXTENSIONS) {
    if (lower.endsWith(extension)) return lower.slice(0, -extension.length);
  }
  return lower;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Normalize both the config-file argv array and the runtime mode object. */
function normalizeCommand(raw: unknown, providerId: string): NormalizedCommand {
  if (isStringArray(raw)) {
    if (raw.length === 0) {
      throw new ProviderLaunchResolutionError(
        `Provider "${providerId}" command override is an empty argv; refusing to guess (fail-closed)`,
      );
    }
    return { mode: "replace", argv: raw };
  }
  if (raw !== null && typeof raw === "object") {
    const record = raw as { mode?: unknown; argv?: unknown; args?: unknown };
    if (record.mode === "replace" && isStringArray(record.argv) && record.argv.length > 0) {
      return { mode: "replace", argv: record.argv };
    }
    if (record.mode === "append") {
      if (record.args === undefined) return { mode: "append", args: [] };
      if (isStringArray(record.args)) return { mode: "append", args: record.args };
    }
    if (record.mode === "default") return { mode: "default" };
  }
  throw new ProviderLaunchResolutionError(
    `Provider "${providerId}" has a malformed command override; refusing to guess (fail-closed)`,
  );
}

function readProviderEntries(config: unknown): Record<string, ProviderConfigEntry> {
  if (config === null || typeof config !== "object") return {};
  const record = config as {
    providers?: Record<string, ProviderConfigEntry>;
    agents?: { providers?: Record<string, ProviderConfigEntry> };
  };
  // Verified RPC surface: top-level `providers`. `agents.providers` is the
  // config-file location, accepted only if a future surface exposes it.
  if (record.providers && typeof record.providers === "object") return record.providers;
  if (record.agents?.providers && typeof record.agents.providers === "object") {
    return record.agents.providers;
  }
  return {};
}

function mergeEnvOverlay(
  overlay: Record<string, string>,
  entry: ProviderConfigEntry,
  providerId: string,
): void {
  if (entry.env === undefined) return;
  if (entry.env === null || typeof entry.env !== "object" || Array.isArray(entry.env)) {
    throw new ProviderLaunchResolutionError(
      `Provider "${providerId}" has a malformed env override; refusing to guess (fail-closed)`,
    );
  }
  for (const [key, value] of Object.entries(entry.env as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new ProviderLaunchResolutionError(
        `Provider "${providerId}" env override key "${key}" is not a string; refusing to guess (fail-closed)`,
      );
    }
    overlay[key] = value;
  }
}

/**
 * Mirrors the essential parts of Paseo's createProviderEnv /
 * createExternalProcessEnv: base env + overlay, parent-session vars removed,
 * undefined values dropped. (The loopback NO_PROXY merge is network-only and
 * irrelevant to local CLI cleanup; it is intentionally not replicated.)
 */
function buildExecutionEnv(
  baseEnv: NodeJS.ProcessEnv,
  overlay: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv, ...overlay };
  for (const key of PARENT_SESSION_ENV_VARS) delete merged[key];
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[key];
  }
  return merged;
}

function argvMentionsProgram(argv: readonly string[], program: string): boolean {
  const target = program.toLowerCase();
  return argv.some((token) => programBasename(token) === target);
}

export function createProviderLaunchResolver(
  dependencies: ProviderLaunchResolverDependencies,
): ProviderLaunchResolver {
  const baseEnv = dependencies.env ?? process.env;
  const platform = dependencies.platform ?? process.platform;
  const exists = dependencies.exists ?? existsSync;
  const isFile = dependencies.isFile ?? isExecutableFile;
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  // One config read per resolver instance (one RPC per cleanup/repair call).
  let configPromise: Promise<Record<string, ProviderConfigEntry>> | null = null;

  function loadEntries(): Promise<Record<string, ProviderConfigEntry>> {
    if (!configPromise) {
      configPromise = dependencies.paseo.config
        .get()
        .then(({ config }) => readProviderEntries(config))
        .catch((error) => {
          // Reset so a later call can retry after a transient RPC failure.
          configPromise = null;
          const message = error instanceof Error && error.message.trim() ? error.message : String(error);
          throw new ProviderLaunchResolutionError(
            `Paseo config unavailable; refusing to guess the provider executable (fail-closed): ${message}`,
          );
        });
    }
    return configPromise;
  }

  function resolveAbsoluteProgram(candidate: string, providerId: string): string {
    if (!exists(candidate)) {
      throw new ProviderLaunchResolutionError(
        `Provider "${providerId}" configured program path does not exist: ${candidate} (fail-closed)`,
      );
    }
    // CL-F13: existence alone is not enough — a same-named directory must
    // never be returned as the executable.
    if (!isFile(candidate)) {
      throw new ProviderLaunchResolutionError(
        `Provider "${providerId}" configured program path is not a regular file: ${candidate} (fail-closed)`,
      );
    }
    return candidate;
  }

  async function resolve(
    providerIds: readonly string[],
    program: string,
  ): Promise<ProviderLaunch> {
    const entries = await loadEntries();
    const target = program.toLowerCase();

    const overlay: Record<string, string> = {};
    const commands: { providerId: string; command: NormalizedCommand }[] = [];
    for (const providerId of providerIds) {
      const entry = entries[providerId];
      if (!entry || typeof entry !== "object") continue;
      mergeEnvOverlay(overlay, entry, providerId);
      if (entry.command !== undefined) {
        commands.push({ providerId, command: normalizeCommand(entry.command, providerId) });
      }
    }
    const env = buildExecutionEnv(baseEnv, overlay);

    const replaces = commands.filter(
      (candidate): candidate is { providerId: string; command: { mode: "replace"; argv: string[] } } =>
        candidate.command.mode === "replace",
    );
    if (replaces.length > 0) {
      // Prefer the first override whose argv actually mentions the target
      // program; a replace argv without it cannot be used for this program.
      const chosen = replaces.find((candidate) => argvMentionsProgram(candidate.command.argv, target));
      if (!chosen) {
        throw new ProviderLaunchResolutionError(
          `Provider command override (${replaces.map((candidate) => candidate.providerId).join(", ")}) does not contain program "${program}"; refusing to guess (fail-closed)`,
        );
      }
      const argv = chosen.command.argv;
      if (programBasename(argv[0]!) === target) {
        // argv[0] is the program itself: absolute paths are used directly
        // (existence-verified); bare names go through the provider-env PATH.
        // The remaining argv elements are provider SESSION launch args
        // (verified configs: "acp", "--disable-telemetry", "--profile acp")
        // and must never be prepended to CLI cleanup subcommands.
        const head = argv[0]!;
        const executable =
          platformPath.isAbsolute(head) || head.includes("/") || head.includes("\\")
            ? resolveAbsoluteProgram(head, chosen.providerId)
            : resolveCommand(head, env, platform, isFile);
        return {
          argv: [executable],
          env,
          source: "replace",
          detail: `config replace (${chosen.providerId}): program is argv[0] ${head}; session launch args dropped`,
        };
      }
      // Wrapper launch (e.g. node + agy-bridge.mjs + account dir + agy + acp).
      // Verified: the bridge is ACP-only with a fixed helper whitelist, so the
      // real program element is extracted and executed with the provider env.
      // CL-F13: among the basename-matching elements, prefer one with an
      // executable shape (.exe/.cmd/.bat or an explicit path) so an account
      // directory named like the program can never shadow the real binary.
      const matching = argv
        .map((token, i) => ({ token, i }))
        .filter(({ token, i }) => i > 0 && programBasename(token) === target);
      const chosenElement = [...matching].sort(
        (left, right) => executableShapeRank(left.token) - executableShapeRank(right.token),
      )[0]!;
      const index = chosenElement.i;
      const element = chosenElement.token;
      const executable =
        platformPath.isAbsolute(element) || element.includes("/") || element.includes("\\")
          ? resolveAbsoluteProgram(element, chosen.providerId)
          : resolveCommand(element, env, platform, isFile);
      return {
        argv: [executable],
        env,
        source: "replace",
        detail: `config replace (${chosen.providerId}): wrapper ${argv[0]}; extracted program element argv[${index}] ${element}`,
      };
    }

    const append = commands.find((candidate) => candidate.command.mode === "append");
    if (append) {
      // Append mode keeps the default program; the appended args configure the
      // provider ACP session and are not CLI cleanup args.
      return {
        argv: [resolveCommand(program, env, platform, isFile)],
        env,
        source: "append",
        detail: `config append (${append.providerId}): default program resolved with provider env`,
      };
    }

    // No command override (or explicit default): legacy PATH search, but with
    // the provider env overlay applied — the same PATH Paseo would search.
    return {
      argv: [resolveCommand(program, env, platform, isFile)],
      env,
      source: "default",
      detail: "no command override: program resolved with provider env PATH",
    };
  }

  return { resolve };
}
