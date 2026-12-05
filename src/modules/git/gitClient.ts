// Git 客户端集成 · G0：前端命令客户端 + git 能力探测缓存。
// 命令签名在 src/ipc/invoke.ts（与 Rust 一一对应），这里只做进程内缓存与错误文案归一。
import { gitApi } from "@/ipc/invoke";
import type { GitDetect } from "@/types/git";

export { gitApi };

let cached: Promise<GitDetect> | null = null;

/** 探测结果进程内缓存（模块挂载/侧栏切换不重复起 git 子进程）；force 用于「重新检测」 */
export function detectGit(force = false): Promise<GitDetect> {
  if (!cached || force) {
    cached = gitApi.detect().catch((err: unknown): GitDetect => ({
      available: false,
      version: null,
      path: null,
      error: `Git 探测失败：${gitErrorText(err)}`,
      reason: "missing",
      platform: "other",
    }));
  }
  return cached;
}

/** 命令失败 → 可读文案：优先 Rust stderr，其次 message */
export function gitErrorText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown } | null;
  if (e && typeof e.stderr === "string" && e.stderr.trim()) return e.stderr.trim();
  if (e && typeof e.message === "string" && e.message.trim()) return e.message.trim();
  return String(err);
}
