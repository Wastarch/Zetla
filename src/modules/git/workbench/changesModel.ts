// Git 工作台 · U1：Changes 纯逻辑（分类 / 过滤 / numstat / 提交草稿 / 构建产物建议）。
// 零运行时依赖（仅 type 与另一个纯模块），可经 node --experimental-strip-types 直接单测；
// 不碰 store / editor / @/ 别名（Node strip-types 下相对 import 必须带 .ts）。
import type { GitStatusEntry, GitStatusSnapshot } from "../../../types/git";
import { statusCode } from "./repoSummary.ts";

export type FileKind = "latex" | "bib" | "assets" | "config" | "build" | "other";

export const FILE_KINDS: readonly FileKind[] = ["latex", "bib", "assets", "config", "build", "other"];

export const FILE_KIND_LABEL: Record<FileKind, string> = {
  latex: "LaTeX",
  bib: "BibTeX",
  assets: "图片与绘图",
  config: "配置",
  build: "构建产物",
  other: "其他",
};

export type ChangeStatusFilter = "all" | "staged" | "changes" | "conflicts" | "untracked";
export const CHANGE_STATUS_FILTERS: readonly ChangeStatusFilter[] = [
  "all",
  "staged",
  "changes",
  "conflicts",
  "untracked",
];

export const CHANGE_STATUS_LABEL: Record<ChangeStatusFilter, string> = {
  all: "全部状态",
  staged: "已暂存",
  changes: "未暂存",
  conflicts: "冲突",
  untracked: "仅未跟踪",
};

export interface ChangeFilter {
  query: string;
  kind: FileKind | "all";
  status: ChangeStatusFilter;
}

export const DEFAULT_CHANGE_FILTER: ChangeFilter = {
  query: "",
  kind: "all",
  status: "all",
};

/** localStorage 里的脏值全部收敛为合法过滤态（手改 / 旧版本不崩溃） */
export function normalizeFilter(raw: unknown): ChangeFilter {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_CHANGE_FILTER };
  const obj = raw as Record<string, unknown>;
  const query = typeof obj.query === "string" ? obj.query.slice(0, 300) : "";
  const kind =
    typeof obj.kind === "string" && (FILE_KINDS as readonly string[]).includes(obj.kind)
      ? (obj.kind as FileKind)
      : "all";
  const status =
    typeof obj.status === "string" &&
    (CHANGE_STATUS_FILTERS as readonly string[]).includes(obj.status)
      ? (obj.status as ChangeStatusFilter)
      : "all";
  return { query, kind, status };
}

export function filterActive(filter: ChangeFilter): boolean {
  return !!filter.query.trim() || filter.kind !== "all" || filter.status !== "all";
}

// ── 文件分类与构建产物 ────────────────────────────────────────

const BUILD_EXTS = new Set([
  "aux",
  "log",
  "out",
  "toc",
  "fls",
  "fdb_latexmk",
  "synctex.gz",
]);
const LATEX_EXTS = new Set(["tex", "ltx", "cls", "sty", "dtx", "ins"]);
const ASSET_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "svg",
  "pdf",
  "eps",
  "tikz",
  "pgf",
  "asy",
]);
const CONFIG_EXTS = new Set([
  "json",
  "toml",
  "yaml",
  "yml",
  "ini",
  "cfg",
  "conf",
  "gitignore",
  "gitattributes",
  "editorconfig",
]);

function normPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name.endsWith(".synctex.gz")) return "synctex.gz";
  if (name.startsWith(".") && !name.slice(1).includes(".")) return name.slice(1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1);
}

/** 构建产物口径与方案 §4.2 一致：build/** 或 LaTeX 中间文件扩展名 */
export function isBuildArtifact(path: string): boolean {
  const p = normPath(path).toLowerCase();
  if (p === "build" || p.startsWith("build/")) return true;
  return BUILD_EXTS.has(extensionOf(p));
}

export function classifyFile(path: string): FileKind {
  const p = normPath(path).toLowerCase();
  if (isBuildArtifact(p)) return "build";
  const ext = extensionOf(p);
  if (LATEX_EXTS.has(ext)) return "latex";
  if (ext === "bib") return "bib";
  if (ASSET_EXTS.has(ext)) return "assets";
  if (CONFIG_EXTS.has(ext)) return "config";
  return "other";
}

/**
 * 从一组未跟踪路径生成 .gitignore 建议行；只产出后端白名单允许的 `build/` 与 `*.ext`。
 * 绝不把任意路径原文塞进 .gitignore（既防误忽略，也防注入）。
 */
export function gitignoreSuggestions(paths: string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    const p = normPath(path).toLowerCase();
    if (p === "build" || p.startsWith("build/")) {
      out.add("build/");
      continue;
    }
    const ext = extensionOf(p);
    if (BUILD_EXTS.has(ext)) out.add(`*.${ext}`);
  }
  return [...out].sort((a, b) => (a === "build/" ? -1 : b === "build/" ? 1 : a.localeCompare(b)));
}

// ── numstat ────────────────────────────────────────────────────

export interface NumstatRow {
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

export interface NumstatRecord extends NumstatRow {
  path: string;
}

export interface NumstatMaps {
  staged: Record<string, NumstatRow>;
  worktree: Record<string, NumstatRow>;
}

/** `git diff --numstat -z --no-renames` 原文 → 记录（二进制 -/- → null） */
export function parseNumstat(raw: string): NumstatRecord[] {
  const out: NumstatRecord[] = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const parts = record.split("\t");
    if (parts.length < 3) continue;
    const [added, deleted, ...pathParts] = parts;
    const path = pathParts.join("\t");
    if (!path) continue;
    const binary = added === "-" || deleted === "-";
    out.push({
      path: normPath(path),
      added: binary || !/^\d+$/.test(added) ? null : Number(added),
      deleted: binary || !/^\d+$/.test(deleted) ? null : Number(deleted),
      binary,
    });
  }
  return out;
}

export function numstatMaps(stagedRaw: string, worktreeRaw: string): NumstatMaps {
  const toMap = (raw: string): Record<string, NumstatRow> => {
    const map: Record<string, NumstatRow> = {};
    for (const row of parseNumstat(raw)) {
      map[row.path] = { added: row.added, deleted: row.deleted, binary: row.binary };
    }
    return map;
  };
  return { staged: toMap(stagedRaw), worktree: toMap(worktreeRaw) };
}

/** 同一文件可同时出现在暂存与工作区两侧，按视角取对应一侧；重命名回退 oldPath */
export function numstatFor(
  maps: NumstatMaps | null | undefined,
  entry: GitStatusEntry,
  staged: boolean,
): NumstatRow | null {
  if (!maps) return null;
  const map = staged ? maps.staged : maps.worktree;
  return map[normPath(entry.path)] ?? (entry.oldPath ? map[normPath(entry.oldPath)] : null) ?? null;
}

/** 行内统计文案：二进制显示 bin，无记录显示空串 */
export function formatNumstat(row: NumstatRow | null): string {
  if (!row) return "";
  if (row.binary) return "bin";
  return `+${row.added ?? 0} −${row.deleted ?? 0}`;
}

export interface NumstatSum {
  added: number;
  deleted: number;
}

/** 二进制行不计入增删（方案 U1 验收第 5 条） */
export function sumNumstat(rows: NumstatRow[]): NumstatSum {
  let added = 0;
  let deleted = 0;
  for (const row of rows) {
    if (row.binary) continue;
    added += row.added ?? 0;
    deleted += row.deleted ?? 0;
  }
  return { added, deleted };
}

export function stagedNumstatSum(
  staged: GitStatusEntry[],
  maps: NumstatMaps | null | undefined,
): NumstatSum {
  const rows: NumstatRow[] = [];
  for (const entry of staged) {
    const row = numstatFor(maps, entry, true);
    if (row) rows.push(row);
  }
  return sumNumstat(rows);
}

// ── 过滤 / 文案 ────────────────────────────────────────────────

type SnapshotGroups = Pick<GitStatusSnapshot, "staged" | "changes" | "conflicts" | "untracked">;
export type FilteredGroups = SnapshotGroups;

/** 按状态分组过滤 + 路径搜索（大小写不敏感）+ 文件类型过滤 */
export function filterGroups(snapshot: SnapshotGroups, filter: ChangeFilter): FilteredGroups {
  const q = filter.query.trim().toLowerCase();
  const matches = (entry: GitStatusEntry): boolean => {
    if (filter.kind !== "all" && classifyFile(entry.path) !== filter.kind) return false;
    if (
      q &&
      !`${entry.path}\n${entry.oldPath ?? ""}`.toLowerCase().includes(q)
    )
      return false;
    return true;
  };
  const pick = (rows: GitStatusEntry[]): GitStatusEntry[] =>
    filter.status === "all" || filter.status === "staged"
      ? rows.filter(matches)
      : [];
  const pickOnly = (rows: GitStatusEntry[], status: ChangeStatusFilter): GitStatusEntry[] =>
    filter.status === "all" || filter.status === status ? rows.filter(matches) : [];
  return {
    staged: pick(snapshot.staged),
    changes: pickOnly(snapshot.changes, "changes"),
    conflicts: pickOnly(snapshot.conflicts, "conflicts"),
    untracked: pickOnly(snapshot.untracked, "untracked"),
  };
}

/** 窄栏路径中间省略；完整路径仍在 title / 右键菜单里 */
export function middleEllipsis(path: string, max = 40): string {
  if (max < 6 || path.length <= max) return path;
  const head = Math.ceil(max * 0.4);
  const tail = max - head - 1;
  return `${path.slice(0, head)}…${path.slice(-tail)}`;
}

/** 重命名行：`new ← old` */
export function renameLabel(entry: GitStatusEntry): string {
  return entry.oldPath ? `${entry.path} ← ${entry.oldPath}` : entry.path;
}

/** 已暂存文件数 + 增删合计（二进制不计） */
export function commitSummaryText(stagedCount: number, sum: NumstatSum): string {
  const base = `已暂存 ${stagedCount} 个文件`;
  return sum.added === 0 && sum.deleted === 0 ? base : `${base} · +${sum.added} −${sum.deleted}`;
}

/** 未暂存改动警示（不阻止提交；冲突由提交抽屉单独禁用） */
export function unstagedWarning(changes: number, untracked: number): string | null {
  const n = changes + untracked;
  return n > 0 ? `另有 ${n} 个未暂存改动不会进入本次提交` : null;
}

/** 规则式提交说明草稿：不接 AI，不造假入口（方案 D7） */
export function commitDraft(staged: GitStatusEntry[], maps: NumstatMaps | null | undefined): string {
  if (staged.length === 0) return "";
  const first = staged[0].path;
  const head =
    staged.length === 1
      ? `更新 ${first}`
      : `更新 ${middleEllipsis(first, 32)} 等 ${staged.length} 个文件`;
  const limit = 8;
  const lines = staged.slice(0, limit).map((entry) => {
    const stat = formatNumstat(numstatFor(maps, entry, true));
    return `- ${statusCode(entry)} ${entry.path}${stat ? ` (${stat})` : ""}`;
  });
  if (staged.length > limit) lines.push(`- … 其余 ${staged.length - limit} 个文件`);
  return `${head}\n\n${lines.join("\n")}`;
}

/** subject 超过 72 字符只软提示，不拦截（保持 git 原样提交） */
export function subjectTooLong(message: string): boolean {
  const firstLine = message.split("\n", 1)[0] ?? "";
  return firstLine.length > 72;
}
