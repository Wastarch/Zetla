// Diff 审阅 · D4 词级比对 Worker。
// 只做计算：主线程用 pdf.js 取出两侧同一页的词盒（pt 坐标），这里跑 Myers 差分。
// 放在 Worker 里是因为一页可能上百个改动块、几万个格子，跑在 UI 线程会让
// 分栏拖拽和滚动掉帧；算法本身在 wordDiffModel.ts（纯函数，Node 可直测）。
import { diffPageWords, type ChangeGroup, type WordBox } from "./wordDiffModel";

export interface PagePair {
  /** 旧文档页码（页对齐后可能与新页不同） */
  beforePage: number;
  /** 新文档页码 */
  afterPage: number;
  before: WordBox[];
  after: WordBox[];
}

export interface PageDiffResult {
  beforePage: number;
  afterPage: number;
  groups: ChangeGroup[];
}

/** 主线程 → Worker */
export interface WordDiffRequest {
  /** 请求号：回执原样带回（同一时刻可能有多次请求） */
  id: number;
  pairs: PagePair[];
}

/** Worker → 主线程 */
export interface WordDiffResponse {
  id: number;
  pages: PageDiffResult[];
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<WordDiffRequest>) => void) | null;
  postMessage: (msg: WordDiffResponse) => void;
};

scope.onmessage = (e) => {
  const id = e.data?.id ?? 0;
  const pairs = e.data?.pairs ?? [];
  const pages: PageDiffResult[] = [];
  for (const pair of pairs) {
    try {
      pages.push({
        beforePage: pair.beforePage,
        afterPage: pair.afterPage,
        groups: diffPageWords(pair.before, pair.after),
      });
    } catch {
      // 单页比对失败只丢这一页（异形 PDF 的 textContent 什么都可能有），不毁整批
      pages.push({ beforePage: pair.beforePage, afterPage: pair.afterPage, groups: [] });
    }
  }
  scope.postMessage({ id, pages });
};
