// Diff 审阅 · MuPDF 裁剪 Worker 的调度层。
// 和 wordDiffRunner 同一个原则：Worker 挂了/超时只让卡片退回 PNG 裁剪，
// 绝不让「PDF 对照」整体失败。调用方拿到空对象就走原 png 路径。
import type { MuPDFClipJob, MuPDFClipResponse } from "./mupdfClip";

/** WASM 首次加载（10 MB）加上一份 PDF 的解析，给足 30 秒 */
const WORKER_TIMEOUT_MS = 30000;

let worker: Worker | null = null;
let workerBroken = false;
let seq = 0;

interface Pending {
  resolve: (crops: Record<string, string>) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const pending = new Map<number, Pending>();

function disableWorker(reason: string): void {
  if (workerBroken) return;
  workerBroken = true;
  console.warn("[diff] MuPDF 裁剪 Worker 不可用，改用 PNG 裁剪：", reason);
  worker?.terminate();
  worker = null;
  for (const [id, entry] of pending) {
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve({});
  }
}

function ensureWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./mupdfSvg.worker.ts", import.meta.url), { type: "module" });
  } catch (e) {
    workerBroken = true;
    console.warn("[diff] 创建 MuPDF 裁剪 Worker 失败，改用 PNG 裁剪：", e);
    return null;
  }
  worker.onmessage = (e: MessageEvent<MuPDFClipResponse>) => {
    const id = e.data?.id ?? -1;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(e.data?.error ? {} : (e.data?.crops ?? {}));
  };
  worker.onerror = () => disableWorker("Worker 运行时错误");
  return worker;
}

/** 两侧各发一个任务；任何失败都返回空表让调用方回退 PNG */
export async function runMuPDFClips(jobs: MuPDFClipJob[]): Promise<Record<string, string>> {
  if (jobs.length === 0) return {};
  const w = ensureWorker();
  if (!w) return {};

  const out: Record<string, string> = {};
  await Promise.all(
    jobs.map(async (job) => {
      const id = ++seq;
      const task = new Promise<Record<string, string>>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          disableWorker(`超过 ${WORKER_TIMEOUT_MS}ms 没有回执`);
          resolve({});
        }, WORKER_TIMEOUT_MS);
        pending.set(id, { resolve, timer });
      });
      try {
        // 转移字节所有权：precise() 发完就不再用这份 ArrayBuffer
        w.postMessage({ ...job, id }, [job.pdfBytes]);
      } catch (e) {
        disableWorker(`postMessage 失败：${String(e)}`);
      }
      Object.assign(out, await task);
    }),
  );
  return out;
}
