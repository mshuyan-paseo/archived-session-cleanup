// Small atomic-write utility: unique sibling tmp + fsync + rename, with
// bounded retries for transient Windows sharing errors (EPERM/EBUSY/EACCES).
// This is the slice copy; repo integration places the same utility in
// server/atomic-write.ts because the repository had no existing atomic writer.
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
let counter = 0;

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? "";
}

export async function retryTransient<T>(
  action: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = options.attempts ?? 6;
  const baseDelayMs = options.baseDelayMs ?? 10;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (!TRANSIENT.has(codeOf(error)) || attempt >= attempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** attempt));
    }
  }
}

export async function writeFileAtomic(
  filePath: string,
  data: string | Buffer,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++counter}.tmp`;
  const retry = { attempts: options.attempts ?? 6, baseDelayMs: options.baseDelayMs ?? 10 };
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await retryTransient(() => open(tmpPath, "wx", 0o600), retry);
    await handle.writeFile(data);
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    await retryTransient(() => rename(tmpPath, filePath), retry);
  } catch (error) {
    try {
      await handle?.close();
    } catch {
      // ignore close failure
    }
    try {
      await rm(tmpPath, { force: true });
    } catch {
      // keep original error
    }
    throw error;
  }
}
