import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolvePaseoHome } from "./storage";

export interface WorkspaceRestoreClient {
  connect(): Promise<void>;
  restoreWorkspace(workspaceId: string): Promise<void>;
  close(): Promise<void>;
}

interface DaemonClientModule {
  DaemonClient: new (config: {
    url: string;
    clientId: string;
    clientType: "cli";
    localCredential: () => string | undefined;
    connectTimeoutMs: number;
    reconnect: { enabled: boolean };
    suppressSendErrors: boolean;
  }) => WorkspaceRestoreClient;
}

export interface RestorePaseoWorkspaceDependencies {
  createClient?: () => WorkspaceRestoreClient;
  home?: string;
  importModule?: (url: string) => Promise<unknown>;
}

export async function restorePaseoWorkspace(
  workspaceId: string,
  dependencies: RestorePaseoWorkspaceDependencies = {},
): Promise<void> {
  const client = dependencies.createClient?.() ?? (await createLocalDaemonClient(dependencies));
  try {
    await client.connect();
    await client.restoreWorkspace(workspaceId);
  } finally {
    await client.close().catch(() => {});
  }
}

async function createLocalDaemonClient(
  dependencies: RestorePaseoWorkspaceDependencies,
): Promise<WorkspaceRestoreClient> {
  const paseoHome = dependencies.home ?? resolvePaseoHome();
  const { DaemonClient } = await loadDaemonClientModule(paseoHome, dependencies.importModule);
  return new DaemonClient({
    url: resolveLocalDaemonUrl(paseoHome),
    clientId: "archived-session-cleanup",
    clientType: "cli",
    localCredential: () => readLocalCredentialToken(paseoHome) ?? undefined,
    connectTimeoutMs: 5_000,
    reconnect: { enabled: false },
    suppressSendErrors: true,
  });
}

function unavailable(reason: string): Error {
  return new Error(
    `Workspace restore unavailable: ${reason}. The restore dependency or daemon API needs repair.`,
  );
}

function readMetadata(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Report only the metadata path, never its contents.
  }
  throw unavailable(`missing or invalid metadata ${file}`);
}

function resolveManagedClient(home: string): { version: string; modulePath: string } {
  const sdkRoot = path.resolve(home, "plugin-sdk");
  const currentDirectory = path.join(sdkRoot, "current");
  let selectedDirectory: string;
  try { selectedDirectory = realpathSync(currentDirectory); }
  catch { throw unavailable("shared restore dependency directory is missing"); }
  const version = path.basename(selectedDirectory);
  if (path.relative(sdkRoot, path.dirname(selectedDirectory)) !== "" ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version))
    throw unavailable("restore dependency resolves outside its version directory");
  const currentModules = path.join(currentDirectory, "node_modules");
  const expectedModules = path.join(selectedDirectory, "node_modules");
  let actualModules: string;
  try {
    actualModules = realpathSync(currentModules);
  } catch {
    throw unavailable("managed current SDK directory is missing");
  }
  if (path.relative(expectedModules, actualModules) !== "") {
    throw unavailable(`current SDK directory does not resolve to selected daemon ${version}`);
  }
  const clientRoot = path.join(currentModules, "@getpaseo", "client");
  const clientPackage = readMetadata(path.join(clientRoot, "package.json"));
  if (clientPackage.name !== "@getpaseo/client" || clientPackage.version !== version) {
    throw unavailable(`current client package version does not match selected daemon ${version}`);
  }
  const modulePath = path.join(clientRoot, "dist", "daemon-client.js");
  if (!existsSync(modulePath)) throw unavailable("current SDK daemon-client module is missing");
  // Use the version-specific real path so a junction switch also changes Node's
  // module-cache key. Do not retain the current junction URL between requests.
  let canonicalModule: string;
  try {
    canonicalModule = realpathSync(modulePath);
  } catch {
    throw unavailable("current SDK daemon-client module cannot be resolved");
  }
  const expectedModule = path.join(expectedModules, "@getpaseo", "client", "dist", "daemon-client.js");
  if (path.relative(expectedModule, canonicalModule) !== "") {
    throw unavailable("current SDK daemon-client module resolves outside the selected SDK");
  }
  return { version, modulePath: canonicalModule };
}

async function loadDaemonClientModule(
  home: string,
  importModule: (url: string) => Promise<unknown> = (url) => import(/* @vite-ignore */ url),
): Promise<DaemonClientModule> {
  // The public PaseoApi inspected in 0.15.2 has no exact-ID workspace restore.
  // Resolve the installed shared runtime dependency only when restore is requested.
  // No background patrol, downloaded receipts, or automatic SDK preparation is required.
  const selected = resolveManagedClient(home);
  let loaded: unknown;
  try {
    loaded = await importModule(pathToFileURL(selected.modulePath).href);
  } catch {
    throw unavailable(`could not load the selected ${selected.version} SDK daemon-client module`);
  }
  const constructor = (loaded as Partial<DaemonClientModule> | null)?.DaemonClient;
  if (typeof constructor !== "function" ||
      !["connect", "restoreWorkspace", "close"].every((method) =>
        typeof (constructor.prototype as Record<string, unknown> | undefined)?.[method] === "function")) {
    throw unavailable("current SDK does not expose connect/restoreWorkspace/close recovery capabilities");
  }
  const confirmed = resolveManagedClient(home);
  if (confirmed.version !== selected.version || confirmed.modulePath !== selected.modulePath) {
    throw unavailable("current SDK selection changed during module load");
  }
  return loaded as DaemonClientModule;
}

function resolveLocalDaemonUrl(home: string): string {
  try {
    const lock = JSON.parse(readFileSync(path.join(home, "paseo.pid"), "utf8")) as {
      listen?: unknown;
    };
    if (typeof lock.listen === "string") return listenToWebSocketUrl(lock.listen);
  } catch {}
  return "ws://127.0.0.1:6767/ws";
}

function listenToWebSocketUrl(listen: string): string {
  const separator = listen.lastIndexOf(":");
  if (separator <= 0) return "ws://127.0.0.1:6767/ws";
  const host = listen.slice(0, separator) || "127.0.0.1";
  const port = listen.slice(separator + 1) || "6767";
  const normalizedHost =
    host === "0.0.0.0"
      ? "127.0.0.1"
      : host.startsWith(":") && !host.startsWith("[")
        ? `[${host}]`
        : host;
  return `ws://${normalizedHost}:${port}/ws`;
}

function readLocalCredentialToken(home: string): string | null {
  try {
    const token = readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}
