// Diff 审阅 · D4 词级比对的调度层：优先丢给 Worker，Worker 不可用时退回主线程。
// 为什么要有回退：WebView2 的 module worker 在少数环境下会被策略禁掉，
// 而「比对」只是体验优化，不该因此让整个审阅页报错 —— 退回主线程一样能出结果。
import { diffPageWords, type ChangeGroup, type PageChanges } from "./wordDiffModel";
import type { PagePair, WordDiffRequest, WordDiffResponse } from "./wordDiff.worker";

/** Worker 超过这个时间没回执就当作不可用（此后全部走主线程） */
const WORKER_TIMEOUT_MS = 15000;

let worker: Worker | null = null;
let workerBroken = false;
let seq = 0;

interface Pending {
  resolve: (pages: PageChanges[]) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const pending = new Map<number, Pending>();
/** 请求号 → 原始页面：Worker 失效时用它就地补算，不把失败抛给调用方 */
const inflight = new Map<number, PagePair[]>();

function collect(pairs: readonly PagePair[]): ChangeGroup[][] {
  return pairs.map((pair) => {
    try {
      return diffPageWords(pair.before, pair.after);
    } catch {
      return [];
    }
  });
}

function pagesOf(pairs: readonly PagePair[]): PageChanges[] {
  const groups = collect(pairs);
  return pairs.map((pair, i) => ({
    beforePage: pair.beforePage,
    afterPage: pair.afterPage,
    groups: groups[i],
  }));
}

/** 关掉 Worker 并把所有在飞的请求改由主线程完成 */
function disableWorker(reason: string): void {
  if (workerBroken) return;
  workerBroken = true;
  console.warn("[diff] 词级比对 Worker 不可用，改用主线程：", reason);
  worker?.terminate();
  worker = null;
  for (const [id, entry] of pending) {
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(pagesOf(inflight.get(id) ?? []));
    inflight.delete(id);
  }
}

function ensureWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./wordDiff.worker.ts", import.meta.url), { type: "module" });
  } catch (e) {
    workerBroken = true;
    console.warn("[diff] 创建词级比对 Worker 失败，改用主线程：", e);
    return null;
  }
  worker.onmessage = (e: MessageEvent<WordDiffResponse>) => {
    const id = e.data?.id ?? -1;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    inflight.delete(id);
    entry.resolve(e.data?.pages ?? []);
  };
  worker.onerror = () => disableWorker("Worker 运行时错误");
  return worker;
}

/**
 * 比对一批页面。返回顺序与入参一致；空入参不发消息。
 * 任何失败（创建失败 / 崩溃 / 超时）都不抛给调用方：比对失败只意味着卡片退回
 * 源码占位，不该让「PDF 对照」整体不可用。
 */
export async function runWordDiff(pairs: PagePair[]): Promise<PageChanges[]> {
  if (pairs.length === 0) return [];
  const w = ensureWorker();
  if (!w) return pagesOf(pairs);

  const id = ++seq;
  inflight.set(id, pairs);
  const task = new Promise<PageChanges[]>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      disableWorker(`超过 ${WORKER_TIMEOUT_MS}ms 没有回执`);
      resolve(pagesOf(pairs));
      inflight.delete(id);
    }, WORKER_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
  });

  const msg: WordDiffRequest = { id, pairs };
  try {
    w.postMessage(msg);
  } catch (e) {
    disableWorker(`postMessage 失败：${String(e)}`);
  }
  return task;
}
