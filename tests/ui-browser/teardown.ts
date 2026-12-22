// S1（派单 137-A，audit-136-z1 SW-01 同类跨仓横扫遗漏）：浏览器/服务器有界收尾助手。
// 移植 session-workbench/tests/browser.mjs SW-01 模式：每步有限超时帽（默认 5s）+
// SIGKILL 兜底（由调用方注入 onTimeout）+ try/catch 故障隔离。收尾诊断先经仓库
// 共享脱敏漏斗（144-M：委托 private-text-redaction 遮罩全部绝对路径/凭据/邮箱，
// 占位符〔路径已脱敏〕）再严格限长 200，绝不回显主目录或其它绝对路径；本助手永不
// 抛出，不吞主流程失败、不翻主退出码（主结果由调用方决定）。
import { homedir } from "node:os";

import { sanitizeErrorForLog } from "../../shared/sanitize.ts";

export interface BoundedTeardown {
  closeWithTimeout: (
    label: string,
    fn: () => Promise<void> | void,
    opts?: { ms?: number; onTimeout?: () => void },
  ) => Promise<void>;
  notes: string[];
  report: (prefix: string) => void;
}

export function createBoundedTeardown(): BoundedTeardown {
  const notes: string[] = [];
  const closeWithTimeout = async (
    label: string,
    fn: () => Promise<void> | void,
    { ms = 5000, onTimeout }: { ms?: number; onTimeout?: () => void } = {},
  ): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`${label} timed out after ${ms}ms`));
          }, ms);
        }),
      ]);
    } catch (err) {
      // 超时兜底：强杀残留进程（调用方注入），保证收尾确定性退出（不挂起事件循环）。
      if (timedOut && onTimeout) {
        try { onTimeout(); } catch { /* best-effort：进程可能已退出 */ }
      }
      const detail = String(err instanceof Error ? err.message : err).split(homedir()).join("~");
      notes.push(`${label}: ${sanitizeErrorForLog(detail, 200)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const report = (prefix: string): void => {
    if (notes.length > 0) {
      console.warn(`${prefix} teardown diagnostics (main result unaffected): ${notes.join(" | ").slice(0, 300)}`);
    }
  };
  return { closeWithTimeout, notes, report };
}
