// Git 工作台 · U2/U2b：Graph 搜索 / 引用树 / 提交详情动作可用性（纯函数）。
// 唯一运行时 import 是同为纯函数的 commitDiffModel（PDF 文件判定），无 store/IPC 依赖，
// 可直接经 node --experimental-strip-types 单测。
// 本模块不碰 IPC、不写 localStorage：那部分留在 GitGraphTab / CommitDetails。
import { pickCommitPdfFile } from "../../../diff/commitDiffModel.ts";
import type { GitCommitDetail, GitLogEntry } from "../../../types/git";
import type { GitRefItem } from "../refModel.ts";

/** 搜索只作用于「已加载页」，绝不触发额外 git 进程；total 是加载进来的总条数，用于提示。 */
export interface GraphSearchResult {
  entries: GitLogEntry[];
  total: number;
  /** 是否有过滤词（UI 用它在空态区分「无提交」与「无匹配」） */
  active: boolean;
}

export function searchLoadedCommits(entries: GitLogEntry[], query: string): GraphSearchResult {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return { entries, total: entries.length, active: false };
  return {
    entries: entries.filter((e) =>
      e.subject.toLocaleLowerCase().includes(q) ||
      e.author.toLocaleLowerCase().includes(q) ||
      e.oid.toLocaleLowerCase().includes(q) ||
      e.oid.slice(0, 7).toLocaleLowerCase().includes(q),
    ),
    total: entries.length,
    active: true,
  };
}

/** 左 rail 引用树分组：本地分支 → 标签 → 远程分支（远程关闭时不出现该组）。 */
export interface RefRailGroup {
  key: "branch" | "tag" | "remote";
  label: string;
  items: GitRefItem[];
}

export function groupRefsForRail(refs: GitRefItem[], showRemote: boolean): RefRailGroup[] {
  const by = (kind: GitRefItem["kind"]) =>
    refs
      .filter((r) => r.kind === kind)
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const groups: RefRailGroup[] = [
    { key: "branch", label: "本地分支", items: by("branch") },
    { key: "tag", label: "标签", items: by("tag") },
  ];
  if (showRemote) groups.push({ key: "remote", label: "远程分支", items: by("remote") });
  return groups;
}

/** 键盘 ↑/↓ 的选中下标：边界钳住不回绕；-1 表示未选中。 */
export function moveSelection(current: number, delta: number, length: number): number {
  if (length <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : -1;
  return Math.max(0, Math.min(length - 1, current + delta));
}

/** 相对时间：右栏详情的作者时间辅助文案（绝对时间另行展示，不省略时区）。 */
export function relativeTime(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, Math.floor((now - ts * 1000) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)} 天前`;
  if (diff < 31536000) return `${Math.floor(diff / 2592000)} 个月前`;
  return `${Math.floor(diff / 31536000)} 年前`;
}

export interface CommitActionAvailability {
  /** 查看源码 Diff（默认首文件） */
  sourceDiff: boolean;
  /** 查看 PDF Diff：提交里有可编译的 TeX 文件即可（U2b） */
  pdfDiff: boolean;
  branch: boolean;
  revert: boolean;
  copyOid: boolean;
}

export function commitActionsAvailable(
  detail: GitCommitDetail | null | undefined,
  busy: boolean,
): CommitActionAvailability {
  const ready = !!detail && !busy;
  return {
    sourceDiff: ready && detail.files.length > 0,
    pdfDiff: ready && pickCommitPdfFile(detail.files) !== null,
    branch: ready,
    revert: ready,
    copyOid: ready,
  };
}

/** Revert 二次确认文案：明确点出提交与不可逆的历史写入语义。 */
export function revertConfirm(oid: string, subject: string): {
  title: string;
  message: string;
  okLabel: string;
} {
  const short = oid.slice(0, 7);
  return {
    title: "撤销该提交",
    message: `将生成一条新提交来撤销 ${short}「${subject}」。\n工作区必须干净；若发生冲突会保留冲突文件等待手动处理。`,
    okLabel: "撤销提交",
  };
}

/** 建分支弹窗的提示：起点固定为当前选中的提交，不自动切换。 */
export function branchFromCommitHint(oid: string, subject: string): string {
  const safe = subject.length > 48 ? `${subject.slice(0, 48)}…` : subject;
  return `起点：${oid.slice(0, 7)}「${safe}」。创建后仍停留在当前分支。`;
}

/** 冲突错误文案：优先结构化冲突路径，其次 stderr 首行，最后 message。 */
export function conflictHint(err: {
  conflicts?: unknown;
  stderr?: unknown;
  message?: unknown;
} | null | undefined): string {
  if (!err) return "操作失败";
  const paths = Array.isArray(err.conflicts)
    ? err.conflicts.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  if (paths.length > 0) return `冲突文件：${paths.join("、")}`;
  if (typeof err.stderr === "string" && err.stderr.trim()) {
    return err.stderr.trim().split("\n")[0]!;
  }
  if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
  return "操作失败";
}

/** 父提交跳转标签：多父提交以逗号分隔，缺失时明确写「根提交」。 */
export function parentLabels(parents: string[]): string[] {
  if (parents.length === 0) return ["根提交（无父提交）"];
  return parents.map((p) => p.slice(0, 7));
}
