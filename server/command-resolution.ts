import { existsSync } from "node:fs";
import path from "node:path";

export function resolveCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync,
): string {
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  if (platformPath.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return command;
  }

  const directories = [
    ...(env.PATH ?? "").split(platformPath.delimiter).filter(Boolean),
    ...(env.APPDATA ? [platformPath.join(env.APPDATA, "npm")] : []),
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
