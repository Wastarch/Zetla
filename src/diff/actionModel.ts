// Diff 审阅 · D5 操作条模型（纯逻辑，Node strip-types 可直测）。
// 边界：本文件只回答「这一处改动能做什么、为什么不能做」，不碰 IPC 也不碰 store ——
// 按钮的可用性判定必须可测（真机上「置灰的原因」比按钮本身更容易做错）。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §4 / §7（D5 切片）。
import type { DiffEndpoint, DiffSource, ReviewAction, ReviewSession } from "../types/diff";

/** 操作条上的两种 git 动作（对应 Rust 的两个命令） */
export type HunkAction = "stage" | "restore";

export interface HunkActionState {
  /** 可以「暂存此块」 */
  stage: boolean;
  /** 可以「还原此块」（未暂存视角 = 丢弃这一块；已暂存视角 = 取消暂存这一块） */
  restore: boolean;
  /** 两者都不可用时的原因（也是可用时的按钮 title 后缀来源） */
  reason: string | null;
  /** 还原按钮在该端点下的实际语义，决定提示文案 */
  restoreHint: string;
}

export interface HunkActionInput {
  source: DiffSource;
  endpoint: DiffEndpoint;
  untracked: boolean;
}

/**
 * 这一处改动能做什么。
 *
 * | 场景 | 暂存此块 | 还原此块 |
 * |---|---|---|
 * | 未暂存视角（工作区 vs 暂存区） | ✓ 把这一块写进暂存区 | ✓ 丢弃工作区的这一块 |
 * | 已暂存视角（暂存区 vs HEAD） | ✗ 已经在暂存区了 | ✓ 取消暂存这一块 |
 * | 未跟踪文件 | ✗ | ✗ （整文件新增，没有块级语义） |
 * | AI 会话 | ✗ | ✗ （接受/拒绝未落地，恒 not supported） |
 */
export function hunkActions(input: HunkActionInput): HunkActionState {
  // 提交对照的两侧都是 Git 历史快照，按块暂存/还原没有「当前工作区」语义，
  // 一律拒绝 —— 避免把历史 diff 的 hunk 头行号应用到真实索引上。
  if (input.endpoint === "commit-vs-parent") {
    return {
      stage: false,
      restore: false,
      reason: "提交对照是历史快照，不能按块暂存或还原",
      restoreHint: "还原",
    };
  }
  if (input.source !== "git") {
    return {
      stage: false,
      restore: false,
      reason: "AI 会话的接受/拒绝尚未落地（not supported）",
      restoreHint: "拒绝",
    };
  }
  if (input.untracked) {
    return {
      stage: false,
      restore: false,
      reason: "未跟踪文件只能整文件暂存，不支持按块操作",
      restoreHint: "还原",
    };
  }
  if (input.endpoint === "index-vs-head") {
    return {
      stage: false,
      restore: true,
      reason: "这一块已在暂存区，只能取消暂存",
      restoreHint: "取消暂存这一块",
    };
  }
  return { stage: true, restore: true, reason: null, restoreHint: "丢弃这一块改动" };
}

/** 会话级的便捷包装（视图层只有 session） */
export function sessionHunkActions(session: ReviewSession): HunkActionState {
  return hunkActions({
    source: session.meta.source,
    endpoint: session.meta.endpoint,
    untracked: session.untracked,
  });
}

/** ReviewAction → Rust `review_action` 的 action 字符串（对象形式折叠成 `acceptPartial:<id,...>`） */
export function actionKey(action: ReviewAction): string {
  if (typeof action === "string") return action;
  return `acceptPartial:${action.acceptPartial.join(",")}`;
}

/** 操作成功后的提示文案（暂存/还原的语义不同，不能共用一句） */
export function actionDoneText(action: HunkAction, endpoint: DiffEndpoint): string {
  if (action === "stage") return "已暂存这一块改动";
  return endpoint === "index-vs-head" ? "已取消暂存这一块" : "已丢弃这一块改动";
}
