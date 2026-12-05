// Diff 审阅 · D6 全文词级对齐（纯逻辑，Node strip-types 可直测）。
// 参考 Papilot 的做法：把两版 PDF 的全部文本切成词/汉字 token，用「连续 8 个唯一 token」
// 做锚点、对锚点之间的缺口做 Myers，再把 ≥20 个字母数字的整段搬迁识别为 moved。
//
// 为什么不继续只按页局部比对：重排会让同一页的 token 序列整体平移，局部 Myers 会把
// 换行/编号/宏展开的连锁变化都当成改动；全文锚点先把两版钉在共同骨架上，缺口里才是
// 真正的增删改。红绿标记也改由这里的 changed/moved 归因（局部比对保留为降级路径）。
import type { DiffSide, PdfRegion, ReviewMark } from "../types/diff";
import { cropBounds, cropKey, diffRuns, type Box, type WordBox } from "./wordDiffModel.ts";

export interface DocToken {
  text: string;
  key: string;
  /** 1-based */
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 字母/数字个数：moved 判定用（Papilot 的 ≥20 规则） */
  alnum: number;
}

/** 0 未变 / 1 改动 / 2 搬迁 */
export type DocTokenKind = 0 | 1 | 2;

export interface DocAlignResult {
  before: Uint8Array;
  after: Uint8Array;
  /** 实际参与对齐的唯一 k-gram 锚点数 */
  anchors: number;
  /** 有缺口超过 Myers 上限，按整段改动处理 */
  capped: boolean;
}

export interface DocTokenMark {
  token: DocToken;
  kind: "changed" | "moved";
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const WORD = /[\p{L}\p{N}_]/u;
const ALNUM = /[\p{L}\p{N}]/u;

/** 缺口超过这个 token 数就不跑 Myers：diffRuns 是带回溯表的 Myers，最坏内存 ~O(T²)。
 *  1500 token 已经覆盖「整段/多段改写」；再大（换模板/换语言）整段标成改动即可，
 *  不能让全文对齐把内存打爆。 */
const GAP_LIMIT = 1500;
/** moved 的最小字母数字量（Papilot 口径） */
const MOVE_MIN_ALNUM = 20;
/** 唯一锚点的 k 值（Papilot 用连续 8 个词） */
const ANCHOR_K = 8;

function countAlnum(text: string): number {
  let n = 0;
  for (const ch of text) if (ALNUM.test(ch)) n += 1;
  return n;
}

/**
 * 一个词盒 → token 列表。CJK 按单字、拉丁按单词、标点/符号单独成词；
 * 子 token 的矩形按字符占比从词盒里切（pdf.js 的 item 常是「一段字」）。
 */
export function tokenizePageWords(page: number, words: readonly WordBox[]): DocToken[] {
  const out: DocToken[] = [];
  for (const word of words) {
    const source = word.text.normalize("NFKC").replace(/\u00ad/g, "");
    if (!source) continue;
    const chars = Array.from(source);
    if (chars.length === 0 || word.w <= 0 || word.h <= 0) continue;
    let i = 0;
    const push = (start: number, end: number, text: string) => {
      const f0 = start / chars.length;
      const f1 = end / chars.length;
      out.push({
        text,
        key: text,
        page,
        x: word.x + word.w * f0,
        y: word.y,
        w: Math.max(0.5, word.w * (f1 - f0)),
        h: word.h,
        alnum: countAlnum(text),
      });
    };
    while (i < chars.length) {
      const ch = chars[i]!;
      if (/\s/u.test(ch)) {
        i += 1;
        continue;
      }
      if (CJK.test(ch)) {
        push(i, i + 1, ch);
        i += 1;
        continue;
      }
      if (WORD.test(ch)) {
        let j = i + 1;
        while (j < chars.length && WORD.test(chars[j]!) && !CJK.test(chars[j]!)) j += 1;
        push(i, j, chars.slice(i, j).join(""));
        i = j;
        continue;
      }
      push(i, i + 1, ch);
      i += 1;
    }
  }
  return out;
}

/** 按页序把整本 PDF 的词盒摊平成全文 token 流 */
export function tokenizePages(pages: readonly (readonly WordBox[])[]): DocToken[] {
  const out: DocToken[] = [];
  pages.forEach((words, i) => out.push(...tokenizePageWords(i + 1, words)));
  return out;
}

/** 页包（word bag）：小写字母数字词，供页对页相似度对齐使用 */
export function bagWords(words: readonly WordBox[]): string[] {
  const out: string[] = [];
  for (const word of words) {
    const parts = word.text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu);
    if (parts) out.push(...parts);
  }
  return out;
}

// ── 锚点 ────────────────────────────────────────────────────

function fnv(text: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

interface Anchor {
  before: number;
  after: number;
}

/**
 * 连续 k 个 token 的「唯一 k-gram」锚点：
 * 同一个 k-gram 在两版里各只出现一次才算数；按旧文档位置排序后取新文档下标的最长
 * 递增子序列，去掉交叉锚点。双 32 位哈希做键，碰撞概率可忽略。
 */
export function uniqueAnchors(
  before: readonly string[],
  after: readonly string[],
  k = ANCHOR_K,
): Anchor[] {
  if (before.length < k || after.length < k) return [];
  const index = new Map<string, { b: number[]; a: number[] }>();
  const add = (keys: readonly string[], side: "b" | "a") => {
    for (let i = 0; i + k <= keys.length; i++) {
      let joined = keys[i]!;
      for (let j = 1; j < k; j++) joined += "\u0001" + keys[i + j]!;
      const key = `${fnv(joined, 0x811c9dc5)}:${fnv(joined, 0x9e3779b9)}:${joined.length}`;
      let entry = index.get(key);
      if (!entry) index.set(key, (entry = { b: [], a: [] }));
      entry[side].push(i);
    }
  };
  add(before, "b");
  add(after, "a");
  const pairs: Anchor[] = [];
  for (const entry of index.values()) {
    if (entry.b.length === 1 && entry.a.length === 1) {
      pairs.push({ before: entry.b[0]!, after: entry.a[0]! });
    }
  }
  pairs.sort((x, y) => x.before - y.before || x.after - y.after);
  return lisByAfter(pairs);
}

/** 按 before 已排序的锚点对，取 after 下标严格递增的最长子序列 */
function lisByAfter(pairs: readonly Anchor[]): Anchor[] {
  const tails: number[] = [];
  const tailIndex: number[] = [];
  const prev: number[] = new Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const value = pairs[i]!.after;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid]! < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tailIndex[lo - 1]!;
    tails[lo] = value;
    tailIndex[lo] = i;
  }
  const out: Anchor[] = [];
  let at = tailIndex[tails.length - 1] ?? -1;
  while (at >= 0) {
    out.push(pairs[at]!);
    at = prev[at]!;
  }
  return out.reverse();
}

// ── 全文对齐 ─────────────────────────────────────────────────

function textOf(tokens: readonly DocToken[], indices: readonly number[]): string {
  return indices.map((i) => tokens[i]!.key).join("\u0001");
}

function alnumOf(tokens: readonly DocToken[], indices: readonly number[]): number {
  let n = 0;
  for (const i of indices) n += tokens[i]!.alnum;
  return n;
}

/**
 * 两版全文 token 流 → 每侧每个 token 的 未变/改动/搬迁 归因。
 *
 * 流程：唯一 8-gram 锚点（LIS）钉住共同骨架 → 锚点间缺口 Myers → 只有一侧的
 * 长段（≥20 字母数字、文本完全相同）配对为 moved。超出 GAP_LIMIT 的缺口不跑
 * Myers，整段按改动处理并置 capped。
 */
export function alignDocTokens(
  before: readonly DocToken[],
  after: readonly DocToken[],
  k = ANCHOR_K,
): DocAlignResult {
  const bKind = new Uint8Array(before.length);
  const aKind = new Uint8Array(after.length);
  const bk = before.map((t) => t.key);
  const ak = after.map((t) => t.key);
  const anchors = uniqueAnchors(bk, ak, k);
  const runs: { deleted: number[]; inserted: number[] }[] = [];
  let capped = false;

  const indices = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  const diffRange = (bs: number, be: number, as: number, ae: number) => {
    if (bs >= be && as >= ae) return;
    if (bs >= be) {
      const ins = indices(as, ae);
      for (const j of ins) aKind[j] = 1;
      runs.push({ deleted: [], inserted: ins });
      return;
    }
    if (as >= ae) {
      const del = indices(bs, be);
      for (const i of del) bKind[i] = 1;
      runs.push({ deleted: del, inserted: [] });
      return;
    }
    if (be - bs + (ae - as) > GAP_LIMIT) {
      for (const i of indices(bs, be)) bKind[i] = 1;
      for (const j of indices(as, ae)) aKind[j] = 1;
      capped = true;
      return;
    }
    for (const run of diffRuns(bk.slice(bs, be), ak.slice(as, ae))) {
      const del = run.deleted.map((i) => bs + i);
      const ins = run.inserted.map((j) => as + j);
      for (const i of del) bKind[i] = 1;
      for (const j of ins) aKind[j] = 1;
      runs.push({ deleted: del, inserted: ins });
    }
  };

  let bi = 0;
  let ai = 0;
  let used = 0;
  for (const anchor of anchors) {
    if (anchor.before < bi || anchor.after < ai) continue;
    diffRange(bi, anchor.before, ai, anchor.after);
    bi = anchor.before + k;
    ai = anchor.after + k;
    used += 1;
  }
  diffRange(bi, bk.length, ai, ak.length);

  // 搬迁：只有一侧的整段、字母数字 ≥20、文本完全一样 → moved（不再算 changed）
  const deleted = runs.filter(
    (r) =>
      r.inserted.length === 0 &&
      r.deleted.length > 0 &&
      alnumOf(before, r.deleted) >= MOVE_MIN_ALNUM,
  );
  const inserted = runs.filter(
    (r) =>
      r.deleted.length === 0 &&
      r.inserted.length > 0 &&
      alnumOf(after, r.inserted) >= MOVE_MIN_ALNUM,
  );
  const byText = new Map<string, number[]>();
  inserted.forEach((run, index) => {
    const text = textOf(after, run.inserted);
    const list = byText.get(text);
    if (list) list.push(index);
    else byText.set(text, [index]);
  });
  for (const run of deleted) {
    const list = byText.get(textOf(before, run.deleted));
    const index = list?.shift();
    if (index === undefined) continue;
    const pair = inserted[index]!;
    for (const i of run.deleted) bKind[i] = 2;
    for (const j of pair.inserted) aKind[j] = 2;
  }

  return { before: bKind, after: aKind, anchors: used, capped };
}

// ── 归因到裁剪区 ─────────────────────────────────────────────

export type PageTokenMarks = ReadonlyMap<number, readonly DocTokenMark[]>;

/** 全文对齐结果 → 每页的 changed/moved token（只留非零项） */
export function changedTokens(
  tokens: readonly DocToken[],
  kinds: Uint8Array,
): Map<number, DocTokenMark[]> {
  const out = new Map<number, DocTokenMark[]>();
  for (let i = 0; i < tokens.length; i++) {
    const kind = kinds[i] ?? 0;
    if (kind === 0) continue;
    const token = tokens[i]!;
    const list = out.get(token.page);
    const mark: DocTokenMark = { token, kind: kind === 2 ? "moved" : "changed" };
    if (list) list.push(mark);
    else out.set(token.page, [mark]);
  }
  return out;
}

interface BoxMark extends Box {
  kind: "changed" | "moved";
}

/** 同一行、同 kind、间距很小（一个词的空隙）的 token 标记并成一块，减少 DOM 与叠色 */
function mergeBoxMarks(items: readonly BoxMark[]): BoxMark[] {
  const sorted = [...items].sort(
    (a, b) => Math.round(a.y + a.h / 2) - Math.round(b.y + b.h / 2) || a.x - b.x,
  );
  const out: BoxMark[] = [];
  for (const item of sorted) {
    let hit: BoxMark | null = null;
    for (let i = out.length - 1; i >= 0; i--) {
      const prev = out[i]!;
      const rowGap = Math.abs(prev.y + prev.h / 2 - (item.y + item.h / 2));
      if (rowGap > Math.max(prev.h, item.h) * 0.6) break;
      if (prev.kind !== item.kind) continue;
      const overlap = Math.min(prev.y + prev.h, item.y + item.h) - Math.max(prev.y, item.y);
      if (overlap <= Math.min(prev.h, item.h) * 0.5) continue;
      const gap = Math.max(prev.x - (item.x + item.w), item.x - (prev.x + prev.w));
      if (gap <= Math.max(2, item.h * 0.75)) {
        hit = prev;
        break;
      }
    }
    if (!hit) {
      out.push({ ...item });
      continue;
    }
    const right = Math.max(hit.x + hit.w, item.x + item.w);
    const bottom = Math.max(hit.y + hit.h, item.y + item.h);
    hit.x = Math.min(hit.x, item.x);
    hit.y = Math.min(hit.y, item.y);
    hit.w = right - hit.x;
    hit.h = bottom - hit.y;
  }
  return out;
}

/**
 * 每个 region 的裁剪区 → 相对裁图的百分比标记。
 * 只取中心落在裁剪矩形内的 changed/moved token；上下文 token（未变）不标记。
 */
export function marksFromAlignment(
  regions: readonly PdfRegion[],
  beforeMarks: PageTokenMarks,
  afterMarks: PageTokenMarks,
  sizeOf: (side: DiffSide, page: number) => { w: number; h: number } | null,
  pad = 3,
): Record<string, ReviewMark[]> {
  const out: Record<string, ReviewMark[]> = {};
  for (const region of regions) {
    for (const side of ["before", "after"] as const) {
      const rect = side === "before" ? region.before : region.after;
      if (!rect) continue;
      const size = sizeOf(side, rect.page);
      if (!size || !(size.w > 0) || !(size.h > 0)) continue;
      const items = (side === "before" ? beforeMarks : afterMarks).get(rect.page) ?? [];
      if (items.length === 0) continue;
      const crop = cropBounds(rect, size.w, size.h, pad);
      const boxes: BoxMark[] = [];
      for (const item of items) {
        const token = item.token;
        const cx = token.x + token.w / 2;
        const cy = token.y + token.h / 2;
        if (cx < crop.x || cx > crop.x + crop.w || cy < crop.y || cy > crop.y + crop.h) continue;
        boxes.push({ x: token.x, y: token.y, w: token.w, h: token.h, kind: item.kind });
      }
      if (boxes.length === 0) continue;
      const merged = mergeBoxMarks(boxes).slice(0, 240);
      const marks: ReviewMark[] = [];
      for (const box of merged) {
        const left = Math.max(0, Math.min(100, ((box.x - crop.x) / crop.w) * 100));
        const top = Math.max(0, Math.min(100, ((box.y - crop.y) / crop.h) * 100));
        const right = Math.max(0, Math.min(100, ((box.x + box.w - crop.x) / crop.w) * 100));
        const bottom = Math.max(0, Math.min(100, ((box.y + box.h - crop.y) / crop.h) * 100));
        if (right - left <= 0 || bottom - top <= 0) continue;
        marks.push({ left, top, width: right - left, height: bottom - top, kind: box.kind });
      }
      if (marks.length > 0) out[cropKey(region.hunkId, side)] = marks;
    }
  }
  return out;
}
