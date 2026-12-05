// Diff 审阅 · MuPDF 裁剪 Worker 的调度层。
// 和 wordDiffRunner 同一个原则：Worker 挂了/超时只让卡片退回 PNG 裁剪，
// 绝不让「PDF 对照」整体失败。调用方拿到空对象就走原 png 路径。
import type { MuPDFClipJob, MuPDFClipResponse } from "./mupdfClip";

/** WASM 首次加载（10 MB）加上一份 PDF 的解析，给足 30 秒 */
const WORKER_TIMEOUT_MS = 30000;

let worker: Worker | null = null;
let workerBroken = false;
let failures = 0;
let seq = 0;

/** 单张超时/一次运行时错误不等于 WASM 永久不可用：重建 Worker 再试，
 *  连续失败到上限才彻底禁用（此时 PNG 兜底继续出图，卡片不能整批缺图）。 */
const MAX_FAILURES = 2;

interface Pending {
  resolve: (crops: Record<string, string>) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const pending = new Map<number, Pending>();

function failWorker(reason: string): void {
  if (workerBroken) return;
  failures += 1;
  worker?.terminate();
  worker = null;
  for (const [id, entry] of pending) {
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve({});
  }
  if (failures >= MAX_FAILURES) {
    workerBroken = true;
    console.warn("[diff] MuPDF 裁剪 Worker 连续失败，改用 PNG 裁剪：", reason);
  } else {
    console.warn(`[diff] MuPDF 裁剪 Worker 第 ${failures} 次失败，下一批重建：`, reason);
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
    if (!e.data?.error) failures = 0;
    entry.resolve(e.data?.error ? {} : (e.data?.crops ?? {}));
  };
  worker.onerror = () => failWorker("Worker 运行时错误");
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
          failWorker(`超过 ${WORKER_TIMEOUT_MS}ms 没有回执`);
          resolve({});
        }, WORKER_TIMEOUT_MS);
        pending.set(id, { resolve, timer });
      });
      try {
        // 转移字节所有权：precise() 发完就不再用这份 ArrayBuffer
        w.postMessage({ ...job, id }, [job.pdfBytes]);
      } catch (e) {
        failWorker(`postMessage 失败：${String(e)}`);
      }
      Object.assign(out, await task);
    }),
  );
  return out;
}
