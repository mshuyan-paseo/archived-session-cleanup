import { existsSync } from "node:fs";
import path from "node:path";

import { resolveCommand } from "./command-resolution";
import { runCommandWithDefault, type RunCommand } from "./run-command";
import { assertSafeId } from "./safe-id";

export type { RunCommand } from "./run-command";

export interface ResolvePaseoCliOptions {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
}

export function resolvePaseoCli(options: ResolvePaseoCliOptions = {}): string {
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;

  const configured = env.PASEO_CLI_PATH?.trim();
  if (configured) return configured;

  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const resourcesRoot = platformPath.join(platformPath.dirname(execPath), "resources", "bin");
  const bundled = platformPath.join(resourcesRoot, platform === "win32" ? "paseo.cmd" : "paseo");
  if (exists(bundled)) return bundled;

  return resolveCommand("paseo", env, platform, exists);
}

export interface DeletePaseoAgentDependencies {
  runCommand?: RunCommand;
  command?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
}

export async function deletePaseoAgent(
  agentId: string,
  dependencies: DeletePaseoAgentDependencies = {},
): Promise<void> {
  const command =
    dependencies.command ??
    resolvePaseoCli({
      env: dependencies.env,
      execPath: dependencies.execPath,
      platform: dependencies.platform,
      exists: dependencies.exists,
    });
  await runCommandWithDefault(dependencies.runCommand, command, ["agent", "delete", assertSafeId(agentId, "Paseo agent")], {
    env: dependencies.env,
  });
}

export interface ReloadPaseoAgentDependencies {
  runCommand?: RunCommand;
  command?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
}

export async function reloadPaseoAgent(
  agentId: string,
  dependencies: ReloadPaseoAgentDependencies = {},
): Promise<void> {
  const command =
    dependencies.command ??
    resolvePaseoCli({
      env: dependencies.env,
      execPath: dependencies.execPath,
      platform: dependencies.platform,
      exists: dependencies.exists,
    });
  await runCommandWithDefault(dependencies.runCommand, command, ["agent", "reload", assertSafeId(agentId, "Paseo agent")], {
    env: dependencies.env,
  });
}
