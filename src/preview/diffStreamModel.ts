// Preview 内嵌差异流 · 纯数据组装（零运行时 store/IPC/DOM，Node strip-types 可直测）。
// 把 ReviewSession 的两侧裁剪图与页码组装成「修改前（红）/ 修改后（绿）」两条 band。
// 卡片正文只认排版裁图；源码行只用于判断纯新增/纯删除和保留词级差分能力，不进阅读器。
// 与 DiffTab 共用同一个会话（selectedHunkId 天然同步），这里不重复拉 hunk / 编译。
// 设计参考 docs/dev/预览面板Diff样式原型.html；内容表面例外见 UI_INVENTORY I-11。
import { diffRuns, cropKey } from "../diff/wordDiffModel.ts";
import { cardLines, type CardLine } from "../diff/pdfStageModel.ts";
import { SVG_CLIP_PAD } from "../diff/mupdfClip.ts";
import type { DiffEndpoint, DiffSide, PdfRect, ReviewMark, ReviewSession, SourceHunk } from "../types/diff.ts";

export interface DiffWord {
  text: string;
  /** true = 这一词在该侧被改动（深红/深绿高亮） */
  changed: boolean;
}

export interface DiffStreamLine {
  no: number | null;
  sign: "-" | "+";
  words: DiffWord[];
}

export interface DiffStreamBand {
  side: DiffSide;
  lines: DiffStreamLine[];
  /** 该侧排版裁剪图（dataURL）；null = 只显示占位，绝不回退源码行 */
  crop: string | null;
  /** 卡片正文的呈现方式：排版裁图 or 等待/不可用占位 */
  render: "crop" | "pending";
  /** Papilot 式词级标记：相对裁图的百分比矩形（before=被删词，after=新增词） */
  marks: ReviewMark[];
  /** 该侧 PDF 定位页码（1-based）；null = 未定位 */
  page: number | null;
  /** 该侧有真实行（纯新增的 before / 纯删除的 after 为 false） */
  hasLines: boolean;
  /**
   * 裁剪区域的 pt 宽度（region 宽 + 两侧 pad，未夹页界）：卡片按 `ptW × scale`
   * 设定裁图显示宽度，让裁图文字与页面文字同尺寸 —— 裁图才像排进 PDF 里，
   * 而不是一张贴上去的截图。null = 无裁剪区。
   */
  ptW: number | null;
}

export interface DiffStreamBlock {
  hunk: SourceHunk;
  /** 1-based 序号，与「修改 n / m」一致 */
  index: number;
  before: DiffStreamBand;
  after: DiffStreamBand;
}

// ── 词级高亮 ─────────────────────────────────────────────────

/**
 * 拆成「词」「空白」片段（保留原文，便于还原整行坐标）。
 * 中文没有词间空格：整句当一个 token 会让追加一个逗号也高亮整段，
 * 因此 CJK 按单字切、ASCII 按单词切，标点与 LaTeX 命令单独成词 —— 与
 * pdf.js 词盒（每个汉字常是独立 item）的粒度一致。
 */
function tokenize(text: string): DiffWord[] {
  const parts =
    text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9_\\]+|\s+|[\s\S]/g) ?? [];
  return parts.map((t) => ({ text: t, changed: false }));
}

/** 比对键：空白归一，避免缩进/空格宽度制造噪声；词用 tokenKey 折叠内部空白 */
function wordKey(w: DiffWord): string {
  return /^\s+$/.test(w.text) ? " " : w.text.replace(/\u00a0/g, " ").trim();
}

/** 多行的词拼成扁平数组，行间插 \n 哨兵 */
function flatten(lines: readonly CardLine[]): DiffWord[] {
  const out: DiffWord[] = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push({ text: "\n", changed: false });
    out.push(...tokenize(line.text));
  });
  return out;
}

/** 按 \n 哨兵把扁平词还原成行 */
function regroup(words: readonly DiffWord[], template: readonly CardLine[]): DiffStreamLine[] {
  if (template.length === 0) return [];
  const out: DiffStreamLine[] = [];
  let cur: DiffWord[] = [];
  let row = 0;
  for (const w of words) {
    if (w.text === "\n") {
      const line = template[row];
      out.push({ no: line?.no ?? null, sign: line?.sign ?? "+", words: cur });
      cur = [];
      row += 1;
    } else {
      cur.push(w);
    }
  }
  const last = template[row];
  out.push({ no: last?.no ?? null, sign: last?.sign ?? "+", words: cur });
  return out;
}

/**
 * 两侧行的词级差分：把 removed/added 下标映射回各自的词，标 changed。
 * 空白/标点也算词，但比对键归一，视觉上只会加深真正变化的词。
 */
export function wordDiffLines(
  beforeLines: readonly CardLine[],
  afterLines: readonly CardLine[],
): { before: DiffStreamLine[]; after: DiffStreamLine[] } {
  const a = flatten(beforeLines);
  const b = flatten(afterLines);
  const runs = diffRuns(a.map(wordKey), b.map(wordKey));
  for (const run of runs) {
    for (const i of run.deleted) if (a[i]) a[i]!.changed = true;
    for (const i of run.inserted) if (b[i]) b[i]!.changed = true;
  }
  return { before: regroup(a, beforeLines), after: regroup(b, afterLines) };
}

// ── 会话 → 流 ────────────────────────────────────────────────

function bandFor(
  session: ReviewSession,
  hunk: SourceHunk,
  side: DiffSide,
  lines: DiffStreamLine[],
  pageW?: number,
): DiffStreamBand {
  const region = session.regions.find((r) => r.hunkId === hunk.id);
  const rect = side === "before" ? region?.before : region?.after;
  const crop = session.crops[cropKey(hunk.id, side)] ?? null;
  return {
    side,
    lines,
    crop,
    render: crop ? "crop" : "pending",
    marks: session.marks[cropKey(hunk.id, side)] ?? [],
    page: rect?.page ?? null,
    hasLines: lines.length > 0,
    ptW: rect ? cropDisplayWidth(rect, pageW) : null,
  };
}

/**
 * 裁剪区域的「实际」pt 宽度：与 mupdfClip.clipGeometry 的夹取完全一致
 * （x-pad 夹到 0、x+w+pad 夹到 pageW），PNG 兜底的 cropBounds 也是同一规则。
 * 之前直接用 rect.width + 2×pad，region 靠近页缘时显示宽 > 裁剪内容宽，
 * img 被浏览器拉伸 —— 250% 缩放下裁图文字明显变形就是这个原因。
 * pageW 未知时退回未夹取值（非 PDF 纸面语境，误差可忽略）。
 */
export function cropDisplayWidth(rect: PdfRect, pageW?: number, pad = SVG_CLIP_PAD): number {
  if (!pageW || pageW <= 0) return rect.width + pad * 2;
  const x0 = Math.max(0, rect.x - pad);
  const x1 = Math.min(pageW, rect.x + rect.width + pad);
  return Math.max(1, x1 - x0);
}

// 导言区（\documentclass 到 \begin{document} 之间）的配置改动不属于「正文排版差异」，
// 右侧差异面板不展示：它们没有可对照的 PDF 正文位置，贴出来只会把阅读流冲散。
const DOCUMENT_BEGIN = /\\begin\s*\{\s*document\s*\}/;
const PREAMBLE_COMMAND =
  /^\s*\\(documentclass|usepackage|RequirePackage|input|include|newcommand|renewcommand|providecommand|DeclareMathOperator|newenvironment|newtheorem|title|author|date|thanks|address|email|hypersetup|geometry|setlength|addtolength|pagestyle|fancyhdr|bibliographystyle|bibliography|graphicspath|setcounter|usetikzlibrary|lstset|setmonofont|setmainfont|setsansfont|PassOptionsToPackage|DeclareOption|ProcessOptions|def|let)\b/i;

/** 一处 hunk 是否只是导言区配置（或就是 \begin{document} 那一行） */
export function isPreambleHunk(hunk: SourceHunk): boolean {
  const texts = hunk.lines
    .flatMap((line) => [line.oldText, line.newText])
    .filter((text): text is string => !!text && !!text.trim());
  if (texts.length === 0) return false;
  if (texts.some((text) => DOCUMENT_BEGIN.test(text))) return true;
  return texts.every(
    (text) => PREAMBLE_COMMAND.test(text) || /^\s*(?:%.*)?$/.test(text) || /^\s*[{}]\s*$/.test(text),
  );
}

/** 右侧面板实际展示的 hunk：导言区配置不进对照卡流 */
export function visibleHunks(session: ReviewSession): SourceHunk[] {
  return session.hunks.filter((hunk) => !isPreambleHunk(hunk));
}

/** 会话的可见 hunk 按顺序展开成改动块；空会话返回空数组。
 *  pageW（PDF pt 页宽）用于把裁剪区宽度夹进页界 —— 与 MuPDF 裁剪同规则，
 *  裁图按 `ptW × scale` 显示时文字才不会在页缘被拉伸。 */
export function buildDiffStream(session: ReviewSession, pageW?: number): DiffStreamBlock[] {
  return visibleHunks(session).map((hunk, i) => {
    const before = cardLines(hunk, "before");
    const after = cardLines(hunk, "after");
    const diff = wordDiffLines(before.lines, after.lines);
    return {
      hunk,
      index: i + 1,
      before: bandFor(session, hunk, "before", diff.before, pageW),
      after: bandFor(session, hunk, "after", diff.after, pageW),
    };
  });
}

/** band 的展示页码文案（与原型「修改 1 / main.tex : 21」配套） */
export function bandPageText(band: DiffStreamBand): string {
  if (band.page) return `第 ${band.page} 页`;
  return band.side === "before" ? "无对应位置" : "未定位";
}

/** 改动条带在「修改后」整页上的落点（pt，y 自页顶向下） */
export interface InlinePlacement {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 把任一来源的矩形（精算 region / 主 PDF Synctex 命中）统一成条带落点。
 *
 * 卡片宽度恒等于纸宽（x=0、width=pageW）：修改框是长在纸面上的一整条，
 * 与纸张同宽、随缩放同步伸缩 —— 卡内裁图按 `ptW × scale` 显示，任何缩放
 * 档位下文字都与页面正文同字号，也不会再越过纸缘。
 */
export function placementFromRect(
  rect: { page: number; x: number; y: number; width: number; height: number },
  pageW: number,
): InlinePlacement {
  return {
    page: rect.page,
    x: 0,
    y: rect.y,
    width: Math.max(12, pageW),
    height: Math.max(rect.height, 12),
  };
}

/**
 * 优先用词级精算给出的 `region.after` 矩形；纯删除等没有 after 的情况退回
 * 精算的 Synctex 锚点；两者都没有（双侧精算未命中/未跑完）时用主 PDF 的
 * Synctex 正查结果 `fallback` —— 右侧显示的就是工作区当前 PDF，源码行号
 * 和它是一一对应的，不必等两侧快照编译完也能把红绿条带放回原位。
 */
export function inlinePlacement(
  session: ReviewSession,
  hunkId: string,
  pageW: number,
  fallback?: InlinePlacement | null,
): InlinePlacement | null {
  const region = session.regions.find((r) => r.hunkId === hunkId);
  if (region?.after) return placementFromRect(region.after, pageW);
  const anchor = session.anchors[`${hunkId}:after`];
  if (anchor) {
    return placementFromRect(
      { page: anchor.page, x: anchor.x, y: anchor.y, width: anchor.w, height: anchor.h },
      pageW,
    );
  }
  return fallback ?? null;
}

// ── PDF 原位置内嵌 ──────────────────────────────────────────

export interface InlineDiffItem {
  block: DiffStreamBlock;
  page: number;
  x: number;
  y: number;
  width: number;
  /** 估算高度（pt）：只用于把相邻改动并到同一张卡，真实高度由 DOM 决定 */
  height: number;
}

export interface InlineDiffGroup {
  page: number;
  x: number;
  y: number;
  width: number;
  items: InlineDiffItem[];
}

/**
 * 可见 hunk → 落在 PDF 页上的原位条目。优先用 after 侧精算矩形；纯删除没有 after 时
 * 退回 before 矩形（页码按该侧记）。没有 region 的 hunk 不硬塞框，左侧源码仍可操作。
 */
export function inlineDiffItems(session: ReviewSession, pageW: number): InlineDiffItem[] {
  const out: InlineDiffItem[] = [];
  for (const block of buildDiffStream(session, pageW)) {
    const region = session.regions.find((r) => r.hunkId === block.hunk.id);
    const rect = region?.after ?? region?.before;
    if (!rect) continue;
    const p = placementFromRect(rect, pageW);
    out.push({ block, page: p.page, x: p.x, y: p.y, width: p.width, height: p.height });
  }
  return out;
}

/**
 * 同页相邻的改动并成一张卡，避免两张原位卡的绝对定位互相压盖。
 * 只按 y 排序与合并；x 统一铺到页边距，卡内仍是 before / after 上下堆叠。
 */
export function groupInlineDiffs(items: readonly InlineDiffItem[], gap = 36): InlineDiffGroup[] {
  const sorted = [...items].sort((a, b) => a.page - b.page || a.y - b.y);
  const out: InlineDiffGroup[] = [];
  for (const item of sorted) {
    const cur = out[out.length - 1];
    const curBottom = cur
      ? cur.y + cur.items.reduce((h, i) => h + Math.max(i.height, 36), 0)
      : -Infinity;
    if (!cur || cur.page !== item.page || item.y > curBottom + gap) {
      out.push({
        page: item.page,
        x: Math.min(...[cur?.x ?? item.x, item.x]),
        y: item.y,
        width: Math.max(...[cur?.width ?? item.width, item.width]),
        items: [item],
      });
    } else {
      cur.items.push(item);
      cur.x = Math.min(cur.x, item.x);
      cur.width = Math.max(cur.width, item.width);
    }
  }
  return out;
}

/**
 * 预览面板能否用这个会话渲染差异流。
 * 左侧 DiffTab 建立的 activeId 必须按 path + endpoint 双重校验，才不会把上一次的会话
 * 或 v1 提交 diff 误显示成当前文件的排版差异。
 * U2b：提交 PDF 对照也带 commit 字段（用于标签），但它有 sessionId；
 * 有 sessionId 时以会话 id 为准并放行 commit，无 sessionId 的 commit 仍是 v1，必须拒绝。
 */
export function sessionMatchesPreview(
  session: ReviewSession | null,
  input: {
    path: string;
    endpoint: DiffEndpoint;
    commit?: string | null;
    sessionId?: string | null;
  } | null,
): boolean {
  if (!session || !input) return false;
  if (input.sessionId) {
    if (session.id !== input.sessionId) return false;
  } else if (input.commit) {
    return false;
  }
  return session.path === input.path && session.meta.endpoint === input.endpoint;
}
