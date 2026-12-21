/**
 * Platform-aware environment variable helpers (G1-ASC-03).
 *
 * Node.js exposes a case-insensitive proxy only on the native `process.env`
 * object on Windows; spreading `{ ...process.env }` produces a plain
 * case-sensitive object where `Path` (the standard Windows registry key) is
 * invisible to `env.PATH`. These helpers preserve case-insensitive lookup,
 * overlay merging, and key stripping on `win32` while keeping exact keys on
 * POSIX platforms.
 */

export function readEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    const value = env[name];
    return typeof value === "string" ? value : undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

export function mergePlatformEnv(
  baseEnv: NodeJS.ProcessEnv,
  overlay: Record<string, string>,
  stripKeys: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") {
    const merged: NodeJS.ProcessEnv = { ...baseEnv, ...overlay };
    for (const key of stripKeys) delete merged[key];
    for (const [key, value] of Object.entries(merged)) {
      if (value === undefined) delete merged[key];
    }
    return merged;
  }

  const stripped = new Set(stripKeys.map((key) => key.toLowerCase()));
  const merged: NodeJS.ProcessEnv = {};
  const keyByLower = new Map<string, string>();

  const setKey = (key: string, value: string | undefined): void => {
    const lower = key.toLowerCase();
    const existing = keyByLower.get(lower);
    if (existing !== undefined && existing !== key) {
      delete merged[existing];
      keyByLower.delete(lower);
    }
    if (stripped.has(lower) || value === undefined) {
      if (existing !== undefined) delete merged[existing];
      delete merged[key];
      keyByLower.delete(lower);
      return;
    }
    merged[key] = value;
    keyByLower.set(lower, key);
  };

  for (const [key, value] of Object.entries(baseEnv)) setKey(key, value);
  for (const [key, value] of Object.entries(overlay)) setKey(key, value);
  return merged;
}
