// Git 工作台 · U4：`git blame --line-porcelain` 解析（纯函数，零副作用）。
// 与 logModel.ts 同约定：相对 type import 不带 .ts，不 import store/editor，
// 可经 node --experimental-strip-types 直接单测。
//
// porcelain 输出结构：
//   <sha> <origLine> <finalLine> [<groupLines>]   ← 首次出现带完整元信息
//   author / author-mail / author-time / summary ...
//   \t<该行内容>
// 同一提交的后续行只重复首行（三字段）与内容行，元信息不重复 —— 解析器必须按
// `sha` 复用已见过的元信息，否则第二行起作者/时间会丢。

export interface BlameCommit {
  oid: string;
  author: string;
  email: string;
  /** Unix 秒（author-time） */
  time: number;
  summary: string;
}

export interface BlameLine {
  /** 文件内行号（final line，1 起） */
  line: number;
  oid: string;
  content: string;
  commit: BlameCommit;
}

/** 连续同一提交的行区间（着色/折叠用） */
export interface BlameGroup {
  oid: string;
  commit: BlameCommit;
  /** 起始行号（1 起） */
  start: number;
  /** 行数 */
  count: number;
}

const HEADER_RE = /^([0-9a-f]{7,40}) (\d+) (\d+)(?: (\d+))?$/;

function blankCommit(oid: string): BlameCommit {
  return { oid, author: "", email: "", time: 0, summary: "" };
}

/** 解析 porcelain 原文。无法识别的行（boundary / previous / filename / 空行）直接跳过。 */
export function parseBlame(raw: string): BlameLine[] {
  if (!raw.trim()) return [];
  const out: BlameLine[] = [];
  const seen = new Map<string, BlameCommit>();
  let current: { oid: string; line: number; commit: BlameCommit } | null = null;

  const commitFor = (oid: string): BlameCommit => {
    const hit = seen.get(oid);
    if (hit) return hit;
    const fresh = blankCommit(oid);
    seen.set(oid, fresh);
    return fresh;
  };

  for (const line of raw.split("\n")) {
    if (line.startsWith("\t")) {
      if (!current) continue;
      out.push({
        line: current.line,
        oid: current.oid,
        content: line.slice(1),
        commit: current.commit,
      });
      current = null;
      continue;
    }
    const head = HEADER_RE.exec(line);
    if (head) {
      const oid = head[1]!;
      current = { oid, line: Number(head[3]) || 0, commit: commitFor(oid) };
      continue;
    }
    if (!current) continue;
    // 元信息只对「本次解析中的第一次出现」有意义；后续行不会再吐，写了也覆盖不了已存对象
    const commit = current.commit;
    if (line.startsWith("author ")) commit.author = line.slice(7);
    else if (line.startsWith("author-mail ")) commit.email = line.slice(12).replace(/^<|>$/g, "");
    else if (line.startsWith("author-time ")) commit.time = Number(line.slice(12)) || 0;
    else if (line.startsWith("summary ")) commit.summary = line.slice(8);
  }
  return out;
}

/** 连续同提交的行合并成块；间隔出现（同一提交改了两段）算两块，便于着色。 */
export function groupBlame(lines: BlameLine[]): BlameGroup[] {
  const groups: BlameGroup[] = [];
  for (const item of lines) {
    const last = groups[groups.length - 1];
    if (last && last.oid === item.oid && last.start + last.count === item.line) {
      last.count += 1;
      continue;
    }
    groups.push({ oid: item.oid, commit: item.commit, start: item.line, count: 1 });
  }
  return groups;
}

/** 调色板桶数（与 zetla.css 的 .blame-tone-0..5 对齐） */
export const BLAME_TONES = 6;

/**
 * 按「首次出现顺序」给提交分配色号（同一提交恒定同色）。
 * 不用哈希：哈希在相邻两行撞色时会让块边界消失，顺序分配能保证相邻不同色（除非超过桶数）。
 */
export function assignBlameTones(lines: BlameLine[]): Map<string, number> {
  const tones = new Map<string, number>();
  for (const item of lines) {
    if (tones.has(item.oid)) continue;
    tones.set(item.oid, tones.size % BLAME_TONES);
  }
  return tones;
}

/** 行内色号类名（拼到 className 里；未知提交回落到 0 号色） */
export function blameToneClass(tones: Map<string, number>, oid: string): string {
  const i = tones.get(oid) ?? 0;
  return `blame-tone-${i}`;
}

export interface BlameStats {
  lines: number;
  commits: number;
  authors: number;
}

export function blameStats(lines: BlameLine[]): BlameStats {
  const commits = new Set<string>();
  const authors = new Set<string>();
  for (const item of lines) {
    commits.add(item.oid);
    if (item.commit.author) authors.add(item.commit.author);
  }
  return { lines: lines.length, commits: commits.size, authors: authors.size };
}

/** 某行的提交（找不到返回 null；行号越界/空文件） */
export function blameCommitAt(lines: BlameLine[], line: number): BlameCommit | null {
  return lines.find((l) => l.line === line)?.commit ?? null;
}

/** 短哈希（7 位，与 Graph / 提交详情同口径） */
export function shortOid(oid: string): string {
  return oid.slice(0, 7);
}
