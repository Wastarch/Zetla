// Git 工作台 · U0/V0：页面元数据 + 右栏上下文面板（ContextPane）跟随规则（纯函数）。
// 零运行时 import（仅 type），可经 node --experimental-strip-types 直接单测。
import type { GitPage } from "../../../types/git";

/** 右栏页签：审阅 / 详情 */
export type ContextTab = "pdf" | "details";

export const GIT_PAGES: readonly GitPage[] = [
  "changes",
  "graph",
  "branches",
  "remotes",
  "stashes",
  "history",
];

export function isGitPage(value: unknown): value is GitPage {
  return typeof value === "string" && (GIT_PAGES as readonly string[]).includes(value);
}

/** 页面标题（工作台内页头 / 导航 tooltip） */
export function gitPageLabel(page: GitPage): string {
  switch (page) {
    case "changes":
      return "更改";
    case "graph":
      return "图谱";
    case "branches":
      return "分支";
    case "remotes":
      return "远程";
    case "stashes":
      return "储藏";
    case "history":
      return "历史";
  }
}

/** TabBar / 导航图标（sprite 符号名，不含 i- 前缀） */
export function gitPageIcon(page: GitPage): string {
  switch (page) {
    case "changes":
      return "file-text";
    case "graph":
      return "graph";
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
 * 源码编辑器 / 差异 / Git 工作台「更改」→ 审阅；图谱与其余管理页 → 详情。
 */
export function defaultContextTab(kind: string | null | undefined, page?: GitPage | null): ContextTab {
  if (kind === "git-workbench") return page === "changes" || !page ? "pdf" : "details";
  return "pdf";
}

/** 详情页占位（只给标题与说明，不放假入口） */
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
  if (kind === "git-workbench" && page === "graph") {
    return {
      icon: "graph",
      title: "提交详情",
      hint: "未选中提交。在提交图谱中点选一条提交后，这里显示它的详情。",
      note: null,
    };
  }
  if (kind === "git-workbench" && page && page !== "changes") {
    const label = gitPageLabel(page);
    return {
      icon: gitPageIcon(page),
      title: `${label}详情`,
      hint: `未选中${label}条目。`,
      note: null,
    };
  }
  if (kind === "git-workbench") {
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
