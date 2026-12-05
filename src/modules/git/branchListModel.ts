// Git 客户端集成 · U3：分支富列表解析 / 分组 / 动作可用性（纯函数）。
// 输入 `git for-each-ref` 原文（RS 记录、NUL 字段），零 store/IPC 依赖，可 Node 单测。
import type { GitBranchListRaw } from "../../types/git";
import { relativeTime } from "./workbench/commitActionModel.ts";

export interface GitBranchTrack {
  ahead: number;
  behind: number;
  /** upstream 被删除（`[gone]`） */
  gone: boolean;
}

/** 一条本地/远程分支（视图模型） */
export interface GitBranchRow {
  /** refname:short：本地 main / 远程 origin/main */
  name: string;
  /** 完整 ref：refs/heads/main / refs/remotes/origin/main */
  fullRef: string;
  oid: string;
  current: boolean;
  remote: boolean;
  upstream: string | null;
  track: GitBranchTrack | null;
  /** Unix 秒 */
  timestamp: number;
  subject: string;
}

/**
 * 解析 `%(upstream:track)`：
 * 空串（无 upstream 或完全同步）/ `[ahead 1]` / `[behind 2]` / `[ahead 1, behind 2]` / `[gone]`。
 */
export function parseTrack(raw: string): GitBranchTrack | null {
  const text = raw.trim();
  if (!text || text === "[]") return null;
  if (text.includes("gone")) return { ahead: 0, behind: 0, gone: true };
  const ahead = Number(/ahead\s+(\d+)/.exec(text)?.[1] ?? 0) || 0;
  const behind = Number(/behind\s+(\d+)/.exec(text)?.[1] ?? 0) || 0;
  if (ahead === 0 && behind === 0) return null;
  return { ahead, behind, gone: false };
}

function toInt(raw: string | undefined): number {
  const n = Number(raw ?? "0");
  return Number.isFinite(n) ? n : 0;
}

/**
 * 解析 git_branch_list 原文。
 * 记录末尾是 `%x1e\n`，下一条开头带换行；只去掉换行，不能 trimmed 掉 HEAD 字段的
 * 空格（非当前分支的 `%(HEAD)` 就是一个空格）。
 */
export function parseBranchList(raw: string): GitBranchRow[] {
  if (!raw.trim()) return [];
  const out: GitBranchRow[] = [];
  for (const chunk of raw.split("\x1e")) {
    const record = chunk.replace(/^[\r\n]+/, "");
    if (!record.trim()) continue;
    const [head, name, fullRef, oid, upstream, track, timestamp, subject, symref] =
      record.split("\0");
    if (!fullRef || !name) continue;
    // refs/remotes/<remote>/HEAD 是符号引用，不作为一行分支展示
    if (symref) continue;
    const remote = fullRef.startsWith("refs/remotes/");
    if (!remote && !fullRef.startsWith("refs/heads/")) continue;
    out.push({
      name,
      fullRef,
      oid: oid ?? "",
      current: (head ?? "").trim() === "*",
      remote,
      upstream: upstream?.trim() ? upstream.trim() : null,
      track: parseTrack(track ?? ""),
      timestamp: toInt(timestamp),
      subject: subject ?? "",
    });
  }
  return out;
}

export interface GitBranchGroups {
  local: GitBranchRow[];
  remote: GitBranchRow[];
  /** 本地分支里最近提交的前 N 条（右侧「最近使用」组） */
  recent: GitBranchRow[];
}

/** 分组：本地按「当前分支优先 + 最近提交」排序；远程按名字排序。 */
export function groupBranches(rows: GitBranchRow[], recentLimit = 5): GitBranchGroups {
  const local = rows
    .filter((r) => !r.remote)
    .sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      return b.timestamp - a.timestamp;
    });
  const remote = rows.filter((r) => r.remote).sort((a, b) => a.name.localeCompare(b.name));
  const recent = [...local].sort((a, b) => b.timestamp - a.timestamp).slice(0, recentLimit);
  return { local, remote, recent };
}

/** 远程分支所属远程名（origin/main → origin）；本地分支返回 null。 */
export function branchRemoteOf(row: GitBranchRow): string | null {
  if (!row.remote) return null;
  const i = row.name.indexOf("/");
  return i > 0 ? row.name.slice(0, i) : null;
}

/** 远程分支去掉 `<remote>/` 前缀后的名字；本地分支原样。 */
export function branchShortName(row: GitBranchRow): string {
  const remote = branchRemoteOf(row);
  return remote ? row.name.slice(remote.length + 1) : row.name;
}

export function branchTrackLabel(track: GitBranchTrack | null): string {
  if (!track) return "";
  if (track.gone) return "upstream 已删除";
  const parts: string[] = [];
  if (track.ahead > 0) parts.push(`↑${track.ahead}`);
  if (track.behind > 0) parts.push(`↓${track.behind}`);
  return parts.join(" ");
}

export function branchTimeLabel(timestamp: number, now: number = Date.now()): string {
  return timestamp > 0 ? relativeTime(timestamp, now) : "—";
}

export interface BranchActionAvailability {
  checkout: boolean;
  merge: boolean;
  rebase: boolean;
  rename: boolean;
  /** 删除（当前分支 / 远程分支禁止） */
  delete: boolean;
  /** 从此处新建分支（本地/远程都可用） */
  createFrom: boolean;
  copy: boolean;
}

/** 行动作可用性：远程分支只允许「从此新建 / 复制」；当前分支禁止合并/变基/删除自身。 */
export function branchActionsAvailable(row: GitBranchRow): BranchActionAvailability {
  return {
    checkout: !row.remote && !row.current,
    merge: !row.remote && !row.current,
    rebase: !row.remote && !row.current,
    rename: !row.remote,
    delete: !row.remote && !row.current,
    createFrom: true,
    copy: true,
  };
}

/** 分支列表是否为空（空仓库 / 只有 detached HEAD） */
export function branchesEmpty(rows: GitBranchRow[]): boolean {
  return rows.length === 0;
}

export function parseBranchListRaw(raw: GitBranchListRaw): GitBranchRow[] {
  return parseBranchList(raw.raw);
}
