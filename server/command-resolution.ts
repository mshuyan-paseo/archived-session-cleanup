import { existsSync } from "node:fs";
import path from "node:path";

export function resolveCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync,
): string {
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return command;
  }

  const directories = [
    ...(env.PATH ?? "").split(path.delimiter).filter(Boolean),
    ...(env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
  ];
  const extensions = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`);
      if (exists(candidate)) return candidate;
    }
  }
  return command;
}
