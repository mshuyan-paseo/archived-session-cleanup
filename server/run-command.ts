import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";

import { readEnvValue } from "./env";

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface RunCommandOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /**
   * Per-call override of the default bounded timeout. A provider CLI that never
   * exits (database lock, interactive auth, zombie) must not wedge the cleanup
   * RPC forever; every invocation is bounded and its whole process tree killed.
   */
  timeoutMs?: number;
  /** Per-call override of the default combined stdout+stderr byte cap. */
  maxBuffer?: number;
}

export type RunCommand = (
  command: string,
  args: string[],
  options?: RunCommandOptions,
) => Promise<CommandResult>;

/** Default bound for one provider CLI invocation (adapters may override). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/** Generous but finite output cap; exceeding it fails the invocation. */
export const DEFAULT_COMMAND_MAX_BUFFER = 10 * 1024 * 1024;

export function runCommandWithDefault(
  runCommand: RunCommand | undefined,
  command: string,
  args: string[],
  options?: RunCommandOptions,
): Promise<CommandResult> {
  return (runCommand ?? defaultRunCommand)(command, args, options);
}

export interface Invocation {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

// Never hand an argument list to a shell for concatenation. Executables run
// directly. Windows batch shims (npm's codex.cmd, Paseo's paseo.cmd) can only
// run through cmd.exe, so the command line is built here with every token
// quoted, and tokens cmd.exe would still interpret inside quotes are rejected.
export function buildInvocation(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Invocation {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) {
    return { file: command, args, windowsVerbatimArguments: false };
  }
  const commandLine = [command, ...args].map(quoteForCmd).join(" ");
  const comspec = readEnvValue(env, "COMSPEC", platform);
  const systemRoot = readEnvValue(env, "SystemRoot", platform);
  return {
    file: comspec || path.win32.join(systemRoot || "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/s", "/v:off", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

function quoteForCmd(token: string): string {
  if (!token || /["%\r\n\0]/.test(token) || token.endsWith("\\")) {
    throw new Error(`Refusing to pass unsafe argument to cmd.exe: ${JSON.stringify(token)}`);
  }
  return `"${token}"`;
}

/**
 * Injectable process primitives. The real defaults run on the host platform;
 * unit tests inject a fake spawn/kill/platform so BOTH the Windows taskkill
 * tree-kill branch and the POSIX detached-process-group branch are covered
 * without needing two real operating systems. When `spawn` is injected, the
 * launcher and the Windows tree kill go through it (buildInvocation + raw
 * taskkill) so the fakes stay in control; the DEFAULT production path instead
 * reuses the SDK's public `spawnProcess` / `terminateProcess`.
 */
export interface RunCommandPrimitives {
  spawn?: typeof nodeSpawn;
  kill?: (pid: number, signal?: NodeJS.Signals | number) => void;
  platform?: NodeJS.Platform;
}

/** Error carrying a stable, classifiable `code` (TIMEOUT / maxBuffer / spawn). */
function codedError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

export function createRunCommand(primitives: RunCommandPrimitives = {}): RunCommand {
  const injectedSpawn = primitives.spawn;
  const kill = primitives.kill ?? ((pid, signal) => process.kill(pid, signal));
  const platform = primitives.platform ?? process.platform;

  return function runCommand(command, args, options = {}) {
    return new Promise<CommandResult>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const maxBuffer = options.maxBuffer ?? DEFAULT_COMMAND_MAX_BUFFER;

      let child: ChildProcess;
      try {
        if (injectedSpawn) {
          // Injectable unit-test path: the fake spawn receives the explicit
          // buildInvocation result (Windows .cmd wrapping included).
          const invocation = buildInvocation(command, args, platform, options.env ?? process.env);
          child = injectedSpawn(invocation.file, invocation.args, {
            cwd: options.cwd,
            env: options.env,
            windowsHide: true,
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            // POSIX: lead a fresh process group so `kill(-pid)` reaches the whole
            // tree. Windows uses taskkill /T instead (detached has other meaning).
            detached: platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
          });
        } else {
          // Production path: the SDK's public spawnProcess owns Windows
          // command-script handling and argv quoting, resolves bare names on
          // PATH (never the child cwd), and sets the
          // NoDefaultCurrentDirectoryInExePath=1 security baseline.
          child = spawnProcess(command, args, {
            cwd: options.cwd,
            env: options.env,
            windowsHide: true,
            // POSIX process-group leadership for the whole-tree kill below.
            detached: platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
          });
        }
      } catch (error) {
        reject(error);
        return;
      }

      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      // A pipe chunk may end in the middle of a multi-byte UTF-8 character.
      // Each stream keeps its own decoder so the pending bytes are joined with
      // the next chunk instead of becoming U+FFFD (the former execFile decoded
      // one whole buffer, so per-chunk toString would be a regression).
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let settled = false;
      let timedOut = false;
      let bufferExceeded = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const settle = (error: Error | null, result?: CommandResult): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (error) reject(error);
        else resolve(result!);
      };

      // Terminate the ENTIRE process tree, not just the direct child. A .cmd
      // shim spawns cmd.exe -> real CLI -> grandchildren; killing only cmd.exe
      // would orphan the rest.
      const killTree = (): void => {
        const pid = child.pid;
        if (pid == null) return;
        if (platform === "win32") {
          if (injectedSpawn) {
            // Unit-test path: taskkill through the injected spawn.
            try {
              const killer = injectedSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
                windowsHide: true,
                stdio: "ignore",
              });
              killer.on("error", () => {
                // Best effort: the timeout/maxBuffer error is already surfaced.
              });
            } catch {
              // Best effort tree kill.
            }
          } else {
            // Production: the SDK's terminateProcess walks the tree with
            // taskkill /T /F and owns its retry semantics (a child can exit
            // during tree enumeration).
            void terminateProcess(child).catch(() => {
              // Best effort: the timeout/maxBuffer error is already surfaced.
            });
          }
        } else {
          // POSIX: the SDK's terminateProcess only kills the single PID, NOT
          // the `-pid` process group, so grandchildren behind a detached
          // leader would survive. Keep the whole-group SIGKILL (and the
          // leader fallback) here; `detached: true` above made the child the
          // group leader, so -pid reaches every descendant.
          try {
            kill(-pid, "SIGKILL");
          } catch {
            // Group already gone.
          }
          try {
            kill(pid, "SIGKILL");
          } catch {
            // Leader already gone.
          }
        }
      };

      const collect = (which: "stdout" | "stderr", decoder: StringDecoder) => (chunk: Buffer | string) => {
        if (settled) return;
        // Count raw bytes (never decoded characters) against the cap: a byte
        // held back by the decoder was already counted when its chunk arrived.
        const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
        const text = decoder.write(chunk);
        if (which === "stdout") {
          stdout += text;
          stdoutBytes += bytes;
        } else {
          stderr += text;
          stderrBytes += bytes;
        }
        if (stdoutBytes + stderrBytes > maxBuffer) {
          bufferExceeded = true;
          killTree();
          settle(
            codedError(
              "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              `${command} exceeded the ${maxBuffer} byte output limit and was terminated`,
            ),
          );
        }
      };

      child.stdout?.on("data", collect("stdout", stdoutDecoder));
      child.stderr?.on("data", collect("stderr", stderrDecoder));

      child.on("error", (error) => {
        // Spawn failure (e.g. ENOENT): preserve the original code so adapters
        // can distinguish a missing executable from a session-level failure.
        killTree();
        const code = (error as NodeJS.ErrnoException).code;
        const wrapped = codedError(
          typeof code === "string" ? code : "SPAWN_ERROR",
          `${command} ${args.join(" ")} failed: ${error.message}`,
        );
        settle(wrapped);
      });

      child.on("close", (code, signal) => {
        // Flush bytes the decoders still hold so the final text is complete.
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        if (timedOut) {
          settle(codedError("TIMEOUT", `${command} timed out after ${timeoutMs}ms and was terminated`));
          return;
        }
        if (bufferExceeded) {
          settle(
            codedError(
              "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              `${command} exceeded the ${maxBuffer} byte output limit and was terminated`,
            ),
          );
          return;
        }
        if (code !== 0) {
          const detail = stderr.trim() || (signal ? `terminated by ${signal}` : `exit code ${code}`);
          settle(new Error(`${command} ${args.join(" ")} failed: ${detail}`));
          return;
        }
        settle(null, { stdout, stderr });
      });

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killTree();
          // Reject promptly so the RPC never waits on a wedged child to close.
          settle(codedError("TIMEOUT", `${command} timed out after ${timeoutMs}ms and was terminated`));
        }, timeoutMs);
      }
    });
  };
}

export const defaultRunCommand: RunCommand = createRunCommand();