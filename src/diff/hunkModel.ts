// Diff 审阅 · 结构化 hunk 组装（纯逻辑，零运行时 import，Node strip-types 可直测）。
// 分工：Rust 只挑 `@@` 头行 + 按侧探测编码回读两侧全文（编码安全）；
// 本文件把「头行 + 两侧行数组」组装成 SourceHunk[] —— 行号/类型/id 全在这里，可单测。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §2 / §5。
import type { DiffLine, HunkRange, SourceHunk } from "../types/diff";

/**
 * 解析 `@@ -oldStart,oldCount +newStart,newCount @@`。
 * 容忍：省略 count（git 记为 1）、count 为 0（纯插入/纯删除的锚点）、尾部函数上下文。
 * 只认旧侧在前、新侧在后（git 固定顺序）；不合法返回 null。
 */
export function parseHunkHeader(line: string): HunkRange | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line.trim());
  if (!m) return null;
  const num = (raw: string | undefined, fallback: number) =>
    raw === undefined ? fallback : Number(raw);
  const oldStart = num(m[1], 0);
  const oldCount = num(m[2], 1);
  const newStart = num(m[3], 0);
  const newCount = num(m[4], 1);
  if (!Number.isFinite(oldStart) || !Number.isFinite(newStart)) return null;
  return { oldStart, oldCount, newStart, newCount };
}

/** 批量解析头行，跳过无法识别的行（保持 diff 中出现顺序） */
export function parseHunkRanges(headers: readonly string[]): HunkRange[] {
  const out: HunkRange[] = [];
  for (const header of headers) {
    const range = parseHunkHeader(header);
    if (range) out.push(range);
  }
  return out;
}

/** hunk id：`${file}:${oldStart}-${newStart}`（同一文件内唯一，UI 选中态/联动都用它） */
export function hunkId(file: string, range: HunkRange): string {
  return `${file}:${range.oldStart}-${range.newStart}`;
}

/** 类型判定：纯新增 / 纯删除 / 其余按修改（`--unified=0` 下没有上下文行参与） */
export function hunkKind(range: HunkRange): SourceHunk["kind"] {
  if (range.oldCount === 0 && range.newCount > 0) return "added";
  if (range.oldCount > 0 && range.newCount === 0) return "removed";
  return "modified";
}

/** 取第 index 行（1-based）文本；越界或该侧文本缺失返回 null（截断/超上限时只有行号） */
function lineAt(lines: readonly string[] | null, no: number): string | null {
  if (!lines || no < 1 || no > lines.length) return null;
  return lines[no - 1];
}

/**
 * 组装单个 hunk 的行：git 风格 —— 先列删除行（只有 oldNo），再列新增行（只有 newNo）。
 * `--unified=0` 不带上下文，故本函数当前不产出 kind:"context" 行（D1 折叠展开再补）。
 */
function buildLines(range: HunkRange, before: readonly string[] | null, after: readonly string[] | null): DiffLine[] {
  const lines: DiffLine[] = [];
  for (let i = 0; i < range.oldCount; i++) {
    const no = range.oldStart + i;
    lines.push({ kind: "removed", oldNo: no, newNo: null, oldText: lineAt(before, no), newText: null });
  }
  for (let i = 0; i < range.newCount; i++) {
    const no = range.newStart + i;
    lines.push({ kind: "added", oldNo: null, newNo: no, oldText: null, newText: lineAt(after, no) });
  }
  return lines;
}

/**
 * 头行范围 + 两侧全文 → SourceHunk[]。
 * 旧侧 count 为 0 时 oldStart 是「插入点前一行」（git 记为 0 或 N），区间退化为空区间。
 */
export function buildHunks(
  file: string,
  ranges: readonly HunkRange[],
  before: readonly string[] | null,
  after: readonly string[] | null,
): SourceHunk[] {
  return ranges.map((range) => ({
    id: hunkId(file, range),
    file,
    oldRange: [range.oldStart, range.oldCount],
    newRange: [range.newStart, range.newCount],
    kind: hunkKind(range),
    lines: buildLines(range, before, after),
  }));
}

/** 行号范围 → 供 Synctex 批量查询的 1-based 闭区间；count=0 时返回 null（无有效行） */
export function hunkSpan(range: HunkRange): { old: [number, number] | null; next: [number, number] | null } {
  const span = (start: number, count: number): [number, number] | null =>
    count > 0 ? [start, start + count - 1] : null;
  return { old: span(range.oldStart, range.oldCount), next: span(range.newStart, range.newCount) };
}

/**
 * 文本 → 行数组（LF 口径）：CRLF 归一、去行尾孤立 `\r`、末尾换行不产生空行。
 * 与 Rust 侧 `str::lines()` 及 git 行号口径一致 —— 未跟踪文件走 read_file 时用它切行。
 */
export function splitTextLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** 未跟踪文件：git diff 无输出，整文件按一个新增 hunk 处理（行号从 1 起） */
export function addedFileHunks(file: string, lines: readonly string[]): SourceHunk[] {
  if (lines.length === 0) return [];
  const range: HunkRange = { oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length };
  return buildHunks(file, [range], [], lines);
}

/** 统计各类型 hunk 数量（D1 头部摘要「3 处修改 / 1 处新增」用） */
export function countHunks(hunks: readonly SourceHunk[]): { added: number; removed: number; modified: number } {
  const out = { added: 0, removed: 0, modified: 0 };
  for (const h of hunks) out[h.kind] += 1;
  return out;
}

/** 逐行增删计数 + hunk 数（D1 工具栏摘要「3 处改动 · +8 −2」） */
export function summarizeHunks(hunks: readonly SourceHunk[]): {
  hunks: number;
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "added") added += 1;
      else if (line.kind === "removed") removed += 1;
    }
  }
  return { hunks: hunks.length, added, removed };
}

/**
 * hunk.id → 该 hunk 首行在「所有 hunk 行首尾相接」数组里的下标。
 * 折叠只影响渲染，不能影响这个映射：否则收起第一个 hunk 后，后续 hunk 的语法着色会整体错位。
 */
export function hunkLineOffsets(hunks: readonly SourceHunk[]): Map<string, number> {
  const offsets = new Map<string, number>();
  let at = 0;
  for (const hunk of hunks) {
    offsets.set(hunk.id, at);
    at += hunk.lines.length;
  }
  return offsets;
}

/** 该 hunk 在列表里的位置（0-based）；不在列表里返回 -1（供卡头「2 / 5」） */
export function hunkIndex(hunks: readonly SourceHunk[], id: string | null): number {
  if (!id) return -1;
  return hunks.findIndex((h) => h.id === id);
}

/**
 * 上一处 / 下一处改动。
 * - 未选中时：`dir > 0` 取第一处，否则取最后一处（卡头按钮在两端的禁用判据也要一致）；
 * - 已在两端：返回 null（按钮置灰，不循环）。
 */
export function neighborHunkId(
  hunks: readonly SourceHunk[],
  currentId: string | null,
  dir: -1 | 1,
): string | null {
  if (hunks.length === 0) return null;
  const at = hunkIndex(hunks, currentId);
  if (at < 0) return dir > 0 ? hunks[0].id : hunks[hunks.length - 1].id;
  const next = at + dir;
  if (next < 0 || next >= hunks.length) return null;
  return hunks[next].id;
}
