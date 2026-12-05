// Diff 审阅 · D3 PDF 并排窗格的纯逻辑（候选页 / 缩放 / 占位卡 / 窗格状态）。
// 边界：不碰 store、不碰 IPC、不碰 DOM —— 只吃会话与几何数字，方便 Node 直测
// （scripts/diff-d3.test.ts）。视图层只负责把这些值塞进样式。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §4 / §6 / §9（D3 切片）。
import type { DiffLine, DiffSide, PdfAnchor, PdfRect, ReviewSession, SourceHunk } from "../types/diff";

/** anchors / crops 的键：hunk 与侧共同决定，before 与 after 各记各的 */
export function anchorKey(hunkId: string, side: DiffSide): string {
  return `${hunkId}:${side}`;
}

/**
 * 该 hunk 在某一侧要查 Synctex 的 1-based 行号。
 * - 该侧有行（count > 0）：取首行 —— 即改动开始的位置；
 * - 纯插入/纯删除使该侧 count = 0：git 的 start 是「插入点前一行」，本身仍是有效行，
 *   拿它查能落在改动附近的排版位置；
 * - start = 0（文件最开头插入）：该侧没有对应位置，返回 null。
 */
export function syncLine(hunk: SourceHunk, side: DiffSide): number | null {
  const [start, count] = side === "before" ? hunk.oldRange : hunk.newRange;
  if (count > 0) return start;
  return start > 0 ? start : null;
}

/**
 * 该侧整处改动的全部源码行（去重、限量）。只查首行会让一段新增文字只裁到第一行，
 * 与 Papilot 那种「整段排版对照」不一致；这里一次批量查完再合并成一个矩形。
 * 混合行（context）不查，避免把没改动的上下文也框进去。
 */
export function syncLines(hunk: SourceHunk, side: DiffSide, max = 12): number[] {
  const want: DiffLine["kind"] = side === "before" ? "removed" : "added";
  const out: number[] = [];
  for (const line of hunk.lines) {
    if (line.kind !== want) continue;
    const no = side === "before" ? line.oldNo : line.newNo;
    if (no !== null && no > 0 && !out.includes(no)) out.push(no);
    if (out.length >= max) break;
  }
  if (out.length === 0) {
    const fallback = syncLine(hunk, side);
    if (fallback !== null) out.push(fallback);
  }
  return out;
}

/**
 * 该 hunk 在该侧的上下文/邻近行（1-based、去重、限量）。
 *
 * 新增行在 Synctex 里常常只有零尺寸的 glue 记录，真正的行盒挂在同一段其它源码行上。
 * 优先取 diff 自带的 context 行；但生产链路使用 `git diff --unified=0`，hunk 通常
 * 根本没有 context，因此必须再按行号向改动区间前后扩展。这里只合成“查询候选”，
 * 不伪造 diff 正文；Synctex 找不到几何时仍按未命中处理。
 */
export function contextLines(hunk: SourceHunk, side: DiffSide, max = 4): number[] {
  const changedAt = hunk.lines.findIndex((line) => line.kind !== "context");
  if (changedAt < 0) return [];
  const lineNo = (line: DiffLine) => (side === "before" ? line.oldNo : line.newNo);
  const explicit = hunk.lines
    .filter((line) => line.kind === "context")
    .map((line) => lineNo(line))
    .filter((no): no is number => no !== null && no > 0);
  const out: number[] = [];
  const push = (no: number) => {
    if (no > 0 && !out.includes(no) && out.length < max) out.push(no);
  };
  for (const no of explicit) push(no);
  if (out.length > 0 || max <= 0) return out;

  // `--unified=0` 的 hunk 没有 context 行：以该侧真实改动行/插入点为中心向外找。
  const want: DiffLine["kind"] = side === "before" ? "removed" : "added";
  const changed = hunk.lines
    .filter((line) => line.kind === want)
    .map((line) => lineNo(line))
    .filter((no): no is number => no !== null && no > 0);
  let first: number;
  let last: number;
  if (changed.length > 0) {
    first = Math.min(...changed);
    last = Math.max(...changed);
  } else {
    const [start, count] = side === "before" ? hunk.oldRange : hunk.newRange;
    first = Math.max(1, start);
    last = count > 0 ? start + count - 1 : start;
  }
  // 后一行通常仍属于同一段，优先于前一行；只向外找有限圈，
  // 避免把很远的段落也当成候选（max=4 时就是各找 2 行）。
  const radius = Math.max(1, Math.ceil(max / 2));
  for (let distance = 1; out.length < max && distance <= radius; distance += 1) {
    push(last + distance);
    push(first - distance);
  }
  return out;
}

/** Synctex 命中的几何部分（与 IPC 返回结构兼容，便于纯逻辑测试） */
export type SyncHitGeometry = {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * 行盒的高度上限（pt）。段落/页面级的 vbox（h 数百 pt）不是我们要的：
 * 裁剪图里出现整段甚至整页的空框，看起来就是「贴了一张截图」。
 * pick_hit 已优先选行盒，这里再滤一道 —— 整行只有大盒子记录时才兜底放行。
 */
const SYNC_LINE_LIKE_MAX_H = 45;

/** 两个命中之间的空隙超过这个值（≈3 行）就算另一处，不并进同一簇 */
const SYNC_CLUSTER_GAP = 50;

/**
 * 多行命中合并成一个锚点。三道消毒，专治真机上「绿带裁出大半页」的坏框：
 * 1) 只保留有效几何；
 * 2) 行盒优先 —— 段落/页面级大盒子只在该行没有任何行盒记录时兜底参与；
 * 3) 按 y 聚类后只取命中最多的一簇 —— Synctex 对没有排版输出的行会回退
 *    「最近行号」，命中可能游离到标题/别处，直接外接会把裁剪区撑到整页。
 * 跨页时仍取命中最多的一页。null 表示该侧没有可用命中。
 */
export function mergeSyncHits(hits: readonly (SyncHitGeometry | null)[]): PdfAnchor | null {
  const valid = hits.filter(
    (h): h is SyncHitGeometry => !!h && h.page > 0 && h.width > 0 && h.height > 0,
  );
  if (valid.length === 0) return null;
  const counts = new Map<number, number>();
  for (const h of valid) counts.set(h.page, (counts.get(h.page) ?? 0) + 1);
  let page = valid[0]!.page;
  let best = 0;
  for (const [p, n] of counts) {
    if (n > best) {
      best = n;
      page = p;
    }
  }
  const onPage = valid.filter((h) => h.page === page);
  const lineLike = onPage.filter((h) => h.height <= SYNC_LINE_LIKE_MAX_H);
  const pool = lineLike.length > 0 ? lineLike : onPage;

  // y 聚类：按 y 排序，空隙超限断簇；取命中最多的一簇（平局取先出现的一簇，
  // 即改动起点附近）。游离的误命中自然落单，不会拖大外接框。
  const sorted = pool.slice().sort((a, b) => a.y - b.y);
  const clusters: SyncHitGeometry[][] = [];
  let cur: SyncHitGeometry[] = [];
  let curBottom = -Infinity;
  for (const h of sorted) {
    if (cur.length === 0 || h.y - curBottom <= SYNC_CLUSTER_GAP) {
      cur.push(h);
      curBottom = Math.max(curBottom, h.y + h.height);
    } else {
      clusters.push(cur);
      cur = [h];
      curBottom = h.y + h.height;
    }
  }
  if (cur.length > 0) clusters.push(cur);

  let cluster = clusters[0]!;
  for (const c of clusters) {
    if (c.length > cluster.length) cluster = c;
  }

  const x = Math.min(...cluster.map((h) => h.x));
  const y = Math.min(...cluster.map((h) => h.y));
  const right = Math.max(...cluster.map((h) => h.x + h.width));
  const bottom = Math.max(...cluster.map((h) => h.y + h.height));
  return { page, x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
}

/** 该侧在这个 hunk 里是否有真实行（纯新增没有「修改前」行） */
export function sideHasLines(hunk: SourceHunk, side: DiffSide): boolean {
  return (side === "before" ? hunk.oldRange[1] : hunk.newRange[1]) > 0;
}

/**
 * 这个改动文件值不值得做 PDF 对照（精算 + Synctex 正查）。
 * Synctex 索引里只会有 TeX 真正读进去的源文件；`build/main.log`、`refs.bib` 这类
 * 也常被提交进仓库、也会出现在改动列表里，对它们跑两侧编译是纯浪费（10–30s × 2），
 * 逐 hunk 查 Synctex 更是必然全 miss（真机日志里就是这么刷屏的）。
 */
export function isTexSource(path: string | null | undefined): boolean {
  return /\.(tex|ltx)$/i.test((path ?? "").trim());
}

/**
 * 物化目录 + 项目内相对路径 → 该侧快照里的文件绝对路径（正斜杠）。
 * Synctex 正查必须查「这一侧编译时实际读的那份文件」：用真实项目路径会命中
 * 另一侧的行号（after 是工作区、before 是暂存区/HEAD，行号并不相同）。
 */
export function matFile(dir: string | null, rel: string): string | null {
  if (!dir) return null;
  const root = dir.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return `${root}/${rel.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

/** 适合宽度的缩放：容器宽减去两侧留白，再夹到 [min, max] */
export function fitScale(availW: number, pageW: number, pad = 12, min = 0.15, max = 2): number {
  if (!Number.isFinite(availW) || !Number.isFinite(pageW) || pageW <= 0) return 1;
  const raw = (availW - pad * 2) / pageW;
  if (!Number.isFinite(raw) || raw <= 0) return min;
  return Math.min(max, Math.max(min, Number(raw.toFixed(4))));
}

/** 页码夹取（1-based；总页数未知时按 1 页算） */
export function clampPage(page: number, numPages: number): number {
  const last = numPages > 0 ? numPages : 1;
  if (!Number.isFinite(page)) return 1;
  return Math.min(last, Math.max(1, Math.round(page)));
}

export interface CardLine {
  /** 行首符号：`-` 删除 / `+` 新增 */
  sign: "-" | "+";
  /** 该侧行号（1-based） */
  no: number | null;
  text: string;
}

/**
 * 占位卡正文：草稿阶段把该侧的源码行直接摆出来（D4 换成页面裁剪图）。
 * 文本缺失（超 4 MiB / 编码不可解）时只留行号，不伪造内容。
 */
export function cardLines(
  hunk: SourceHunk,
  side: DiffSide,
  max = 12,
): { lines: CardLine[]; hidden: number } {
  const want: DiffLine["kind"] = side === "before" ? "removed" : "added";
  const lines: CardLine[] = [];
  let hidden = 0;
  for (const line of hunk.lines) {
    if (line.kind !== want) continue;
    if (lines.length >= max) {
      hidden += 1;
      continue;
    }
    const no = side === "before" ? line.oldNo : line.newNo;
    const text = (side === "before" ? line.oldText : line.newText) ?? "";
    lines.push({ sign: side === "before" ? "-" : "+", no, text });
  }
  return { lines, hidden };
}

/** 该侧改动行的行号区间文案（`12-15` / `12` / `—`） */
export function rangeText(hunk: SourceHunk, side: DiffSide): string {
  const [start, count] = side === "before" ? hunk.oldRange : hunk.newRange;
  if (count <= 0) return "—";
  return count === 1 ? `${start}` : `${start}-${start + count - 1}`;
}

export type PaneKind = "ready" | "compiling" | "failed" | "empty" | "dirty" | "idle";

/** 窗格状态（`PdfSidePane` 的入参，纯数据） */
export interface PaneStatus {
  kind: PaneKind;
  text: string;
}

export interface PaneStatusInput {
  session: ReviewSession;
  side: DiffSide;
  /** 该侧正在编译（进度键存在或会话整体在精算） */
  compiling: boolean;
  /** 未保存缓冲数：精算有保存门控，脏时不该谎报「正在编译」 */
  dirty: number;
}

/**
 * 窗格状态与文案。顺序即优先级：有 PDF 就先显示 PDF（重编译期间不闪空），
 * 再看空侧 / 单侧错误 / 编译中 / 保存门控 / 未开始。
 */
export function paneStatus({ session, side, compiling, dirty }: PaneStatusInput): PaneStatus {
  if (session.compiled[side] && session.pdfFiles[side]) {
    return { kind: "ready", text: compiling ? "重新编译中…" : "" };
  }
  if (session.emptySides[side]) {
    return {
      kind: "empty",
      text:
        side === "before"
          ? "该侧没有内容（空仓库 / 空暂存区），无法生成「修改前」PDF"
          : "工作区没有内容（文件已删除或未落盘），无法生成「修改后」PDF",
    };
  }
  const err = session.sideErrors[side];
  if (err) return { kind: "failed", text: err };
  if (session.compiled[side]) return { kind: "failed", text: "编译成功但没拿到 PDF 路径" };
  if (compiling) return { kind: "compiling", text: "正在编译…" };
  if (dirty > 0) return { kind: "dirty", text: `有 ${dirty} 个文件未保存，保存后自动开始精算` };
  return { kind: "idle", text: "尚未生成该侧 PDF" };
}

export interface CardPlacement {
  left: number;
  top: number;
  width: number;
  /** 卡片放在高亮块下方（true）还是被推到上方（false）—— 底部放不下时上翻 */
  below: boolean;
}

/** 页面上的矩形（pt，缩放前的纸张坐标）—— 高亮与卡片落点都只关心这个形状 */
export interface MarkBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function anchorMark(anchor: PdfAnchor): MarkBox {
  return { x: anchor.x, y: anchor.y, w: Math.max(anchor.w, 4), h: Math.max(anchor.h, 10) };
}

export function rectMark(rect: PdfRect): MarkBox {
  return { x: rect.x, y: rect.y, w: Math.max(rect.width, 4), h: Math.max(rect.height, 10) };
}

/**
 * 占位卡在页面坐标系里的落点（px）。默认贴在高亮块正下方；下方空间不足时翻到上方，
 * 最后整体夹进页面内 —— 卡片绝不越出纸张边界（否则会盖到窗格滚动条上）。
 */
export function cardPlacement(
  anchor: MarkBox,
  scale: number,
  cardH: number,
  pageW: number,
  pageH: number,
  pad = 8,
): CardPlacement {
  const pagePxW = Math.max(0, pageW * scale);
  const pagePxH = Math.max(0, pageH * scale);
  const width = Math.max(120, pagePxW - pad * 2);
  const maxTop = Math.max(pad, pagePxH - cardH - pad);
  const belowTop = (anchor.y + anchor.h) * scale + 6;
  const below = belowTop + cardH <= pagePxH - pad;
  const top = below ? belowTop : anchor.y * scale - cardH - 6;
  return {
    left: pad,
    top: Math.min(maxTop, Math.max(pad, top)),
    width,
    below,
  };
}

/** 会话里已定位到候选页的 (hunk, side) 数量（头部的「已定位 n/m」提示用） */
export function locatedCount(session: ReviewSession, side: DiffSide): { hit: number; total: number } {
  let hit = 0;
  let total = 0;
  for (const hunk of session.hunks) {
    if (syncLine(hunk, side) === null) continue;
    total += 1;
    if (session.anchors[anchorKey(hunk.id, side)]) hit += 1;
  }
  return { hit, total };
}
