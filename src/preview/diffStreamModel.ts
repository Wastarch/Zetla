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
  /** 裁剪区在页内的水平起点（pt）：卡片按 `ptX × scale` 把裁图对齐到版面左缘 */
  ptX: number | null;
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
    ptX: rect ? Math.max(0, rect.x - SVG_CLIP_PAD) : null,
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

// ── PDF 页切片 + 原位插卡 ────────────────────────────────────

/** 一页上要挖掉的改动带，以及插进这个缺口里的改动卡 */
export interface DiffCut {
  page: number;
  /** 页内坐标（pt，y 自页顶向下）；top === bottom 表示插在页首、不挖页 */
  top: number;
  bottom: number;
  blocks: DiffStreamBlock[];
}

/** 改动带与 after 裁图使用同一个外扩量，挖掉的正是卡片里显示的那一段 */
const CUT_PAD = SVG_CLIP_PAD;

/**
 * 可见 hunk → 每页要挖掉的改动带。
 *
 * 和 Papilot 的 paperPlan 同一个思路：after 页在改动带的 top..bottom 处切开，
 * 卡片插进缺口 —— 页面正文不会被卡片盖住，卡片高度也不会压住后文。
 * 只有「替换 after 正文」才挖页，且必须拿到 after 排版图；缺图时不挖掉原正文，
 * 而是在 after 锚点做零高度插入 —— 位置仍由排版矩形决定，卡片就地显示占位。
 *
 * 纯删除只有 before 正文，after 矩形只是删除点附近的上下文锚点：同样零高度插入，
 * 不把相邻正常正文一起挖掉。若连 after 锚点也没有，才挂到前一处改动之后；
 * 排在最前面的改动挂到第 1 页页首。
 */
export function pageDiffCuts(
  session: ReviewSession,
  pageW: number,
  maxPage = Number.POSITIVE_INFINITY,
): Map<number, DiffCut[]> {
  const cuts: DiffCut[] = [];
  let last: DiffCut | null = null;
  const pending = (block: DiffStreamBlock) => {
    if (last) last.blocks.push(block);
    else {
      last = { page: 1, top: 0, bottom: 0, blocks: [block] };
      cuts.push(last);
    }
  };
  for (const block of buildDiffStream(session, pageW)) {
    const region = session.regions.find((r) => r.hunkId === block.hunk.id);
    const rect = region?.after ?? null;
    if (!rect || rect.page < 1 || rect.page > maxPage) {
      pending(block);
      continue;
    }
    const top = Math.max(0, rect.y - CUT_PAD);
    const canReplace = block.after.hasLines && block.after.render === "crop";
    const cut: DiffCut = {
      page: rect.page,
      top,
      bottom: canReplace ? rect.y + rect.height + CUT_PAD : top,
      blocks: [block],
    };
    cuts.push(cut);
    last = cut;
  }
  // 同页重叠/挨着的改动带并成一个缺口，卡片按改动顺序排在一起
  const byPage = new Map<number, DiffCut[]>();
  for (const cut of cuts.sort((a, b) => a.page - b.page || a.top - b.top)) {
    const list = byPage.get(cut.page) ?? [];
    const prev = list[list.length - 1];
    if (prev && cut.top <= prev.bottom + 2) {
      prev.bottom = Math.max(prev.bottom, cut.bottom);
      prev.top = Math.min(prev.top, cut.top);
      prev.blocks.push(...cut.blocks);
    } else {
      list.push({ ...cut, blocks: [...cut.blocks] });
    }
    byPage.set(cut.page, list);
  }
  return byPage;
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
