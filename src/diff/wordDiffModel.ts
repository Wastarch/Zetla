// Diff 审阅 · D4 词级比对（纯逻辑，零运行时 import，Node strip-types 可直测）。
// 输入是两侧同一页的「词盒」（pdf.js textContent + Util.transform 得到的 pt 坐标），
// 输出是页面上真正的改动块（矩形 + 增/删/改判定），供对照卡裁剪与高亮使用。
// 为什么按词比而不是按字符/行：PDF 里一行文本被拆成大量 item，字符级比对会产生几百个
// 碎片矩形；词级 LCS 既能定位「改了哪几个字」，又能把这些词的盒子并成一块可裁剪的区域。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §6 / §9（D4 切片）。
import type { DiffSide, PdfAnchor, PdfRect, PdfRegion, ReviewMark, SourceHunk } from "../types/diff";
import { anchorKey } from "./pdfStageModel.ts";

/** pdf.js 文本项换算出的词盒（pt，y 自页顶向下；scale = 1 基准） */
export interface WordBox {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 页面上的矩形（不含页码；页码在组装 region 时补） */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type RegionKind = "added" | "removed" | "modified";

/** 一处连续的词级改动：两侧各自的包围盒（纯新增无 before，纯删除无 after） */
export interface ChangeGroup {
  kind: RegionKind;
  before: Box | null;
  after: Box | null;
  /**
   * 该侧**逐词**的原始矩形（未 merge；Papilot 式词级标记用）。
   * 超大页的粗路径只有行盒，填空数组 —— 宁可无标记也不给假标记。
   */
  beforeWords: Box[];
  afterWords: Box[];
}

/**
 * 单页词级比对结果。D5 起两侧页码分别记：插页会把后面整体推后一页，
 * 「同一页」在两侧的页码可能不同（页对齐见 pageAlign.ts）。
 */
export interface PageChanges {
  /** 旧文档页码（1-based） */
  beforePage: number;
  /** 新文档页码（1-based） */
  afterPage: number;
  groups: ChangeGroup[];
}

// ── 词 → 归一化键 ─────────────────────────────────────────────

/**
 * 词的比较键：NBSP 当空格、折叠连续空白、去首尾。
 * 不做大小写折叠 —— `\alpha` 改 `\Alpha` 是真实改动，不能被当成相同。
 */
export function tokenKey(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

/** 丢掉空白项（PDF 里常有只含空格/换行的 item，它们不参与比对也不进矩形） */
export function cleanWords(words: readonly WordBox[]): WordBox[] {
  return words.filter((w) => tokenKey(w.text) !== "");
}

// ── Myers 差分（词级）─────────────────────────────────────────

interface EditRun {
  /** a 侧被删除的下标（升序） */
  deleted: number[];
  /** b 侧被插入的下标（升序） */
  inserted: number[];
}

/**
 * 最短编辑脚本的「改动段」列表：连续的非相同操作合成一段，段之间是相同词。
 * 用 Myers（O((N+M)·D)）而不是 LCS 动态规划：一页几百个词、改动通常只有几处，
 * D 很小，比 N×M 的表格快一个量级，也不吃满内存。
 * 同段内「有删有增」= 修改，「只增」= 新增，「只删」= 删除。
 */
export function diffRuns(a: readonly string[], b: readonly string[]): EditRun[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ deleted: [], inserted: range(m) }];
  if (m === 0) return [{ deleted: range(n), inserted: [] }];

  const max = n + m;
  const off = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;

  for (let d = 0; d <= max; d++) {
    // 回溯用的是「这一轮开始前」的 V
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const i = off + k;
      let x: number;
      if (k === -d || (k !== d && v[i - 1] < v[i + 1])) x = v[i + 1];
      else x = v[i - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[i] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }

  const runs: EditRun[] = [];
  let curDel: number[] = [];
  let curIns: number[] = [];
  const flush = () => {
    if (curDel.length === 0 && curIns.length === 0) return;
    runs.push({ deleted: curDel.reverse(), inserted: curIns.reverse() });
    curDel = [];
    curIns = [];
  };

  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[off + k - 1] < prev[off + k + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = prev[off + prevK];
    const prevY = prevX - prevK;

    // 先吃掉对角线（相同词）——每吃掉一个就结束当前改动段
    while (x > prevX && y > prevY) {
      flush();
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      curIns.push(y - 1);
      y -= 1;
    } else {
      curDel.push(x - 1);
      x -= 1;
    }
  }
  flush();
  return runs;
}

function range(n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(i);
  return out;
}

// ── 矩形 ─────────────────────────────────────────────────────

function union(a: Box, b: Box): Box {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: right - x, h: bottom - y };
}

function overlapsRow(a: Box, b: Box): boolean {
  const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return overlap > Math.min(a.h, b.h) * 0.5;
}

/**
 * 先把「同一行」的盒子并成行盒，再把上下紧邻且横向有交叠的行盒并成块。
 * 输出按 y 升序；跑得远的两处改动不会被硬拉成一个大框。
 */
export function mergeBoxes(boxes: readonly Box[]): Box[] {
  const usable = boxes.filter((b) => b.w > 0 && b.h > 0);
  if (usable.length <= 1) return usable.map((b) => ({ ...b }));

  const sorted = usable.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Box[] = [];
  for (const box of sorted) {
    const cur = rows[rows.length - 1];
    if (cur && overlapsRow(cur, box)) rows[rows.length - 1] = union(cur, box);
    else rows.push({ ...box });
  }

  const out: Box[] = [];
  for (const row of rows) {
    const cur = out[out.length - 1];
    const gap = row.y - (cur ? cur.y + cur.h : 0);
    const horizontal = cur ? cur.x < row.x + row.w && row.x < cur.x + cur.w : false;
    const near = cur ? gap <= Math.max(cur.h, row.h) * 0.6 : false;
    if (cur && horizontal && near) out[out.length - 1] = union(cur, row);
    else out.push({ ...row });
  }
  return out;
}

// ── 单页比对 ─────────────────────────────────────────────────

/** 一页词数超过这个量级就退化为「按行比对」：再大的页面上逐词 Myers 会明显卡顿 */
const WORD_DIFF_LIMIT = 2400;

/**
 * 同一页的两侧词序列 → 改动块。
 * 纯新增/纯删除/修改都在这里判定；两页完全一致返回空数组。
 */
export function diffPageWords(before: readonly WordBox[], after: readonly WordBox[]): ChangeGroup[] {
  const a = cleanWords(before);
  const b = cleanWords(after);
  if (a.length + b.length === 0) return [];
  if (a.length + b.length > WORD_DIFF_LIMIT) return coarsePageDiff(a, b);

  const runs = diffRuns(
    a.map((w) => tokenKey(w.text)),
    b.map((w) => tokenKey(w.text)),
  );
  const groups: ChangeGroup[] = [];
  for (const run of runs) {
    const beforeWords = boxesOfWords(a, run.deleted);
    const afterWords = boxesOfWords(b, run.inserted);
    const beforeRects = mergeBoxes(beforeWords);
    const afterRects = mergeBoxes(afterWords);
    const kind: RegionKind =
      run.deleted.length > 0 && run.inserted.length > 0
        ? "modified"
        : run.inserted.length > 0
          ? "added"
          : "removed";
    groups.push(...pairRects(kind, beforeRects, afterRects, beforeWords, afterWords));
  }
  return groups;
}

function boxesOfWords(words: readonly WordBox[], pick: readonly number[]): Box[] {
  const out: Box[] = [];
  for (const i of pick) {
    const w = words[i];
    if (!w || w.w <= 0 || w.h <= 0) continue;
    out.push({ x: w.x, y: w.y, w: w.w, h: w.h });
  }
  return out;
}

/**
 * 两侧矩形按顺序配对（通常各只有一块；多块时宁可配错也不要丢框）。
 * 词盒按「中心点落在哪个合并矩形内」分给对应下标的 group：mergeBoxes 只做并集，
 * 每个词盒至少被一个矩形包含；多矩形重叠时重复归属可接受（消费端按锚点就近挑组）。
 */
function pairRects(
  kind: RegionKind,
  before: readonly Box[],
  after: readonly Box[],
  beforeWords: readonly Box[],
  afterWords: readonly Box[],
): ChangeGroup[] {
  const n = Math.max(before.length, after.length);
  const out: ChangeGroup[] = [];
  for (let i = 0; i < n; i++) {
    const bRect = before.length > 0 ? (before[Math.min(i, before.length - 1)] ?? null) : null;
    const aRect = after.length > 0 ? (after[Math.min(i, after.length - 1)] ?? null) : null;
    out.push({
      kind,
      before: bRect,
      after: aRect,
      beforeWords: wordsInRect(beforeWords, bRect),
      afterWords: wordsInRect(afterWords, aRect),
    });
  }
  return out;
}

/** 中心点落在矩形内的词盒；rect 为 null（纯新增/删除的另一侧）时返回空 */
function wordsInRect(words: readonly Box[], rect: Box | null): Box[] {
  if (!rect) return [];
  return words.filter((w) => {
    const cx = w.x + w.w / 2;
    const cy = w.y + w.h / 2;
    return cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h;
  });
}

/** 行文本 + 行盒（按垂直重叠聚行） */
export function wordsToLines(words: readonly WordBox[]): { text: string; box: Box }[] {
  const rows: { parts: string[]; box: Box }[] = [];
  for (const w of words) {
    const key = tokenKey(w.text);
    if (key === "" || w.w <= 0 || w.h <= 0) continue;
    const box: Box = { x: w.x, y: w.y, w: w.w, h: w.h };
    const cur = rows[rows.length - 1];
    if (cur && overlapsRow(cur.box, box)) {
      cur.parts.push(key);
      cur.box = union(cur.box, box);
    } else {
      rows.push({ parts: [key], box });
    }
  }
  return rows.map((r) => ({ text: r.parts.join(" "), box: r.box }));
}

/** 超大页（词数 > WORD_DIFF_LIMIT）的退化路径：按行文本比对，只给出整行的框 */
function coarsePageDiff(a: readonly WordBox[], b: readonly WordBox[]): ChangeGroup[] {
  const linesA = wordsToLines(a);
  const linesB = wordsToLines(b);
  const runs = diffRuns(
    linesA.map((l) => l.text),
    linesB.map((l) => l.text),
  );
  const groups: ChangeGroup[] = [];
  for (const run of runs) {
    const before = mergeBoxes(run.deleted.map((i) => linesA[i].box).filter(Boolean));
    const after = mergeBoxes(run.inserted.map((i) => linesB[i].box).filter(Boolean));
    const kind: RegionKind =
      run.deleted.length > 0 && run.inserted.length > 0
        ? "modified"
        : run.inserted.length > 0
          ? "added"
          : "removed";
    groups.push(...pairRects(kind, before, after, [], []));
  }
  return groups;
}

// ── hunk → 页面区域 ──────────────────────────────────────────

export function boxOf(group: ChangeGroup, side: DiffSide): Box | null {
  return side === "before" ? group.before : group.after;
}

/**
 * 在这一页的改动块里挑「属于这个锚点」的那一块：取垂直中心距锚点最近者。
 * 锚点来自 Synctex 正查（该 hunk 首行的排版位置），容差按行高放宽到 2.5 行 ——
 * 公式跨行、行内换行都会让中心偏一点，但不会偏到隔壁段落。
 * 找不到（该 hunk 的改动没改变排版）返回 null。
 */
export function pickNearBox(
  groups: readonly ChangeGroup[],
  side: DiffSide,
  anchor: PdfAnchor,
  factor = 2.5,
): Box | null {
  const mid = anchor.y + anchor.h / 2;
  let best: Box | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const group of groups) {
    const box = boxOf(group, side);
    if (!box) continue;
    const dist = Math.abs(box.y + box.h / 2 - mid);
    if (dist < bestDist) {
      bestDist = dist;
      best = box;
    }
  }
  const tol = Math.max(Math.max(anchor.h, 6) * factor, 18);
  return best && bestDist <= tol ? best : null;
}

/**
 * 同 `pickNearBox` 的容差口径，但收集**全部**命中组：一段改动的多个 run
 * 会被 mergeBoxes 拆成多块，词级标记需要每一块的词盒，而不是只挑最近一块。
 * `buildWordMarks` 目前直接用容差内联过滤；此导出供测试与未来窗格高亮复用。
 */
export function pickNearWordGroups(
  groups: readonly ChangeGroup[],
  side: DiffSide,
  anchor: PdfAnchor,
  factor = 2.5,
): ChangeGroup[] {
  const mid = anchor.y + anchor.h / 2;
  const tol = Math.max(Math.max(anchor.h, 6) * factor, 18);
  return groups.filter((g) => {
    const box = boxOf(g, side);
    return !!box && Math.abs(box.y + box.h / 2 - mid) <= tol;
  });
}

/**
 * Papilot 式词级标记：把每个 hunk 在该侧被改词的矩形换算成相对裁图的百分比。
 * 裁图矩形 = `cropBounds(regionRect, pageW, pageH, 3)` —— 与 MuPDF `clipGeometry`
 * 和 PNG `cropDataUrl` 的 pad/坐标系完全一致，一套换算通吃两条路径。
 *
 * 归属：复用 `pickNearBox` 的容差口径收集锚点附近全部改动组的词盒；
 * 词盒**中心在裁图矩形内才保留**（不 clamp 进来）——像素兜底可能把 region
 * 换成像素包围盒，硬夹会把无关词染上假标记。`sizeOf` 拿不到页尺寸则整侧跳过。
 */
export function buildWordMarks(
  regions: readonly PdfRegion[],
  anchors: Record<string, PdfAnchor>,
  beforeGroups: ReadonlyMap<number, ChangeGroup[]>,
  afterGroups: ReadonlyMap<number, ChangeGroup[]>,
  sizeOf: (side: DiffSide, page: number) => { w: number; h: number } | null,
): Record<string, ReviewMark[]> {
  const out: Record<string, ReviewMark[]> = {};
  for (const region of regions) {
    for (const side of ["before", "after"] as const) {
      const rect = regionRect(region, side);
      const anchor = anchors[anchorKey(region.hunkId, side)] ?? null;
      // 归属查词用锚点所在页，换算百分比用 region 所在页；两者不一致说明
      // region 已被像素兜底改写，词盒坐标系不可信，宁缺毋滥。
      if (!rect || !anchor || anchor.page !== rect.page) continue;
      const size = sizeOf(side, rect.page);
      if (!size || !(size.w > 0) || !(size.h > 0)) continue;
      const groups = (side === "before" ? beforeGroups : afterGroups).get(anchor.page) ?? [];
      if (pickNearWordGroups(groups, side, anchor).length === 0) continue;

      const crop = cropBounds(rect, size.w, size.h, 3);
      const mid = anchor.y + anchor.h / 2;
      const tol = Math.max(Math.max(anchor.h, 6) * 2.5, 18);
      const marks: ReviewMark[] = [];
      for (const group of groups) {
        const groupBox = boxOf(group, side);
        if (!groupBox || Math.abs(groupBox.y + groupBox.h / 2 - mid) > tol) continue;
        const words = (side === "before" ? group.beforeWords : group.afterWords) ?? [];
        for (const w of words) {
          const cx = w.x + w.w / 2;
          const cy = w.y + w.h / 2;
          if (cx < crop.x || cx > crop.x + crop.w || cy < crop.y || cy > crop.y + crop.h) continue;
          const left = Math.max(0, Math.min(100, ((w.x - crop.x) / crop.w) * 100));
          const top = Math.max(0, Math.min(100, ((w.y - crop.y) / crop.h) * 100));
          const right = Math.max(0, Math.min(100, ((w.x + w.w - crop.x) / crop.w) * 100));
          const bottom = Math.max(0, Math.min(100, ((w.y + w.h - crop.y) / crop.h) * 100));
          if (right - left <= 0 || bottom - top <= 0) continue;
          marks.push({ left, top, width: right - left, height: bottom - top });
        }
      }
      if (marks.length > 0) out[cropKey(region.hunkId, side)] = marks;
    }
  }
  return out;
}

function toRect(page: number, box: Box): PdfRect {
  return { page, x: box.x, y: box.y, width: box.w, height: box.h };
}

function anchorBox(anchor: PdfAnchor): Box {
  return { x: anchor.x, y: anchor.y, w: Math.max(anchor.w, 4), h: Math.max(anchor.h, 10) };
}

/**
 * Synctex 锚点 + 词级改动块 → 真正要裁剪 / 定位的矩形。
 *
 * `locateSide` 已把整处改动的所有行合并成一个锚点外接框；即使只命中一行源码，
 * 那一行也可能在 PDF 里折成多视觉行。词级比对给出的近邻块常常只是其中一个词
 * （真机里整段新增只剩一个 `3`），单独用它会让卡片跑到右侧、裁图只剩一个字。
 * 这里取锚点框与**全部**近邻词盒的并集：定位回到改动行的起点，裁图带上下文。
 *
 * 近邻盒只保留与「锚点行带」（上下各放宽 `NEAR_BAND_PAD` pt）垂直相交的部分：
 * 改动词必然落在改动行的排版带内，一个远在页面另一头的近邻盒是词级比对的
 * 误归因（整页重复填充文本最容易触发）——真机上绿带因此裁出过大半页。
 * 横向不夹：锚点偶尔是窄盒，行内左右延伸是合理的上下文。
 */
export const NEAR_BAND_PAD = 30;

export function anchorRegionBox(anchor: PdfAnchor, near: readonly (Box | null)[]): Box {
  const base = anchorBox(anchor);
  const bandTop = base.y - NEAR_BAND_PAD;
  const bandBottom = base.y + base.h + NEAR_BAND_PAD;
  let box = base;
  for (const n of near) {
    if (!n || n.w <= 0 || n.h <= 0) continue;
    const top = Math.max(n.y, bandTop);
    const bottom = Math.min(n.y + n.h, bandBottom);
    if (bottom - top <= 2) continue; // 只沾到行带边缘的不算证据
    box = union(box, { x: n.x, y: top, w: n.w, h: bottom - top });
  }
  return box;
}

/**
 * 会话的 anchors + 各页改动块 → 每个 hunk 一条 region。
 * 有锚点却没有近邻改动块 ⇒ `typeset=false`：改动没改变排版（注释/等价替换），
 * 区域退回锚点行盒（高亮仍指在源码对应的那一行），但卡片不展示裁剪图。
 *
 * 区域 = 锚点行带 ∪ 容差内全部近邻词盒与行带的垂直交集（见 anchorRegionBox）：
 * 裁剪图显示的正是「改动的那段字」，既不会被单个词盒缩成一个字，
 * 也不会被页面另一头的误归因词盒撑成整页截图。
 *
 * 两侧分组分开传（D5）：页对齐后 before 第 3 页对应 after 第 4 页是常态，
 * 一份「按页码索引」的表会让两侧互相覆盖（3→4 与 4→5 同时存在时 key=4 冲突）。
 *
 * 某一侧 Synctex 没命中（常见：新增行在 PDF 里没有独立行盒）时，用页对齐给出的
 * 另一侧同页 + 词级改动块就近补一个矩形，不让卡片只剩半张对照。
 */
export function buildRegions(
  hunks: readonly SourceHunk[],
  anchors: Record<string, PdfAnchor>,
  beforeGroups: ReadonlyMap<number, ChangeGroup[]>,
  afterGroups: ReadonlyMap<number, ChangeGroup[]>,
  pairPage?: (side: DiffSide, page: number) => number | null,
): PdfRegion[] {
  const out: PdfRegion[] = [];
  for (const hunk of hunks) {
    let aBefore = anchors[anchorKey(hunk.id, "before")] ?? null;
    let aAfter = anchors[anchorKey(hunk.id, "after")] ?? null;
    if (!aBefore && !aAfter) continue;
    if (pairPage) {
      if (!aBefore && aAfter) {
        const page = pairPage("after", aAfter.page);
        const box = page === null ? null : pickNearBox(beforeGroups.get(page) ?? [], "before", aAfter, 6);
        if (page !== null && box) aBefore = { page, ...box };
      } else if (!aAfter && aBefore) {
        const page = pairPage("before", aBefore.page);
        const box = page === null ? null : pickNearBox(afterGroups.get(page) ?? [], "after", aBefore, 6);
        if (page !== null && box) aAfter = { page, ...box };
      }
    }

    // 容差内的全部近邻改动组（不止最近一块）：它们的词盒并进区域，
    // 一段改动被 mergeBoxes 拆成多块时才不会只裁到其中一块。
    const nearBoxes = (side: DiffSide, anchor: PdfAnchor, groups: readonly ChangeGroup[]): Box[] =>
      groups
        .filter((g) => {
          const box = boxOf(g, side);
          if (!box) return false;
          const tol = Math.max(Math.max(anchor.h, 6) * 2.5, 18);
          return Math.abs(box.y + box.h / 2 - (anchor.y + anchor.h / 2)) <= tol;
        })
        .map((g) => boxOf(g, side)!);
    const bNears = aBefore ? nearBoxes("before", aBefore, beforeGroups.get(aBefore.page) ?? []) : [];
    const aNears = aAfter ? nearBoxes("after", aAfter, afterGroups.get(aAfter.page) ?? []) : [];
    const bBox = aBefore ? anchorRegionBox(aBefore, bNears) : null;
    const aBox = aAfter ? anchorRegionBox(aAfter, aNears) : null;
    const line = hunk.newRange[1] > 0 ? hunk.newRange[0] : hunk.oldRange[0];

    out.push({
      id: hunk.id,
      hunkId: hunk.id,
      kind: hunk.kind,
      before: aBefore && bBox ? toRect(aBefore.page, bBox) : null,
      after: aAfter && aBox ? toRect(aAfter.page, aBox) : null,
      typeset: bNears.length > 0 || aNears.length > 0,
      sourceHint: { file: hunk.file, line },
    });
  }
  return out;
}

/**
 * 把 region 的近似矩形收敛到「整行 + 版心列宽」。
 *
 * buildRegions 的矩形是锚点行带 ∪ 容差内的词盒并集：y 可能从行中间开始，
 * x 只框住改动的几个词 —— 裁出来是一截字，贴回页面会与正文版心对不齐。
 * 这里用该页的词盒重建行盒：y 扩到覆盖改动行的整行（上下各留 ROW_PAD），
 * x 扩到正文列宽（短于页宽 1/4 的页眉/页码行不参与列宽统计）。
 *
 * 词盒太少的页（纯公式/插图）保持原矩形：没有可靠的行结构就不猜，
 * 宁可裁小也不把整页框进卡片。
 */
export interface RefineWords {
  before: ReadonlyMap<number, readonly WordBox[]>;
  after: ReadonlyMap<number, readonly WordBox[]>;
}

const ROW_PAD = 2;
const COL_PAD = 3;

function rowsFor(words: readonly WordBox[]): { text: string; box: Box }[] {
  // wordsToLines 只与上一行合并，输入必须先按版面顺序排好
  return wordsToLines([...words].sort((a, b) => a.y - b.y || a.x - b.x));
}

function columnBounds(
  rows: readonly { box: Box }[],
  pageW: number,
): { left: number; right: number } | null {
  const body = rows.filter((r) => r.box.w >= pageW * 0.25 && r.box.h > 0);
  const use = body.length > 0 ? body : rows;
  if (use.length === 0) return null;
  let left = Infinity;
  let right = -Infinity;
  for (const row of use) {
    left = Math.min(left, row.box.x);
    right = Math.max(right, row.box.x + row.box.w);
  }
  return right > left ? { left, right } : null;
}

function snapRectToRows(rect: PdfRect, words: readonly WordBox[], size: { w: number; h: number }): PdfRect {
  if (words.length < 2) return rect;
  const rows = rowsFor(words);
  if (rows.length === 0) return rect;
  const top = rect.y;
  const bottom = rect.y + rect.height;
  let chosen = rows.filter((row) => row.box.y < bottom && row.box.y + row.box.h > top);
  if (chosen.length === 0) {
    const mid = (top + bottom) / 2;
    let nearest = rows[0]!;
    for (const row of rows) {
      if (Math.abs(row.box.y + row.box.h / 2 - mid) < Math.abs(nearest.box.y + nearest.box.h / 2 - mid)) {
        nearest = row;
      }
    }
    chosen = [nearest];
  }
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const row of chosen) {
    y0 = Math.min(y0, row.box.y);
    y1 = Math.max(y1, row.box.y + row.box.h);
  }
  y0 = Math.max(0, y0 - ROW_PAD);
  y1 = Math.min(size.h, y1 + ROW_PAD);
  if (y1 - y0 < 2) return rect;
  const column = columnBounds(rows, size.w);
  const x0 = Math.max(0, (column?.left ?? rect.x) - COL_PAD);
  const x1 = Math.min(size.w, (column?.right ?? rect.x + rect.width) + COL_PAD);
  if (x1 - x0 < 2) return rect;
  return { page: rect.page, x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function refineRegions(
  regions: readonly PdfRegion[],
  words: RefineWords,
  sizeOf: (side: DiffSide, page: number) => { w: number; h: number } | null,
): PdfRegion[] {
  const refineSide = (rect: PdfRect | null, side: DiffSide): PdfRect | null => {
    if (!rect) return null;
    const size = sizeOf(side, rect.page);
    const pageWords = words[side].get(rect.page);
    if (!size || !pageWords || pageWords.length === 0) return rect;
    return snapRectToRows(rect, pageWords, size);
  };
  return regions.map((region) => ({
    ...region,
    before: refineSide(region.before, "before"),
    after: refineSide(region.after, "after"),
  }));
}

/** region 在该侧的矩形（供窗格画高亮 / 裁剪） */
export function regionRect(region: PdfRegion | null | undefined, side: DiffSide): PdfRect | null {
  if (!region) return null;
  return side === "before" ? region.before : region.after;
}

/** 裁剪图在会话里的键（与 `ReviewSession.crops` 约定一致） */
export function cropKey(hunkId: string, side: DiffSide): string {
  return `${hunkId}:${side}`;
}

/**
 * 裁剪区域：在词盒外扩几 pt（字形上下缘常被 pdf.js 的 height 截掉一点），
 * 并夹进页面边界 —— 越界部分 canvas 会画成透明，导出后就是一圈黑边。
 */
export function cropBounds(
  rect: PdfRect,
  pageW: number,
  pageH: number,
  pad = 3,
): { x: number; y: number; w: number; h: number } {
  const x = Math.max(0, rect.x - pad);
  const y = Math.max(0, rect.y - pad);
  const right = Math.min(pageW, rect.x + rect.width + pad);
  const bottom = Math.min(pageH, rect.y + rect.height + pad);
  return { x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
}

/** 该 hunk 在该侧是否有可裁剪的排版区域 */
export function hasCrop(region: PdfRegion | null | undefined, side: DiffSide): boolean {
  if (!region) return false;
  return regionRect(region, side) !== null;
}

export interface CropItem {
  key: string;
  rect: PdfRect;
}

export interface CropPageJob {
  side: DiffSide;
  page: number;
  items: CropItem[];
}

/**
 * 有 Synctex 锚点就应该裁出那一处的排版图，不必等词级/像素比对确认「发生了变化」。
 * `typeset=false` 只说明没找到可归因的词盒，区域退回锚点行盒；Papilot 式审阅要显示的
 * 正是这段排版本身，所以两种区域都出图。按 side:page 归组，同页只渲染一次。
 */
export function cropJobsForRegions(regions: readonly PdfRegion[]): CropPageJob[] {
  const jobs = new Map<string, CropPageJob>();
  for (const region of regions) {
    for (const side of ["before", "after"] as const) {
      const rect = regionRect(region, side);
      if (!rect) continue;
      const key = `${side}:${rect.page}`;
      const job = jobs.get(key) ?? { side, page: rect.page, items: [] };
      job.items.push({ key: cropKey(region.hunkId, side), rect });
      jobs.set(key, job);
    }
  }
  return [...jobs.values()];
}
