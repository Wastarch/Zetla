// Diff 审阅 · D6 全文对齐 Worker。
// 输入两侧完整 token 流，输出每个 token 的 未变/改动/搬迁 归因。
// 放 Worker：论文级 token 数可达数万，k-gram 锚点 + 缺口 Myers 不适合占 UI 线程。
import { alignDocTokens, type DocAlignResult, type DocToken } from "./docAlignModel";

export interface DocAlignRequest {
  id: number;
  before: DocToken[];
  after: DocToken[];
}

export interface DocAlignResponse {
  id: number;
  result?: DocAlignResult;
  error?: string;
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<DocAlignRequest>) => void) | null;
  postMessage: (msg: DocAlignResponse) => void;
};

scope.onmessage = (e) => {
  const id = e.data?.id ?? 0;
  try {
    scope.postMessage({
      id,
      result: alignDocTokens(e.data?.before ?? [], e.data?.after ?? []),
    });
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
