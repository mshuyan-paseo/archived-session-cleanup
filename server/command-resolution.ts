import { statSync } from "node:fs";
import path from "node:path";

import { readEnvValue } from "./env";

/**
 * CL-F13: an executable candidate must be a REGULAR FILE — a same-named
 * directory (or any special file) can never be spawned and must not satisfy
 * the PATH search. Any stat error counts as "not usable here".
 */
export function isExecutableFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = isExecutableFile,
): string {
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  if (platformPath.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return command;
  }

  const pathValue = readEnvValue(env, "PATH", platform) ?? "";
  const appDataValue = readEnvValue(env, "APPDATA", platform);
  const directories = [
    ...pathValue.split(platformPath.delimiter).filter(Boolean),
    ...(appDataValue ? [platformPath.join(appDataValue, "npm")] : []),
  ];
  const extensions = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = platformPath.join(directory, `${command}${extension}`);
      if (exists(candidate)) return candidate;
    }
  }
  return command;
}
