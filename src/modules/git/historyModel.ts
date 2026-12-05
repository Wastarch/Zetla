// Git 工作台 · U4：文件历史页的纯逻辑（分页合并、标题/空态文案、恢复版本确认语）。
// 零运行时 import；单测见 scripts/git-u4.test.ts。
import type { GitLogEntry } from "../../types/git";

/** 每页提交数（与 Graph 的 200 区分：单文件历史通常更短，50 条一页够用且渲染轻） */
export const HISTORY_PAGE_SIZE = 50;

export type HistoryMode = "log" | "blame";

export const HISTORY_MODES: ReadonlyArray<{ id: HistoryMode; label: string; title: string }> = [
  { id: "log", label: "提交历史", title: "该文件的提交历史（含改名前的提交）" },
  { id: "blame", label: "Blame", title: "逐行归属（只读）" },
];

/** 追加分页：按 oid 去重并保持既有顺序（--follow 分页边界可能重复吐出同一条） */
export function mergeHistory(existing: GitLogEntry[], page: GitLogEntry[]): GitLogEntry[] {
  if (page.length === 0) return existing.slice();
  const seen = new Set(existing.map((e) => e.oid));
  const out = existing.slice();
  for (const entry of page) {
    if (seen.has(entry.oid)) continue;
    seen.add(entry.oid);
    out.push(entry);
  }
  return out;
}

/** 路径的文件名部分（同时接受 / 与 \） */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** 路径的目录部分（根目录文件返回 null） */
export function dirName(path: string): string | null {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i > 0 ? norm.slice(0, i) : null;
}

export function historyTitle(path: string | null): string {
  return path ? `文件历史 · ${baseName(path)}` : "文件历史";
}

/** 空态文案：区分「没选文件」「项目不是仓库」「文件没有提交」三种，不混成一句 */
export function historyEmptyHint(hasTarget: boolean, hasRepo: boolean, loading: boolean): string {
  if (!hasTarget) {
    return "在项目树或标签页上右键文件，选择「查看文件历史」后这里显示该文件的提交记录。";
  }
  if (loading) return "正在读取提交历史…";
  if (!hasRepo) return "当前项目不是 Git 仓库（或未检测到 Git），无法查看文件历史。";
  return "该文件还没有提交记录：它可能是新增未提交的文件，或路径从未进入版本库。";
}

/** 恢复版本的二次确认文案（明确会覆盖工作区、未保存改动会丢） */
export function restoreConfirmText(
  path: string,
  oid: string,
  author: string,
  timestamp: number,
): string {
  const when = timestamp > 0 ? new Date(timestamp * 1000).toLocaleString("zh-CN", { hour12: false }) : "时间未知";
  const who = author || "未知作者";
  return [
    `将 ${baseName(path)} 恢复为提交 ${oid.slice(0, 7)} 的版本。`,
    `该提交：${who} · ${when}`,
    "",
    "工作区中该文件的当前内容会被覆盖（包括未保存的改动），已暂存的版本不受影响。",
  ].join("\n");
}

/** 字节数文案（Blame 阈值提示 / 预览头部共用） */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** Blame 大文件提示（只在 tooLarge 时用） */
export function blameTooLargeHint(size: number): string {
  return `文件约 ${formatBytes(size)}，逐行归属需要遍历全部历史，可能较慢。`;
}

/** 历史条目在该文件上的增删（showCommit 的 files 里找同路径；没有则该提交没改这个文件） */
export function historyFileStat(
  files: Array<{ path: string; added?: number | null; deleted?: number | null; binary?: boolean }>,
  path: string,
): { added: number | null; deleted: number | null; binary: boolean } | null {
  const hit = files.find((f) => f.path === path) ?? null;
  if (!hit) return null;
  return {
    added: hit.binary ? null : (hit.added ?? null),
    deleted: hit.binary ? null : (hit.deleted ?? null),
    binary: Boolean(hit.binary),
  };
}

/** 绝对路径 → 相对项目根（正斜杠）；不在项目内返回 null；等于根返回空串 */
export function relativeToRoot(root: string, abs: string): string | null {
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = abs.replace(/\\/g, "/");
  if (a === r) return "";
  return a.startsWith(`${r}/`) ? a.slice(r.length + 1) : null;
}
