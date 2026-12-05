// Git 工作台 · U1：文件行 hover 快捷动作（侧栏 / 总览页共用，避免两处菜单语义分叉）。
import type { GitStatusEntry } from "@/types/git";

export interface RowAction {
  label: string;
  /** sprite 名（不含 i- 前缀） */
  icon: string;
  onClick: () => void;
  danger?: boolean;
}

export type ChangeGroupKind = "conflicts" | "staged" | "changes" | "untracked";

export interface RowActionHandlers {
  stage: (paths: string[]) => unknown;
  unstage: (paths: string[]) => unknown;
  resolve: (paths: string[]) => unknown;
  discard: (entry: GitStatusEntry) => unknown;
  openDiff: (entry: GitStatusEntry, staged: boolean) => void;
  copyPath: (entry: GitStatusEntry) => void;
}

export function changeRowActions(
  h: RowActionHandlers,
  entry: GitStatusEntry,
  group: ChangeGroupKind,
): RowAction[] {
  const acts: RowAction[] = [];
  if (group === "conflicts") {
    acts.push({ label: "标记为已解决", icon: "check", onClick: () => void h.resolve([entry.path]) });
  } else if (group === "staged") {
    acts.push({ label: "取消暂存", icon: "undo", onClick: () => void h.unstage([entry.path]) });
  } else {
    acts.push({ label: "暂存", icon: "plus", onClick: () => void h.stage([entry.path]) });
    acts.push({
      label: entry.untracked ? "丢弃文件" : "丢弃变更",
      icon: "trash",
      danger: true,
      onClick: () => void h.discard(entry),
    });
  }
  acts.push({
    label: group === "staged" ? "查看暂存区差异" : "查看差异",
    icon: "eye",
    onClick: () => h.openDiff(entry, group === "staged"),
  });
  acts.push({ label: "复制路径", icon: "copy", onClick: () => h.copyPath(entry) });
  return acts;
}
