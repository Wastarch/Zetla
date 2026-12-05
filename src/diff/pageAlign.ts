// Diff 审阅 · D5 页指纹对齐（纯逻辑，Node strip-types 可直测）。
// 为什么需要：两侧页码不能假设相等。插一段话可能把后面所有内容整体推到下一页，
// 这时「before 第 3 页 vs after 第 3 页」根本不是同一页 —— 词级比对会把整页都判成改动，
// 裁剪图与高亮也全错位。做法是先给每页算一个词序列指纹，用 LCS 找出两侧「同一页」，
// 剩下对不上的页（正是被改动的那几页）按顺序配对，多出来的页视为插入/删除。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §6 / §9（D5 切片）。
import type { WordBox } from "./wordDiffModel.ts";

/** 一对页：两侧页码（1-based）；null = 该侧没有对应页（插入页/删除页） */
export interface PagePair {
  beforePage: number | null;
  afterPage: number | null;
}

/** 两侧都存在的页对（词级比对只在这上面做） */
export interface AlignedPagePair {
  beforePage: number;
  afterPage: number;
}

/** 空白页的指纹（两页都空 → 互为同一页，对齐时按顺序吃掉） */
export const EMPTY_PAGE_FP = "empty";

/**
 * 页指纹：该页所有词（归一化后）按顺序喂 FNV-1a 32 位。
 * 不用密码学 hash：只要「同页稳定、异页几乎不撞」；一页几百词，FNV 比 SHA-256 快一个量级。
 * 空页给固定标记：空页之间天然等价，不该因为「没有词」被当成「无法对齐」。
 */
export function pageFingerprint(words: readonly WordBox[]): string {
  let h = 0x811c9dc5;
  let any = false;
  for (const w of words) {
    const key = w.text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    if (!key) continue;
    any = true;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    // 词分隔：不加的话 "ab"+"c" 与 "a"+"bc" 会撞
    h ^= 0x20;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return any ? h.toString(16).padStart(8, "0") : EMPTY_PAGE_FP;
}

/**
 * 两侧页指纹序列 → 页对齐。
 *
 * 两步：
 * 1. 对指纹序列做 LCS，得到「内容完全一致」的页对（这些页一定没被改）；
 * 2. 相邻匹配之间的空档按顺序配对 —— 改动过的页指纹必然不同，会落在空档里；
 *    空档两侧页数不等时，多出来的一侧记为插入页或删除页（另一侧为 null）。
 *
 * 页数量级（几十到几百）下 O(n·m) 的 DP 完全够用，不需要更复杂的算法。
 */
export function alignPages(before: readonly string[], after: readonly string[]): PagePair[] {
  const n = before.length;
  const m = after.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return range(m).map((j) => ({ beforePage: null, afterPage: j + 1 }));
  if (m === 0) return range(n).map((i) => ({ beforePage: i + 1, afterPage: null }));

  const matches = lcsMatches(before, after);
  const pairs: PagePair[] = [];
  let bi = 0;
  let ai = 0;
  const flushGap = (bEnd: number, aEnd: number) => {
    const beforeCount = bEnd - bi;
    const afterCount = aEnd - ai;
    const both = Math.min(beforeCount, afterCount);
    for (let t = 0; t < both; t++) {
      pairs.push({ beforePage: bi + t + 1, afterPage: ai + t + 1 });
    }
    for (let t = both; t < beforeCount; t++) {
      pairs.push({ beforePage: bi + t + 1, afterPage: null });
    }
    for (let t = both; t < afterCount; t++) {
      pairs.push({ beforePage: null, afterPage: ai + t + 1 });
    }
    bi = bEnd;
    ai = aEnd;
  };
  for (const hit of matches) {
    flushGap(hit.before, hit.after);
    pairs.push({ beforePage: hit.before + 1, afterPage: hit.after + 1 });
    bi = hit.before + 1;
    ai = hit.after + 1;
  }
  flushGap(n, m);
  return pairs;
}

interface IndexPair {
  before: number;
  after: number;
}

/** 指纹序列的 LCS 匹配（0-based 下标对，按出现顺序） */
function lcsMatches(a: readonly string[], b: readonly string[]): IndexPair[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  const w = m + 1;
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度；从后往前填，回溯即可
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[i] === b[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out: IndexPair[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ before: i, after: j });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

/**
 * 只挑「两侧都在、且至少一侧被锚点提到」的页对 —— 词级比对没必要跑整本。
 * beforePages / afterPages 是两侧锚点落在的页码集合。
 */
export function relevantPairs(
  align: readonly PagePair[],
  beforePages: ReadonlySet<number>,
  afterPages: ReadonlySet<number>,
): AlignedPagePair[] {
  const out: AlignedPagePair[] = [];
  for (const pair of align) {
    if (pair.beforePage === null || pair.afterPage === null) continue;
    if (beforePages.has(pair.beforePage) || afterPages.has(pair.afterPage)) {
      out.push({ beforePage: pair.beforePage, afterPage: pair.afterPage });
    }
  }
  return out;
}

/** 某一侧的页码 → 它所在的对（另一侧页码可能不同；找不到 / 该侧是插入页时返回 null） */
export function pairForPage(
  align: readonly PagePair[],
  side: "before" | "after",
  page: number,
): PagePair | null {
  for (const pair of align) {
    if ((side === "before" ? pair.beforePage : pair.afterPage) === page) return pair;
  }
  return null;
}

/**
 * 按页码恒等对齐（超长文档不做整本取词时的退化路径）。
 * 两侧页数不等时，多出来的页记为插入/删除（另一侧 null）。
 */
export function identityPairs(beforeCount: number, afterCount: number): PagePair[] {
  const out: PagePair[] = [];
  const both = Math.min(beforeCount, afterCount);
  for (let i = 0; i < both; i++) out.push({ beforePage: i + 1, afterPage: i + 1 });
  for (let i = both; i < beforeCount; i++) out.push({ beforePage: i + 1, afterPage: null });
  for (let i = both; i < afterCount; i++) out.push({ beforePage: null, afterPage: i + 1 });
  return out;
}

function range(n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(i);
  return out;
}

// ── D6：按词包相似度做页对页对齐（替代只有「完全相同页」才配对的指纹 LCS） ──

interface PageBag {
  counts: Map<string, number>;
  size: number;
}

function bagOf(words: readonly string[]): PageBag {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { counts, size: words.length };
}

/** Papilot 口径：两页共有词占两页词数的比例；两页都空算 1，一空一非空算 0 */
function bagSimilarity(a: PageBag, b: PageBag): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const [word, count] of a.counts) shared += Math.min(count, b.counts.get(word) ?? 0);
  return (2 * shared) / (a.size + b.size);
}

const PAGE_GAP = 0.4;

/**
 * 页对页全局对齐：Needleman–Wunsch，对角相似度用词包重合度，缺口罚 0.4。
 * 改过的页不再因为指纹不同被硬塞进空档，插页/删页在缺口感官上左右并排留空。
 */
export function alignPageBags(
  before: readonly (readonly string[])[],
  after: readonly (readonly string[])[],
): PagePair[] {
  const n = before.length;
  const m = after.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return range(m).map((j) => ({ beforePage: null, afterPage: j + 1 }));
  if (m === 0) return range(n).map((i) => ({ beforePage: i + 1, afterPage: null }));

  const old = before.map(bagOf);
  const next = after.map(bagOf);
  const width = m + 1;
  const sims = new Float64Array(n * m).fill(Number.NaN);
  const similar = (i: number, j: number): number => {
    const key = i * m + j;
    const hit = sims[key]!;
    if (!Number.isNaN(hit)) return hit;
    const value = bagSimilarity(old[i]!, next[j]!);
    sims[key] = value;
    return value;
  };
  const score = new Float64Array((n + 1) * width).fill(-Infinity);
  score[0] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i === 0 && j === 0) continue;
      const diagonal = i > 0 && j > 0 ? score[(i - 1) * width + j - 1]! + similar(i - 1, j - 1) : -Infinity;
      const up = i > 0 ? score[(i - 1) * width + j]! - PAGE_GAP : -Infinity;
      const left = j > 0 ? score[i * width + j - 1]! - PAGE_GAP : -Infinity;
      score[i * width + j] = Math.max(diagonal, up, left);
    }
  }
  const rows: PagePair[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const current = score[i * width + j]!;
    if (i > 0 && j > 0 && current === score[(i - 1) * width + j - 1]! + similar(i - 1, j - 1)) {
      rows.push({ beforePage: i, afterPage: j });
      i -= 1;
      j -= 1;
    } else if (i > 0 && (j === 0 || current === score[(i - 1) * width + j]! - PAGE_GAP)) {
      rows.push({ beforePage: i, afterPage: null });
      i -= 1;
    } else {
      rows.push({ beforePage: null, afterPage: j });
      j -= 1;
    }
  }
  return rows.reverse();
}
