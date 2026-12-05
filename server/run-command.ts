import { execFile } from "node:child_process";
import path from "node:path";

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; cwd?: string },
) => Promise<CommandResult>;

export function runCommandWithDefault(
  runCommand: RunCommand | undefined,
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; cwd?: string },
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
  return {
    file: env.ComSpec || env.COMSPEC || path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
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

function defaultRunCommand(
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let invocation: Invocation;
    try {
      invocation = buildInvocation(command, args, process.platform, options?.env ?? process.env);
    } catch (error) {
      reject(error);
      return;
    }
    execFile(
      invocation.file,
      invocation.args,
      {
        cwd: options?.cwd,
        env: options?.env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(`${command} ${args.join(" ")} failed: ${stderr.trim() || error.message}`),
          );
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}
