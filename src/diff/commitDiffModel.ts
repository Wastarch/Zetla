// Diff 审阅 · U2b：提交 vs 第一父提交的 PDF 对照（纯逻辑）。
// 边界：只回答「会话 id 怎么算、两侧标签怎么写、这个文件能不能做 PDF 对照」，
// 不碰 store / IPC / DOM —— Node strip-types 可直接单测（scripts/git-u2b.test.ts）。
// 设计真源 docs/dev/Git客户端集成/Git工作台改造方案与计划.md §U2b。
import type { DiffEndpoint, DiffPayload } from "../types/diff.ts";
import { isTexSource } from "./pdfStageModel.ts";

/** Rust `Endpoint::Commit` 的字符串口径 */
export const COMMIT_DIFF_ENDPOINT: DiffEndpoint = "commit-vs-parent";

export interface CommitDiffIdentity {
  /** 项目内相对路径 */
  path: string;
  /** 第一父提交 oid；根提交传空串 */
  baseOid?: string | null;
  /** 目标提交 oid（40 位） */
  targetOid?: string | null;
}

export function isCommitDiffEndpoint(endpoint: DiffEndpoint | null | undefined): boolean {
  return endpoint === COMMIT_DIFF_ENDPOINT;
}

/**
 * 会话 id：必须把 base/target 放进去 —— 同一个文件在不同提交下的快照完全不同，
 * 若只按端点+路径复用会话，会拿上一个提交的锚点/裁剪图盖到新提交上。
 * 根提交用 `root` 占位，与「忘传 base」区分开。
 */
export function commitDiffSessionId(input: CommitDiffIdentity): string {
  const base = input.baseOid?.trim() || "root";
  const target = input.targetOid?.trim() || "unknown";
  return `git:${COMMIT_DIFF_ENDPOINT}:${base}:${target}:${input.path}`;
}

/** 两侧显示名：根提交明确写「空树」，不伪装成一个父提交 */
export function commitDiffLabels(baseOid: string | null | undefined, targetOid: string | null | undefined) {
  return {
    baseLabel: baseOid?.trim()
      ? `父提交 ${baseOid.trim().slice(0, 7)}`
      : "根提交（空树）",
    targetLabel: `提交 ${(targetOid ?? "").slice(0, 7)}`,
  };
}

/** 徽章文案：一眼看出这是提交快照，不是工作区改动 */
export function commitDiffBadge(baseOid: string | null | undefined, targetOid: string | null | undefined): string {
  return commitDiffLabels(baseOid, targetOid).targetLabel;
}

/**
 * 一个提交里可能同时改了 .tex / .bib / 图片：只挑真正能编译出 PDF 的 TeX 文件。
 * 没有就返回 null，前端按钮置灰（不放假入口）。
 */
export function pickCommitPdfFile(
  files: readonly { path: string; binary?: boolean }[],
): { path: string } | null {
  const hit = files.find((f) => !f.binary && isTexSource(f.path));
  return hit ? { path: hit.path } : null;
}

/** DiffTab 载荷：commit 字段保留提交视角语义，sessionId 指向新的审阅会话 */
export function buildCommitDiffPayload(input: CommitDiffIdentity): DiffPayload {
  const targetOid = input.targetOid ?? "";
  return {
    path: input.path,
    staged: false,
    untracked: false,
    // v1 统一 diff 不走这条路径；session 就绪后由 DiffTab 拉结构化 hunk
    text: "",
    commit: targetOid,
    endpoint: COMMIT_DIFF_ENDPOINT,
    sessionId: commitDiffSessionId(input),
    baseOid: input.baseOid ?? "",
    targetOid,
  };
}
