// Git 工作台 · U0：仓库状态摘要纯函数。
// 零运行时 import（仅 type），可经 node --experimental-strip-types 直接单测，不碰 store/editor/@。
import type { GitBranchInfo, GitStatusEntry, GitStatusSnapshot } from "../../../types/git";

/** 变更分组计数（侧栏节头 / 总览页 / 状态栏共用） */
export interface ChangeCounts {
  staged: number;
  changes: number;
  conflicts: number;
  untracked: number;
  total: number;
}

type SnapshotLike = Pick<GitStatusSnapshot, "staged" | "changes" | "conflicts" | "untracked">;

export function changeCounts(snapshot: SnapshotLike | null | undefined): ChangeCounts {
  const staged = snapshot?.staged.length ?? 0;
  const changes = snapshot?.changes.length ?? 0;
  const conflicts = snapshot?.conflicts.length ?? 0;
  const untracked = snapshot?.untracked.length ?? 0;
  return { staged, changes, conflicts, untracked, total: staged + changes + conflicts + untracked };
}

/** 文件行右侧的单字符状态码（沿用 G1 口径：未跟踪 U / 冲突 XY / 优先索引位） */
export function statusCode(entry: GitStatusEntry): string {
  if (entry.untracked) return "U";
  if (entry.conflict) return `${entry.index}${entry.worktree}`;
  return entry.index !== "." ? entry.index : entry.worktree;
}

/** 分支名文案（detached 时给出短哈希） */
export function branchLabel(info: Pick<GitBranchInfo, "branch" | "detached" | "oid">): string {
  if (info.detached) return info.oid ? `HEAD@${info.oid.slice(0, 7)}` : "分离 HEAD";
  return info.branch ?? "未知分支";
}

/**
 * 同步状态文案（仓库头第 2 行 / Remotes 页顶部共用）：
 * 分离 HEAD → 「分离 HEAD」；无上游 → 「未设置上游」；有差异 → 「↑N ↓M」；否则「已同步」。
 */
export function syncLabel(
  info: Pick<GitBranchInfo, "detached" | "upstream" | "ahead" | "behind">,
): string {
  if (info.detached) return "分离 HEAD";
  if (!info.upstream) return "未设置上游";
  if (info.ahead === 0 && info.behind === 0) return "已同步";
  return `↑${info.ahead} ↓${info.behind}`;
}

/** 变更摘要一行文案（总览页 / 提交抽屉摘要共用） */
export function changeSummaryText(counts: ChangeCounts): string {
  if (counts.total === 0) return "工作区干净，没有待提交的变更";
  const parts: string[] = [];
  if (counts.conflicts > 0) parts.push(`冲突 ${counts.conflicts}`);
  if (counts.staged > 0) parts.push(`已暂存 ${counts.staged}`);
  if (counts.changes > 0) parts.push(`未暂存 ${counts.changes}`);
  if (counts.untracked > 0) parts.push(`未跟踪 ${counts.untracked}`);
  return parts.join(" · ");
}
