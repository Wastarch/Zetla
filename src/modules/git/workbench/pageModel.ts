// Git 工作台 · U0：页面元数据 + 右栏上下文面板（ContextPane）跟随规则（纯函数）。
// 零运行时 import（仅 type），可经 node --experimental-strip-types 直接单测。
import type { GitPage } from "../../../types/git";

/** 右栏页签：PDF 审阅 / 详情 */
export type ContextTab = "pdf" | "details";

export const GIT_PAGES: readonly GitPage[] = ["changes", "branches", "remotes", "stashes", "history"];

export function isGitPage(value: unknown): value is GitPage {
  return typeof value === "string" && (GIT_PAGES as readonly string[]).includes(value);
}

/** Tab 标题（同时用作 buffer.name） */
export function gitPageLabel(page: GitPage): string {
  switch (page) {
    case "changes":
      return "变更总览";
    case "branches":
      return "分支";
    case "remotes":
      return "远程";
    case "stashes":
      return "储藏";
    case "history":
      return "文件历史";
  }
}

/** TabBar 图标（sprite 符号名，不含 i- 前缀；cloud/archive/history 为 U0 新增符号） */
export function gitPageIcon(page: GitPage): string {
  switch (page) {
    case "changes":
      return "branch";
    case "branches":
      return "branch";
    case "remotes":
      return "cloud";
    case "stashes":
      return "archive";
    case "history":
      return "history";
  }
}

/** 页面 key：右栏 auto-follow 的「页面变化」判据（kind + page） */
export function contextKeyOf(kind: string | null | undefined, page?: GitPage | null): string {
  return `${kind ?? "none"}:${page ?? ""}`;
}

/**
 * 右栏默认页签（auto-follow）。
 * 源码编辑器 / diff / git-page://changes → PDF 审阅；Graph 与其余 git-page → 详情。
 */
export function defaultContextTab(kind: string | null | undefined, page?: GitPage | null): ContextTab {
  if (kind === "git-graph") return "details";
  if (kind === "git-page") return page === "changes" || !page ? "pdf" : "details";
  return "pdf";
}

/** 详情页占位（U0：只给标题与「未接通」说明，不放假入口） */
export interface DetailsPlaceholder {
  icon: string;
  title: string;
  hint: string;
  /** 接通切片标注；已接通的页面为 null */
  note: string | null;
}

export function detailsPlaceholder(
  kind: string | null | undefined,
  page?: GitPage | null,
): DetailsPlaceholder {
  if (kind === "git-graph") {
    return {
      icon: "graph",
      title: "提交详情",
      hint: "未选中提交。在提交图谱中点选一条提交后，这里显示它的详情。",
      // U2 已接通：选中态由 ContextDetails 交给 CommitDetails，空态不再标「未接通」
      note: null,
    };
  }
  if (kind === "git-page" && page && page !== "changes") {
    const label = gitPageLabel(page);
    // U3 已接通 branches / remotes / stashes 的详情（各自组件内含空态），只有文件历史仍挂 U4 标注
    const slice = page === "history" ? "U4" : null;
    return {
      icon: gitPageIcon(page),
      title: `${label}详情`,
      hint: `未选中${label}条目。`,
      note: slice ? `${label}页与详情 · 接通 ${slice}` : null,
    };
  }
  if (kind === "git-page") {
    return {
      icon: "branch",
      title: "变更摘要",
      hint: "当前没有可展示的变更摘要。",
      note: null,
    };
  }
  if (kind === "diff") {
    return {
      icon: "branch",
      title: "差异上下文",
      hint: "当前没有可展示的差异上下文。",
      note: null,
    };
  }
  return {
    icon: "file",
    title: "文件信息",
    hint: "当前没有可展示的文件信息。",
    note: null,
  };
}
