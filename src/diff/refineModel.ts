// Diff 审阅 · D2 精算状态的纯逻辑（编译结果并回会话 / 阶段文案 / 空侧判定）。
// 说明：这些函数不碰 store、不碰 IPC —— 事件回调与缓存回执共用同一份合并规则，
// 并能在 Node strip-types 下直测（scripts/diff-d2.test.ts）。
import type { CompileResult } from "@/types/compile";
import type { DiffSide, ReviewSession } from "@/types/diff";

/** 编译失败文案：优先首条可读错误（带位置），其次原始错误，最后退回日志提示 */
export function refineErrorText(result: CompileResult): string | null {
  if (result.status === "ok") return null;
  if (result.status === "cancelled") return "精算编译已取消";
  const first =
    result.errors.find((e) => e.severity === "error") ?? result.errors[0] ?? null;
  if (!first) {
    return result.logPath ? "精算编译失败（详情见编译日志）" : "精算编译失败";
  }
  const where = first.line > 0 ? `${first.file || "主文件"}:${first.line} ` : "";
  const detail = first.readable || first.raw;
  return `精算编译失败：${where}${detail}`.trim();
}

/**
 * 把一侧的编译结果并回会话：
 * - 成功：记下 PDF 路径 + compiled[side]=true，清掉该侧错误与空侧标记；
 * - 失败/取消：stage 回退 coarse（设计 §3「失败降级」），粗结果保留，错误同时挂到
 *   全局 error 与该侧 sideErrors（D3 起两个窗格各自显示自己的失败，不互相覆盖）；
 * - 两侧都成功时 stage 仍是 refining —— precise 要等 D4 的词级比对落地。
 */
export function applyCompileResult(
  session: ReviewSession,
  side: DiffSide,
  result: CompileResult,
): ReviewSession {
  const ok = result.status === "ok" && !!result.pdfPath;
  const compiled = { ...session.compiled, [side]: ok };
  const pdfFiles = { ...session.pdfFiles, [side]: ok ? (result.pdfPath ?? null) : null };
  const sideErrors = {
    ...session.sideErrors,
    [side]: ok ? null : (refineErrorText(result) ?? "精算编译失败"),
  };
  const emptySides = ok ? { ...session.emptySides, [side]: false } : session.emptySides;
  const failed = !ok;
  const stage = failed
    ? session.meta.stage === "refining"
      ? "coarse"
      : session.meta.stage
    : session.meta.stage === "coarse"
      ? "refining"
      : session.meta.stage;
  return {
    ...session,
    compiled,
    pdfFiles,
    sideErrors,
    emptySides,
    error: failed ? (refineErrorText(result) ?? session.error) : session.error,
    meta: { ...session.meta, stage },
  };
}

/**
 * 该侧物化为空（空仓库 / 空暂存区 / 工作区里没有该文件）：
 * 不编译，标记成「空侧」让窗格给可读提示而不是当编译失败。
 */
export function markSideEmpty(session: ReviewSession, side: DiffSide): ReviewSession {
  return {
    ...session,
    emptySides: { ...session.emptySides, [side]: true },
    sideErrors: { ...session.sideErrors, [side]: null },
    compiled: { ...session.compiled, [side]: false },
    pdfFiles: { ...session.pdfFiles, [side]: null },
  };
}

/** 某侧内容为空（空仓库 / 空暂存区）：不编译，给出可读提示 */
export function emptySideText(side: DiffSide): string {
  return side === "before"
    ? "该侧没有内容（空仓库或空暂存区），无法生成「修改前」PDF"
    : "工作区为空（文件都已删除或未落盘），无法生成「修改后」PDF";
}

/** 两侧都已编译成功 */
export function refineComplete(session: ReviewSession): boolean {
  return session.compiled.before && session.compiled.after;
}

/**
 * 阶段徽章文案。粗阶段之外的 honest 三态：
 * coarse=粗结果、refining 未编译完=精算中、refining 但两侧已编译=等词级比对（D4）。
 * 一侧为空（新增/删除整个文件）是终态：另一侧编译完就没什么可等的，别一直显示「精算中」。
 */
export function stageLabel(session: ReviewSession): string {
  if (session.meta.stage === "precise") return "精确";
  if (session.meta.stage === "coarse") return "粗结果";
  if (refineComplete(session)) return "已编译 · 待比对";
  const singleSide =
    (session.emptySides.before || session.emptySides.after) &&
    (session.compiled.before || session.compiled.after);
  return singleSide ? "已编译 · 单侧对照" : "精算中";
}

/** 精算进度行（事件里的原始行已由 Rust 截断，这里只做空行收敛） */
export function progressLine(current: string): string {
  return current.replace(/\s+$/, "");
}
