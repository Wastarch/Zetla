// Diff 审阅 · D6 全文对齐调度层：优先 Worker，创建失败时退回主线程。
// 超时/运行时错误返回 null，由 reviewStore 降级回 D4 的局部词级标记 ——
// 全文对齐只是精度增强，不能因为它让整轮审阅失败。
import { alignDocTokens, type DocAlignResult, type DocToken } from "./docAlignModel";
import type { DocAlignRequest, DocAlignResponse } from "./docAlign.worker";

const WORKER_TIMEOUT_MS = 30000;
/** 两侧 token 总量上限：超过就跳过全文对齐、退回局部标记，
 *  避免 120 页级长文在 Worker 里构造过大的 k-gram 表。 */
const TOKEN_LIMIT = 120_000;

let worker: Worker | null = null;
let workerBroken = false;
let seq = 0;

interface Pending {
  resolve: (result: DocAlignResult | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const pending = new Map<number, Pending>();

function stopWorker(reason: string): void {
  if (workerBroken) return;
  workerBroken = true;
  console.warn("[diff] 全文对齐 Worker 不可用，标记退回局部比对：", reason);
  worker?.terminate();
  worker = null;
  for (const [id, entry] of pending) {
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(null);
  }
}

function ensureWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./docAlign.worker.ts", import.meta.url), { type: "module" });
  } catch (e) {
    workerBroken = true;
    console.warn("[diff] 创建全文对齐 Worker 失败，退回主线程：", e);
    return null;
  }
  worker.onmessage = (e: MessageEvent<DocAlignResponse>) => {
    const id = e.data?.id ?? -1;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(e.data?.error ? null : (e.data?.result ?? null));
  };
  worker.onerror = () => stopWorker("Worker 运行时错误");
  return worker;
}

export async function runDocAlign(
  before: DocToken[],
  after: DocToken[],
): Promise<DocAlignResult | null> {
  if (before.length === 0 && after.length === 0) return null;
  if (before.length + after.length > TOKEN_LIMIT) return null;
  const w = ensureWorker();
  if (!w) {
    // Worker 被策略禁用（少数 WebView2 环境）：主线程算一次，失败则退回局部标记
    try {
      return alignDocTokens(before, after);
    } catch {
      return null;
    }
  }

  const id = ++seq;
  const task = new Promise<DocAlignResult | null>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      stopWorker(`超过 ${WORKER_TIMEOUT_MS}ms 没有回执`);
      resolve(null);
    }, WORKER_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
  });
  const msg: DocAlignRequest = { id, before, after };
  try {
    w.postMessage(msg);
  } catch (e) {
    stopWorker(`postMessage 失败：${String(e)}`);
  }
  return task;
}
