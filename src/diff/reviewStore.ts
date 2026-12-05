// Diff 审阅 · 会话表 store（zustand）。D0 落地，D1 起由 DiffTab/SourceDiffView 消费。
// 职责：会话表（buffer 只持 sessionId）、选中 hunk/region、阶段、动作分发。
// 边界：本 store 是唯一知道「端点 → 拉哪个命令」的地方；视图层不直接调 Git API。
// D2：新增精算编排（物化双侧 + 独立编译通道 + 缓存回执）与事件桥；
//     编译事件带 (sessionId, side)，进度按 `${sessionId}:${side}` 分键存放，绝不串台。
// D3：精算改为「进审阅即触发」（ensureRefined + 指纹去重），并为每个 (hunk, side)
//     用 Synctex 正查候选页；查询必须打在该侧物化目录里的那份文件上（行号才属于该侧）。
// D4：候选页改走批量命令（一次 IPC 查完一侧）；两侧 PDF 就绪后用 pdf.js 取词、
//     Worker 做词级比对 → 每个 hunk 一条精确区域 + 两侧裁剪图，阶段抬到 precise。
// D5：比对前先做页指纹对齐（插页不再让后面整片错位）；词级比对没找到变化时用像素
//     兜底（纯公式/插图页也能出高亮框）；操作条接 hunk 级暂存/还原，AI 落盘恒 not supported。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §3 / §4 / §6 / §9。
import { create } from "zustand";
import { diffApi, projectApi, synctexApi } from "@/ipc/invoke";
import { RustEvents, onKernelEvent } from "@/ipc/events";
import { resolveRecipeSelection } from "@/compile/recipePicker";
import { useBuffersStore } from "@/editor/useBuffers";
import { useSettingsStore } from "@/core/settings";
import { useProjectStore } from "@/project/useProject";
import { gitErrorText } from "@/modules/git/gitClient";
import { publishGitMutation } from "@/modules/git/gitMutations";
import {
  commitDiffLabels,
  commitDiffSessionId,
  isCommitDiffEndpoint,
} from "./commitDiffModel";
import { addedFileHunks, buildHunks, parseHunkRanges, splitTextLines } from "./hunkModel";
import { applyCompileResult, emptySideText, markSideEmpty } from "./refineModel";
import { anchorKey, contextLines, isTexSource, matFile, mergeSyncHits, syncLines } from "./pdfStageModel";
import { buildRegions, buildWordMarks, cropJobsForRegions, refineRegions, type Box, type ChangeGroup, type WordBox } from "./wordDiffModel";
import { runWordDiff } from "./wordDiffRunner";
import {
  alignPageBags,
  identityPairs,
  pairForPage,
  relevantPairs,
  type PagePair,
} from "./pageAlign";
import {
  bagWords,
  changedTokens,
  marksFromAlignment,
  tokenizePages,
  type DocAlignResult,
} from "./docAlignModel";
import { runDocAlign } from "./docAlignRunner";
import { nearestPixelBox } from "./pixelDiff";
import { actionDoneText, actionKey, sessionHunkActions, type HunkAction } from "./actionModel";
import {
  cropDataUrl,
  loadPdf,
  loadPdfBytes,
  pageSize,
  pageWords,
  pixelChangeBoxes,
  renderPageCanvas,
  type PdfHandle,
} from "./pdfText";
import { runMuPDFClips } from "./mupdfSvgRunner";
import type { MuPDFClipJob, MuPDFClipPage } from "./mupdfClip";
import type { CompileResult } from "@/types/compile";
import type { PagePair as WordDiffPair } from "./wordDiff.worker";
import type { PDFDocumentProxy } from "@/preview/pdfjs";
import type {
  DiffCompileFinished,
  DiffCompileProgress,
  DiffEndpoint,
  DiffSide,
  DiffSource,
  PdfAnchor,
  PdfRegion,
  ReviewAction,
  ReviewSession,
  SourceHunk,
} from "@/types/diff";

/** 单侧一次最多查多少个 hunk 的候选页（纯插入/大改动文件防止 IPC 风暴；D4 已走批量命令） */
const LOCATE_LIMIT = 60;

/** 单侧一次 Synctex 批量查询的行数上限（整段改动按行查，防止长文把 batch 撑爆） */
const SYNC_LINE_BUDGET = 400;

/** 第二轮「上下文行兜底锚定」的总行数上限：新增行没有行盒时用邻近上下文找回位置 */
const CONTEXT_SYNC_LINE_BUDGET = 160;

/** 词级比对最多处理多少页（一处审阅的改动通常落在几页内；超出的页不做裁剪） */
const PRECISE_PAGE_LIMIT = 24;

/** 整本取词上限：超过这个页数不做整本取词（成本高于收益），
 *  页对齐退回按页码恒等、D6 全文对齐跳过（局部词级标记仍可用） */
const PAGE_FULL_TEXT_LIMIT = 120;

/** 像素兜底最多渲染多少对页（每对两页 0.5 倍渲染 ≈ 几十毫秒） */
const PIXEL_FALLBACK_PAGES = 6;

/** 操作条提示的停留时长（成功/失败各一句，够了就自己消失） */
const ACTION_NOTICE_MS = 5000;

/** 打开一次审阅所需的最小输入（DiffTab 从 buffer 载荷还原成它） */
export interface ReviewSessionInput {
  root: string;
  /** 项目内相对路径 */
  path: string;
  endpoint: DiffEndpoint;
  /** 缺省 git；ai 会话（P3 起）影响操作条文案 */
  source?: DiffSource;
  /** 未跟踪文件：git diff 无输出，回读磁盘内容整文件按新增处理 */
  untracked?: boolean;
  /** U2b：提交对照的父提交 oid（根提交空串） */
  baseOid?: string;
  /** U2b：提交对照的目标提交 oid */
  targetOid?: string;
}

/** 动作分发回执：D5 之前恒为拒绝（不做 AI/暂存落盘） */
export interface ReviewActionResult {
  ok: boolean;
  reason: string;
}

interface ReviewState {
  /** sessionId → 会话；buffer 只存 id，关标签页不必立刻清理（同一文件可重开） */
  sessions: Record<string, ReviewSession>;
  /** 最近一次载入的会话；DiffTab 载荷缺 sessionId 时用它兜底 */
  activeId: string | null;
  selectedHunkId: string | null;
  selectedRegionId: string | null;
  /** 左右联动滚动开关（默认开，UI 可关） */
  syncScroll: boolean;
  /** D2：精算进度，key = `${sessionId}:${side}`（事件带 side，before/after 各记各的） */
  progress: Record<string, DiffCompileProgress>;
  /** D2：正在精算的会话（防重复触发；同一会话只允许一次 refine 在跑） */
  refining: Record<string, boolean>;
  /** D3：自动精算去重 —— key=sessionId，值=精算指纹（端点 + hunk 集合）；同指纹不重复烧 CPU */
  refineFingerprint: Record<string, string>;
  /** D4：词级比对进行中（两侧 PDF 就绪后跑一次；避免事件与手动重试并发） */
  preciseBusy: Record<string, boolean>;
  /** D4：已算过 precise 的指纹（hunk 集合 + 锚点集合）。
   * 锚点是在两侧编译各自完成后**分别**补齐的，若只按 hunk 指纹去重，
   * 先跑的那次会带着半套锚点收工、把后面补来的锚点全挡掉。
   */
  preciseFingerprint: Record<string, string>;
  /** D5：hunk 操作进行中（暂存/还原是改盘操作，防连点） */
  actionBusy: Record<string, boolean>;
  /** D5：操作条结果提示（按会话分键，切文件不串台；几秒后自动消失） */
  actionNotice: Record<string, { ok: boolean; text: string }>;
  /** 建立/刷新会话并立即拉粗结果（hunk 秒出）；失败也会返回带 error 的会话 */
  startSession: (input: ReviewSessionInput) => Promise<ReviewSession>;
  /**
   * D2：后台精算（物化双侧 → 编译双侧）。D3 起由 `ensureRefined` 自动调用，
   * 也是窗格「重新编译」按钮的入口。
   */
  refine: (id: string) => Promise<void>;
  /** D3：进审阅即触发（设计 §3）；同指纹已跑过则跳过，失败重试走 refine */
  ensureRefined: (id: string) => Promise<void>;
  /** D3：补全该侧所有 hunk 的 Synctex 候选页（已有锚点跳过；单点失败不阻断其余） */
  locateSide: (id: string, side: DiffSide) => Promise<void>;
  /**
   * D4：词级比对 + 裁剪图。两侧 PDF 都就绪时把粗结果抬到 precise：
   * 每页只取一次词、只渲染一次整页图，再按 hunk 的近邻改动块切图。
   */
  precise: (id: string) => Promise<void>;
  /** D4：两侧编译完成即触发一次（同指纹不重复；进行中不重入） */
  ensurePrecise: (id: string) => Promise<void>;
  /** 取消该会话两侧的精算（只杀自己的子进程） */
  cancelRefine: (id: string) => Promise<void>;
  /** 事件桥写入：合并一侧编译结果（缓存回执与 finished 事件共用同一路径） */
  ingestCompileResult: (id: string, side: DiffSide, result: CompileResult) => void;
  /** 事件桥写入：单侧进度行 */
  ingestProgress: (p: DiffCompileProgress) => void;
  selectHunk: (id: string | null) => void;
  selectRegion: (id: string | null) => void;
  setSyncScroll: (on: boolean) => void;
  /** D5：只暂存这一块改动（git apply 到索引，不动工作区与其它 hunk） */
  stageHunk: (sessionId: string, hunkId: string) => Promise<ReviewActionResult>;
  /**
   * D5：只还原这一块改动。
   * 未暂存视角 = 丢弃工作区的这一块；已暂存视角 = 取消暂存这一块（工作区不动）。
   */
  restoreHunk: (sessionId: string, hunkId: string) => Promise<ReviewActionResult>;
  /** D5：AI 会话的接受/拒绝入口（后端恒 not supported，前端按回执提示） */
  requestAction: (sessionId: string, action: ReviewAction) => Promise<ReviewActionResult>;
  closeSession: (id: string) => void;
}

/** 会话 id：同一 (来源, 端点, 路径) 复用同一会话，重复点同一文件不堆会话 */
export function reviewSessionId(input: ReviewSessionInput): string {
  // 提交会话必须按 (base, target, path) 分键：同一文件换提交不能复用旧锚点与裁剪图
  if (isCommitDiffEndpoint(input.endpoint)) {
    return commitDiffSessionId({
      path: input.path,
      baseOid: input.baseOid,
      targetOid: input.targetOid,
    });
  }
  return `${input.source ?? "git"}:${input.endpoint}:${input.path}`;
}

/**
 * 两侧标签。端点字符串沿用设计文档，差异口径按 git 语义：
 * worktree-vs-head = 工作区 vs 暂存区、index-vs-head = 暂存区 vs HEAD。
 */
function labelsFor(input: ReviewSessionInput): { baseLabel: string; targetLabel: string } {
  if (isCommitDiffEndpoint(input.endpoint)) {
    return commitDiffLabels(input.baseOid, input.targetOid);
  }
  return input.endpoint === "index-vs-head"
    ? { baseLabel: "HEAD", targetLabel: "暂存区" }
    : { baseLabel: "暂存区", targetLabel: "工作区" };
}

function joinRel(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${rel.replace(/\\/g, "/")}`;
}

/** 粗结果：未跟踪走 read_file 合成新增 hunk，其余走 git_diff_hunks（Rust 已按侧解码） */
async function loadHunks(input: ReviewSessionInput): Promise<{ hunks: SourceHunk[]; error: string | null }> {
  if (input.untracked) {
    const doc = await projectApi.readFile(joinRel(input.root, input.path));
    return { hunks: addedFileHunks(input.path, splitTextLines(doc.content)), error: null };
  }
  const raw = await diffApi.hunks(
    input.root,
    input.path,
    input.endpoint,
    input.baseOid,
    input.targetOid,
  );
  if (raw.binary) {
    return { hunks: [], error: "二进制文件：不做行级差异比对" };
  }
  return {
    hunks: buildHunks(input.path, parseHunkRanges(raw.headers), raw.before, raw.after),
    error: null,
  };
}

export const useReviewStore = create<ReviewState>((set, get) => ({
  sessions: {},
  activeId: null,
  selectedHunkId: null,
  selectedRegionId: null,
  syncScroll: true,
  progress: {},
  refining: {},
  refineFingerprint: {},
  preciseBusy: {},
  preciseFingerprint: {},
  actionBusy: {},
  actionNotice: {},

  startSession: async (input) => {
    const id = reviewSessionId(input);
    const { baseLabel, targetLabel } = labelsFor(input);
    // 同一会话重拉（改盘/切端点回来）时先沿用旧内容：刷新期间视图不闪空，
    // 新结果到达后整体替换。首次打开时这些字段自然是空。
    const previous = get().sessions[id];
    const sameEndpoint = previous && previous.meta.endpoint === input.endpoint;
    const base: ReviewSession = {
      id,
      root: input.root,
      path: input.path,
      untracked: !!input.untracked,
      meta: {
        source: input.source ?? "git",
        baseLabel,
        targetLabel,
        generatedAt: new Date().toISOString(),
        stage: "coarse",
        endpoint: input.endpoint,
        ...(isCommitDiffEndpoint(input.endpoint)
          ? { baseOid: input.baseOid ?? "", targetOid: input.targetOid ?? "" }
          : {}),
      },
      hunks: previous?.hunks ?? [],
      // 精确区域与裁剪图都是 anchors 的派生结果：换端点就整批作废
      regions: sameEndpoint ? (previous?.regions ?? []) : [],
      crops: sameEndpoint ? (previous?.crops ?? {}) : {},
      marks: sameEndpoint ? (previous?.marks ?? {}) : {},
      pdfs: sameEndpoint ? (previous?.pdfs ?? { before: null, after: null }) : { before: null, after: null },
      pdfFiles: sameEndpoint
        ? (previous?.pdfFiles ?? { before: null, after: null })
        : { before: null, after: null },
      compiled: sameEndpoint
        ? (previous?.compiled ?? { before: false, after: false })
        : { before: false, after: false },
      // 换端点 = 换两侧内容：旧物化目录/锚点必须失效，否则会拿 before(暂存区) 的
      // 候选页去标 after(HEAD) 的 PDF
      matDirs: sameEndpoint ? (previous?.matDirs ?? { before: null, after: null }) : { before: null, after: null },
      anchors: sameEndpoint ? (previous?.anchors ?? {}) : {},
      sideErrors: { before: null, after: null },
      emptySides: { before: false, after: false },
      preciseError: null,
      error: null,
    };
    // 先落会话：右栏/头部的样式与阶段指示立刻可渲染，不等 IPC
    set((s) => ({ sessions: { ...s.sessions, [id]: base }, activeId: id }));
    try {
      const { hunks, error } = await loadHunks(input);
      const session: ReviewSession = { ...base, hunks, error };
      set((s) => ({ sessions: { ...s.sessions, [id]: session }, activeId: id }));
      return session;
    } catch (err) {
      // 粗结果失败：保留会话（stage 仍是 coarse），错误文案交给视图提示，允许重试
      const session: ReviewSession = { ...base, error: gitErrorText(err) };
      set((s) => ({ sessions: { ...s.sessions, [id]: session }, activeId: id }));
      return session;
    }
  },

  // ── D2/D3：精算编排 ───────────────────────────────────────────
  // 顺序固定 before → after：after 侧要快照工作区，先编 before 能让缓存与失败提示更早出现。
  refine: async (id) => {
    const session = get().sessions[id];
    if (!session || get().refining[id]) return;
    // 显式「重新编译」也走这里：非 TeX 源文件不做对照（与 ensureRefined 同口径）
    if (!isTexSource(session.path)) return;
    // 记指纹：自动触发看过这个指纹就不再重复（显式「重新编译」会走本函数重新记录）
    const fp = refineFingerprintOf(session);
    set((s) => ({ refineFingerprint: { ...s.refineFingerprint, [id]: fp } }));
    const { root, tree } = useProjectStore.getState();
    if (!root || !tree?.mainFile) {
      patchSession(set, id, (s) => ({ ...s, error: "未识别主文件，无法精算（请在项目配置里指定 mainFile）" }));
      return;
    }
    // 保存门控（设计 §5）：只有工作区/暂存区端点才取工作区快照；U2b 提交对照的两侧
    // 都来自 Git 对象库，脏缓冲与快照无关，不该把「查看历史 PDF」挡住。
    const dirty = useBuffersStore.getState().dirtyCount();
    if (!isCommitDiffEndpoint(session.meta.endpoint) && dirty > 0) {
      patchSession(set, id, (s) => ({ ...s, error: `有 ${dirty} 个文件未保存，精算前请先保存` }));
      return;
    }
    const build = useSettingsStore.getState().settings.build;
    const engine = build.engine === "auto" ? tree.engine || "xelatex" : build.engine;
    // 与 startCompile 同口径：当前流程（localStorage）→ 设置页默认 → 后端内置 latexmk
    const recipe = resolveRecipeSelection(undefined, build.defaultRecipe);

    set((s) => ({
      refining: { ...s.refining, [id]: true },
      progress: clearProgress(s.progress, id),
    }));
    // 重编译后锚点/区域都会重建：precise 指纹一并作废，否则新锚点会被旧指纹挡住
    set((s) => {
      const preciseFingerprint = { ...s.preciseFingerprint };
      delete preciseFingerprint[id];
      return { preciseFingerprint };
    });
    patchSession(set, id, (s) => ({
      ...s,
      error: null,
      // 重编译 = 两侧内容可能全变：锚点（页码/坐标）与由它派生的精确区域一起作废
      anchors: {},
      regions: [],
      crops: {},
      marks: {},
      preciseError: null,
      sideErrors: { before: null, after: null },
      emptySides: { before: false, after: false },
      meta: { ...s.meta, stage: "refining" },
    }));

    for (const side of ["before", "after"] as const) {
      try {
        const mat = await diffApi.materialize(
          root,
          id,
          side,
          session.meta.endpoint,
          session.meta.baseOid,
          session.meta.targetOid,
        );
        // 物化目录要记下来：Synctex 正查必须查「这一侧编译时读的那份文件」
        patchSession(set, id, (s) => ({
          ...s,
          matDirs: { ...s.matDirs, [side]: mat.dir },
        }));
        if (mat.empty) {
          patchSession(set, id, (s) => ({ ...markSideEmpty(s, side), error: emptySideText(side) }));
          continue;
        }
        const ack = await diffApi.compile({
          root,
          sessionId: id,
          side,
          mainFile: tree.mainFile,
          engine,
          recipe,
          endpoint: session.meta.endpoint,
          baseOid: session.meta.baseOid,
          targetOid: session.meta.targetOid,
        });
        // 命中缓存：回执已带 result，直接走同一合并路径（不等事件）
        if (ack.cached && ack.result) {
          get().ingestCompileResult(id, side, ack.result);
        }
      } catch (err) {
        // 物化/编译命令本身失败（不是编译错误）：粗结果保留，阶段回退
        const text = gitErrorText(err);
        patchSession(set, id, (s) => ({
          ...s,
          error: text,
          sideErrors: { ...s.sideErrors, [side]: text },
          meta: { ...s.meta, stage: "coarse" },
        }));
      }
    }
    set((s) => ({ refining: { ...s.refining, [id]: false } }));
  },

  ensureRefined: async (id) => {
    const session = get().sessions[id];
    if (!session || get().refining[id]) return;
    // 没有 hunk 就没有可对照的内容：跑两次编译纯属浪费
    if (session.hunks.length === 0) return;
    // 非 TeX 源文件（build/main.log、refs.bib…）不做 PDF 对照：synctex 里不会有它，
    // 编译两次只为了拿一份与本次改动无关的 PDF
    if (!isTexSource(session.path)) return;
    if (get().refineFingerprint[id] === refineFingerprintOf(session)) return;
    await get().refine(id);
  },

  locateSide: async (id, side) => {
    const session = get().sessions[id];
    if (!session) return;
    const pdf = session.pdfFiles[side];
    const dir = session.matDirs[side];
    if (!pdf || !dir) return;
    const file = matFile(dir, session.path);
    if (!file) return;

    const query = async (
      items: { hunk: SourceHunk; lines: number[] }[],
    ): Promise<Record<string, PdfAnchor>> => {
      const found: Record<string, PdfAnchor> = {};
      if (items.length === 0) return found;
      const hits = await synctexApi.batchView(
        pdf,
        items.flatMap((item) => item.lines.map((line) => ({ file, line }))),
      );
      let cursor = 0;
      for (const item of items) {
        const merged = mergeSyncHits(hits.slice(cursor, cursor + item.lines.length));
        cursor += item.lines.length;
        if (merged) found[anchorKey(item.hunk.id, side)] = merged;
      }
      return found;
    };

    // 第一轮：改动行（覆盖整段改动，不只首行）
    const primary: { hunk: SourceHunk; lines: number[] }[] = [];
    let budget = SYNC_LINE_BUDGET;
    for (const hunk of session.hunks.slice(0, LOCATE_LIMIT)) {
      if (session.anchors[anchorKey(hunk.id, side)]) continue;
      const lines = syncLines(hunk, side).slice(0, budget);
      if (lines.length === 0) continue;
      budget -= lines.length;
      primary.push({ hunk, lines });
      if (budget <= 0) break;
    }

    const found: Record<string, PdfAnchor> = {};
    try {
      Object.assign(found, await query(primary));

      // 第二轮：改动行没几何（新增行常是零尺寸 glue）时，用最近的上下文行找回同一段排版。
      // 位置由上下文行盒给出，新增/删除的文字再由词级改动块并进 region。
      const secondary: { hunk: SourceHunk; lines: number[] }[] = [];
      let contextBudget = CONTEXT_SYNC_LINE_BUDGET;
      for (const hunk of session.hunks.slice(0, LOCATE_LIMIT)) {
        const key = anchorKey(hunk.id, side);
        if (found[key] || session.anchors[key]) continue;
        const lines = contextLines(hunk, side).slice(0, contextBudget);
        if (lines.length === 0) continue;
        contextBudget -= lines.length;
        secondary.push({ hunk, lines });
        if (contextBudget <= 0) break;
      }
      if (secondary.length > 0) Object.assign(found, await query(secondary));
    } catch {
      // 没有 .synctex.gz（自定义流程关掉了 synctex）或 IPC 失败：整侧放弃锚点，
      // 但仍推进 precise，让视图明确降级（卡片退到页首/源码），不卡在「对照中」。
      void get().ensurePrecise(id);
      return;
    }

    if (Object.keys(found).length > 0) {
      set((s) => {
        const cur = s.sessions[id];
        if (!cur) return s;
        return {
          sessions: { ...s.sessions, [id]: { ...cur, anchors: { ...cur.anchors, ...found } } },
        };
      });
    }
    // 两侧都锚定完了才谈得上词级比对（precise 内部还会再判一次两侧 PDF）
    void get().ensurePrecise(id);
  },

  // ── D4：词级比对 + 裁剪图 ─────────────────────────────────────
  precise: async (id) => {
    const session = get().sessions[id];
    if (!session || get().preciseBusy[id]) return;
    const pdfBefore = session.pdfFiles.before;
    const pdfAfter = session.pdfFiles.after;
    if (!pdfBefore || !pdfAfter) return;
    if (!isTexSource(session.path)) return;
    if (session.hunks.length === 0) return;

    // 只算锚点涉及的页：整本比对没有意义（也慢）。两侧分开收集 —— 页对齐后同一处改动
    // 在两侧的页码可能不同
    const beforePages = new Set<number>();
    const afterPages = new Set<number>();
    for (const hunk of session.hunks) {
      const b = session.anchors[anchorKey(hunk.id, "before")];
      const a = session.anchors[anchorKey(hunk.id, "after")];
      if (b) beforePages.add(b.page);
      if (a) afterPages.add(a.page);
    }
    if (beforePages.size === 0 && afterPages.size === 0) {
      // 记下指纹：没有锚点时每次事件都重算一遍没有意义；锚点补上来后指纹变化会自然重跑
      set((s) => ({
        preciseFingerprint: { ...s.preciseFingerprint, [id]: preciseFingerprintOf(session) },
      }));
      patchSession(set, id, (s) => ({
        ...s,
        preciseError: "没有可对照的位置（Synctex 未命中，或该文件没被 TeX 读入）",
      }));
      return;
    }

    const fingerprint = preciseFingerprintOf(session);
    set((s) => ({
      preciseBusy: { ...s.preciseBusy, [id]: true },
      preciseFingerprint: { ...s.preciseFingerprint, [id]: fingerprint },
    }));
    let before: PdfHandle | null = null;
    let after: PdfHandle | null = null;
    try {
      [before, after] = await Promise.all([loadPdf(pdfBefore), loadPdf(pdfAfter)]);
      const docBefore = before.doc;
      const docAfter = after.doc;

      // D5 页对齐：插页会把后面整体推后一页，不能假设「同页码 = 同一页」
      const { align, wordsOf, beforePages: allBefore, afterPages: allAfter } =
        await alignDocuments(docBefore, docAfter);
      // D6：全文 token 流与对齐 Worker 先跑起来，和下面的逐页词级比对并行
      const beforeTokens = allBefore ? tokenizePages(allBefore) : [];
      const afterTokens = allAfter ? tokenizePages(allAfter) : [];
      const docAlignTask: Promise<DocAlignResult | null> =
        beforeTokens.length > 0 || afterTokens.length > 0
          ? runDocAlign(beforeTokens, afterTokens)
          : Promise.resolve(null);
      const pairs = relevantPairs(align, beforePages, afterPages)
        .filter((p) => p.beforePage <= docBefore.numPages && p.afterPage <= docAfter.numPages)
        .slice(0, PRECISE_PAGE_LIMIT);

      // 逐对页取两侧词盒（按对齐结果，不再是同页码）
      const queue: WordDiffPair[] = [];
      for (const pair of pairs) {
        const [beforeWords, afterWords] = await Promise.all([
          wordsOf("before", pair.beforePage),
          wordsOf("after", pair.afterPage),
        ]);
        queue.push({
          beforePage: pair.beforePage,
          afterPage: pair.afterPage,
          before: [...beforeWords],
          after: [...afterWords],
        });
      }
      const changes = await runWordDiff(queue);
      const docAlign = await docAlignTask;
      // 两侧分开索引：3→4 与 4→5 同时存在时，一张按页码索引的表会互相覆盖
      const beforeGroups = new Map<number, ChangeGroup[]>();
      const afterGroups = new Map<number, ChangeGroup[]>();
      const beforeWords = new Map<number, readonly WordBox[]>();
      const afterWords = new Map<number, readonly WordBox[]>();
      for (const c of changes) {
        beforeGroups.set(c.beforePage, c.groups);
        afterGroups.set(c.afterPage, c.groups);
      }
      for (const pair of queue) {
        beforeWords.set(pair.beforePage, pair.before);
        afterWords.set(pair.afterPage, pair.after);
      }
      // 页尺寸缓存：裁剪区收敛、MuPDF 裁剪与词级标记共用
      const sizeCache = new Map<string, { w: number; h: number }>();
      const ensureSize = async (side: DiffSide, page: number) => {
        const key = `${side}:${page}`;
        let size = sizeCache.get(key);
        if (!size) {
          size = await pageSize(side === "before" ? docBefore : docAfter, page);
          sizeCache.set(key, size);
        }
        return size;
      };
      for (const pair of queue) {
        await Promise.all([ensureSize("before", pair.beforePage), ensureSize("after", pair.afterPage)]);
      }
      // 某一侧 Synctex 没命中时用页对齐 + 词级改动块补位
      const pairPage = (side: DiffSide, page: number): number | null => {
        const pair = pairForPage(align, side, page);
        return (side === "before" ? pair?.afterPage : pair?.beforePage) ?? null;
      };
      let regions = buildRegions(session.hunks, session.anchors, beforeGroups, afterGroups, pairPage);

      // D5 像素兜底：纯公式/插图页几乎没有文字项，词级比对找不到变化 —— 用位图再试一次
      regions = await applyPixelFallback(docBefore, docAfter, regions, session, align);

      // D6：裁剪区收敛到「整行 + 版心列宽」。锚点行盒/词盒并集只是粗定位，
      // 直接裁会从行中间开始、只框住几个词；收敛后裁图与页面正文同版心。
      // 全文词盒可用时覆盖所有页（含插页/删页上的 region）；超长文档退回锚点页的词盒。
      const refineBefore = allBefore
        ? new Map<number, readonly WordBox[]>(allBefore.map((words, i) => [i + 1, words] as const))
        : beforeWords;
      const refineAfter = allAfter
        ? new Map<number, readonly WordBox[]>(allAfter.map((words, i) => [i + 1, words] as const))
        : afterWords;
      const regionPages = new Set<string>();
      for (const region of regions) {
        if (region.before) regionPages.add(`before:${region.before.page}`);
        if (region.after) regionPages.add(`after:${region.after.page}`);
      }
      await Promise.all(
        [...regionPages].map(async (key) => {
          const [side, page] = key.split(":");
          try {
            await ensureSize(side as DiffSide, Number(page));
          } catch {
            // 单页取尺寸失败：该侧保持原矩形，不影响其它区域
          }
        }),
      );
      regions = refineRegions(regions, { before: refineBefore, after: refineAfter }, (side, page) =>
        sizeCache.get(`${side}:${page}`) ?? null,
      );

      // 裁剪：有 Synctex 锚点的两侧都出图（typeset=false 时退回锚点行盒），
      // 不再让「词级比对没找到变化」把卡片打回源码行。按 side:page 归组，同页只处理一次。
      const jobs = cropJobsForRegions(regions);

      const crops: Record<string, string> = {};

      // 矢量裁剪优先：MuPDF 按区域直接导 SVG（卡片仍是同一个 <img>，无需改渲染）。
      // WASM 加载/Worker/单张 SVG 超限任何一步失败都只回退到下面的 PNG，不能影响审阅。
      if (jobs.length > 0) try {
        const svgPages = async (side: DiffSide, doc: PDFDocumentProxy): Promise<MuPDFClipPage[]> => {
          const out: MuPDFClipPage[] = [];
          for (const job of jobs) {
            if (job.side !== side) continue;
            const cacheKey = `${side}:${job.page}`;
            let size = sizeCache.get(cacheKey);
            if (!size) {
              size = await pageSize(doc, job.page);
              sizeCache.set(cacheKey, size);
            }
            if (job.items.length) {
              out.push({ page: job.page, pageW: size.w, pageH: size.h, items: job.items });
            }
          }
          return out;
        };
        const [svgBeforePages, svgAfterPages] = await Promise.all([
          svgPages("before", docBefore),
          svgPages("after", docAfter),
        ]);
        const [beforeBytes, afterBytes] = await Promise.all([
          svgBeforePages.length ? loadPdfBytes(pdfBefore) : Promise.resolve(null),
          svgAfterPages.length ? loadPdfBytes(pdfAfter) : Promise.resolve(null),
        ]);
        const clipJobs: MuPDFClipJob[] = [];
        if (beforeBytes) clipJobs.push({ id: 1, pdfBytes: beforeBytes, pages: svgBeforePages });
        if (afterBytes) clipJobs.push({ id: 2, pdfBytes: afterBytes, pages: svgAfterPages });
        Object.assign(crops, await runMuPDFClips(clipJobs));
      } catch (e) {
        console.warn("[diff] MuPDF 矢量裁剪失败，改用 PNG：", e);
      }

      // PNG 兜底/兼容：只补 MuPDF 没给的键，同一页仍只渲染一次整页图
      for (const job of jobs) {
        const missing = job.items.filter((item) => !crops[item.key]);
        if (!missing.length) continue;
        const doc = job.side === "before" ? docBefore : docAfter;
        try {
          const size = await pageSize(doc, job.page);
          const canvas = await renderPageCanvas(doc, job.page);
          for (const item of missing) {
            if (!item.rect) continue;
            crops[item.key] = cropDataUrl(canvas, item.rect, size.w, size.h);
          }
          // 立刻放掉位图：不依赖 GC 决定什么时候回收 8 MB
          canvas.width = 0;
          canvas.height = 0;
        } catch {
          // 该页渲染失败：这些卡片显示排版占位，不影响其余页
        }
      }

      // 期间会话可能已被重拉（hunk 变了）：指纹不符就丢弃这批结果
      const cur = get().sessions[id];
      if (!cur || preciseFingerprintOf(cur) !== fingerprint) return;
      // D6：标记优先由全文对齐归因（含 moved）；对齐不可用时退回 D4 的锚点页局部词盒。
      const sizeOf = (side: DiffSide, page: number) => sizeCache.get(`${side}:${page}`) ?? null;
      const marks = docAlign
        ? marksFromAlignment(
            regions,
            changedTokens(beforeTokens, docAlign.before),
            changedTokens(afterTokens, docAlign.after),
            sizeOf,
          )
        : buildWordMarks(regions, session.anchors, beforeGroups, afterGroups, sizeOf);
      set((s) => {
        const now = s.sessions[id];
        if (!now) return s;
        return {
          sessions: {
            ...s.sessions,
            [id]: {
              ...now,
              regions,
              crops,
              marks,
              preciseError: null,
              meta: { ...now.meta, stage: regions.length > 0 ? "precise" : now.meta.stage },
            },
          },
        };
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      patchSession(set, id, (s) => ({ ...s, preciseError: text }));
    } finally {
      set((s) => ({ preciseBusy: { ...s.preciseBusy, [id]: false } }));
      void before?.destroy();
      void after?.destroy();
    }
  },

  ensurePrecise: async (id) => {
    const session = get().sessions[id];
    if (!session || get().preciseBusy[id]) return;
    if (!session.compiled.before || !session.compiled.after) return;
    if (!session.pdfFiles.before || !session.pdfFiles.after) return;
    if (get().preciseFingerprint[id] === preciseFingerprintOf(session)) return;
    await get().precise(id);
  },

  cancelRefine: async (id) => {
    for (const side of ["before", "after"] as const) {
      try {
        await diffApi.cancelCompile(id, side);
      } catch {
        // 该侧没在跑：正常，无需提示
      }
    }
  },

  ingestCompileResult: (id, side, result) => {
    const session = get().sessions[id];
    if (!session) return;
    const next = applyCompileResult(session, side, result);
    set((s) => ({
      sessions: { ...s.sessions, [id]: next },
      progress: dropProgressKey(s.progress, `${id}:${side}`),
    }));
    // 该侧 PDF 刚就绪：立刻补候选页，用户点 hunk 时不必等 Synctex 往返；
    // 两侧都就绪再跑词级比对（ensurePrecise 内部判两侧 compiled）
    if (next.compiled[side] && next.pdfFiles[side]) {
      void (async () => {
        await get().locateSide(id, side);
        await get().ensurePrecise(id);
      })();
    }
  },

  ingestProgress: (p) => {
    // 只收当前会话的进度：旧会话的迟到事件不该点亮新视图
    if (!get().sessions[p.sessionId]) return;
    set((s) => ({ progress: { ...s.progress, [`${p.sessionId}:${p.side}`]: p } }));
  },

  selectHunk: (id) => set({ selectedHunkId: id, selectedRegionId: null }),

  selectRegion: (id) => {
    const { activeId, sessions } = get();
    const region = id && activeId ? sessions[activeId]?.regions.find((r) => r.id === id) : undefined;
    set({ selectedRegionId: id, ...(region ? { selectedHunkId: region.hunkId } : {}) });
  },

  setSyncScroll: (on) => set({ syncScroll: on }),

  // ── D5：hunk 级暂存 / 还原 ───────────────────────────────────
  stageHunk: (sessionId, hunkId) => runHunkAction(set, get, sessionId, hunkId, "stage"),

  restoreHunk: (sessionId, hunkId) => runHunkAction(set, get, sessionId, hunkId, "restore"),

  // AI 会话的接受/拒绝：后端 `review_action` 恒返回 not supported，这里如实转达
  requestAction: async (sessionId, action) => {
    const session = get().sessions[sessionId];
    if (!session) return { ok: false, reason: "会话已失效，请重新打开差异" };
    if (session.meta.source !== "ai") {
      return { ok: false, reason: "Git 改动请用「暂存此块 / 还原此块」" };
    }
    try {
      await diffApi.reviewAction(sessionId, actionKey(action));
      return { ok: true, reason: "已落盘" };
    } catch (err) {
      return { ok: false, reason: gitErrorText(err) };
    }
  },

  closeSession: (id) => {
    const root = get().sessions[id]?.root;
    set((s) => {
      if (!s.sessions[id]) return s;
      const sessions = { ...s.sessions };
      delete sessions[id];
      const refining = { ...s.refining };
      delete refining[id];
      const refineFingerprint = { ...s.refineFingerprint };
      delete refineFingerprint[id];
      const preciseBusy = { ...s.preciseBusy };
      delete preciseBusy[id];
      const preciseFingerprint = { ...s.preciseFingerprint };
      delete preciseFingerprint[id];
      const actionBusy = { ...s.actionBusy };
      delete actionBusy[id];
      const actionNotice = { ...s.actionNotice };
      delete actionNotice[id];
      return {
        sessions,
        refining,
        refineFingerprint,
        preciseBusy,
        preciseFingerprint,
        actionBusy,
        actionNotice,
        progress: clearProgress(s.progress, id),
        activeId: s.activeId === id ? null : s.activeId,
        selectedHunkId: null,
        selectedRegionId: null,
      };
    });
    // 物化目录与任务位一起清：失败静默（用户可能正打开着快照里的文件）
    if (root) void diffApi.cleanup(root, id).catch(() => {});
  },
}));

/**
 * 精算指纹：端点 + hunk 集合。同一份内容（hunk 不变）不重复编译；
 * 保存/暂存/切端点导致 hunk 变化时会自动重跑。
 */
function refineFingerprintOf(session: ReviewSession): string {
  return `${session.meta.endpoint}|${session.hunks.map((h) => h.id).join(",")}`;
}

/**
 * 词级比对的输入指纹：hunk 集合 + 锚点集合（含页码/坐标）。
 * 锚点在两侧编译完成后分别补齐，只按 hunk 去重会让先完成的那次挡住后补的锚点。
 */
function preciseFingerprintOf(session: ReviewSession): string {
  const anchors = Object.keys(session.anchors)
    .sort()
    .map((k) => {
      const a = session.anchors[k];
      return `${k}@${a.page},${a.x.toFixed(1)},${a.y.toFixed(1)}`;
    })
    .join(";");
  return `${refineFingerprintOf(session)}#${anchors}`;
}

// ── D2 事件桥：全局只挂一次（DiffTab 挂载时调 initReviewBridge）─────────

let bridgeStarted = false;

/** 订阅 diff 精算事件。重复调用无副作用；监听器随应用存活（只写 store，不需要卸载） */
export function initReviewBridge(): void {
  if (bridgeStarted) return;
  bridgeStarted = true;
  void onKernelEvent<DiffCompileProgress>(RustEvents.diffCompileProgress, (p) => {
    useReviewStore.getState().ingestProgress(p);
  });
  void onKernelEvent<DiffCompileFinished>(RustEvents.diffCompileFinished, (r) => {
    useReviewStore.getState().ingestCompileResult(r.sessionId, r.side, r);
  });
}

/** 把某会话的进度整体清掉（重开精算/关会话时） */
function clearProgress(
  progress: Record<string, DiffCompileProgress>,
  id: string,
): Record<string, DiffCompileProgress> {
  const prefix = `${id}:`;
  const next: Record<string, DiffCompileProgress> = {};
  for (const [k, v] of Object.entries(progress)) {
    if (!k.startsWith(prefix)) next[k] = v;
  }
  return next;
}

function dropProgressKey(
  progress: Record<string, DiffCompileProgress>,
  key: string,
): Record<string, DiffCompileProgress> {
  if (!(key in progress)) return progress;
  const next = { ...progress };
  delete next[key];
  return next;
}

/** 只改一个会话（不触碰选中态），避免每次 patch 都重写整张会话表 */
function patchSession(
  set: (fn: (s: ReviewState) => Partial<ReviewState>) => void,
  id: string,
  fn: (s: ReviewSession) => ReviewSession,
): void {
  set((s) => {
    const cur = s.sessions[id];
    if (!cur) return s;
    return { sessions: { ...s.sessions, [id]: fn(cur) } };
  });
}

/** 命令式取会话（非 React 上下文：联动/事件回调里用） */
export function getReviewSession(id: string | null): ReviewSession | null {
  if (!id) return null;
  return useReviewStore.getState().sessions[id] ?? null;
}

// ── D5/D6 编排辅助 ─────────────────────────────────────────────

/**
 * 页对齐 + 词盒缓存。两侧每页的词盒只取一次：页对页对齐、全文 token 流、
 * 缺口词级比对、裁剪区收敛都消费同一份缓存。
 * 超长文档（> PAGE_FULL_TEXT_LIMIT 页）不做整本取词，退回按页码恒等对齐：
 * 一页一页 getTextContent 的成本会超过它带来的收益。
 */
async function alignDocuments(
  docBefore: PDFDocumentProxy,
  docAfter: PDFDocumentProxy,
): Promise<{
  align: PagePair[];
  wordsOf: (side: DiffSide, page: number) => Promise<readonly WordBox[]>;
  /** ≤ PAGE_FULL_TEXT_LIMIT 时按页给出全量词盒（D6 全文对齐用）；超长文档为 null */
  beforePages: WordBox[][] | null;
  afterPages: WordBox[][] | null;
}> {
  const cache: Record<DiffSide, Map<number, WordBox[]>> = {
    before: new Map(),
    after: new Map(),
  };
  const wordsOf = async (side: DiffSide, page: number): Promise<readonly WordBox[]> => {
    const hit = cache[side].get(page);
    if (hit) return hit;
    const words = await pageWords(side === "before" ? docBefore : docAfter, page);
    cache[side].set(page, words);
    return words;
  };

  const n = docBefore.numPages;
  const m = docAfter.numPages;
  if (n > PAGE_FULL_TEXT_LIMIT || m > PAGE_FULL_TEXT_LIMIT) {
    return { align: identityPairs(n, m), wordsOf, beforePages: null, afterPages: null };
  }
  const pagesOf = async (side: DiffSide, count: number): Promise<WordBox[][]> => {
    const out: WordBox[][] = [];
    for (let page = 1; page <= count; page++) out.push([...(await wordsOf(side, page))]);
    return out;
  };
  const [beforePages, afterPages] = await Promise.all([
    pagesOf("before", n),
    pagesOf("after", m),
  ]);
  // D6：词包相似度页对齐（修改页不再因为指纹不同被硬塞进空档）
  const align = alignPageBags(
    beforePages.map((words) => bagWords(words)),
    afterPages.map((words) => bagWords(words)),
  );
  return { align, wordsOf, beforePages, afterPages };
}

/**
 * D5 像素兜底：只处理「有锚点但词级比对没找到改动」的区域。
 * 命中后把该侧矩形换成位图比出的包围盒，并把 `typeset` 抬成 true（这样卡片会出裁剪图）。
 * 上限 PIXEL_FALLBACK_PAGES 对页：每对要额外渲染两页，不能无限制地跑。
 */
async function applyPixelFallback(
  docBefore: PDFDocumentProxy,
  docAfter: PDFDocumentProxy,
  regions: readonly PdfRegion[],
  session: ReviewSession,
  align: readonly PagePair[],
): Promise<PdfRegion[]> {
  if (!regions.some((r) => !r.typeset)) return regions as PdfRegion[];
  const out: PdfRegion[] = regions.map((r) => ({ ...r }));
  const cache = new Map<string, Box[]>();
  let rendered = 0;

  for (const region of out) {
    if (region.typeset) continue;
    const aBefore = session.anchors[anchorKey(region.hunkId, "before")] ?? null;
    const aAfter = session.anchors[anchorKey(region.hunkId, "after")] ?? null;
    if (!aBefore && !aAfter) continue;
    // 页对齐后两侧页码可能不同：用锚点所在页反查「同一页」
    const pair = aAfter
      ? pairForPage(align, "after", aAfter.page)
      : pairForPage(align, "before", aBefore!.page);
    if (!pair || pair.beforePage === null || pair.afterPage === null) continue;

    const pageKey = `${pair.beforePage}:${pair.afterPage}`;
    let boxes = cache.get(pageKey);
    if (!boxes) {
      if (rendered >= PIXEL_FALLBACK_PAGES) continue;
      rendered += 1;
      try {
        boxes = await pixelChangeBoxes(docBefore, pair.beforePage, docAfter, pair.afterPage);
      } catch {
        // 该页渲染失败：这些区域保持锚点行盒，不影响其余
        boxes = [];
      }
      cache.set(pageKey, boxes);
    }
    if (boxes.length === 0) continue;

    const anchor = aAfter ?? aBefore!;
    const hit = nearestPixelBox(boxes, { y: anchor.y, h: anchor.h });
    if (!hit) continue;
    // 两侧纸张尺寸相同（pixelChangeBoxes 已保证），同一个 pt 矩形两侧通用；
    // 但只在锚点确实落在该页时才写（页对齐与锚点理论上应一致，不一致就宁可不改）
    if (aBefore && aBefore.page === pair.beforePage) {
      region.before = { page: aBefore.page, x: hit.x, y: hit.y, width: hit.w, height: hit.h };
    }
    if (aAfter && aAfter.page === pair.afterPage) {
      region.after = { page: aAfter.page, x: hit.x, y: hit.y, width: hit.w, height: hit.h };
    }
    if (region.before || region.after) region.typeset = true;
  }
  return out;
}

/** hunk 操作（暂存/还原）的共用实现：校验 → 调命令 → 发总线事件 → 提示 */
async function runHunkAction(
  set: (fn: (s: ReviewState) => Partial<ReviewState>) => void,
  get: () => ReviewState,
  sessionId: string,
  hunkId: string,
  action: HunkAction,
): Promise<ReviewActionResult> {
  const session = get().sessions[sessionId];
  if (!session) return { ok: false, reason: "会话已失效，请重新打开差异" };
  const allowed = sessionHunkActions(session);
  if (action === "stage" && !allowed.stage) {
    return { ok: false, reason: allowed.reason ?? "不能暂存这一块" };
  }
  if (action === "restore" && !allowed.restore) {
    return { ok: false, reason: allowed.reason ?? "不能还原这一块" };
  }
  const hunk = session.hunks.find((h) => h.id === hunkId);
  if (!hunk) return { ok: false, reason: "这一处改动已不在差异里，请刷新后重试" };
  if (get().actionBusy[sessionId]) return { ok: false, reason: "上一个操作还在进行中" };

  set((s) => ({ actionBusy: { ...s.actionBusy, [sessionId]: true } }));
  const staged = session.meta.endpoint === "index-vs-head";
  try {
    const [oldStart, newStart] = [hunk.oldRange[0], hunk.newRange[0]];
    const result =
      action === "stage"
        ? await diffApi.stageHunk(session.root, session.path, oldStart, newStart)
        : await diffApi.restoreHunk(session.root, session.path, oldStart, newStart, staged);
    // 改盘后让 SCM / Graph / DiffTab 一起刷新：DiffTab 重拉 hunk 后指纹变化会重新精算
    publishGitMutation(
      session.root,
      action === "stage" ? "stage" : staged ? "unstage" : "discard",
      result,
    );
    const text = actionDoneText(action, session.meta.endpoint);
    flashNotice(set, sessionId, true, text);
    return { ok: true, reason: text };
  } catch (err) {
    const text = gitErrorText(err);
    flashNotice(set, sessionId, false, text);
    return { ok: false, reason: text };
  } finally {
    set((s) => ({ actionBusy: { ...s.actionBusy, [sessionId]: false } }));
  }
}

/** 操作条提示：几秒后自动消失（用对象身份判断「这条还在不在」，不误清后一条） */
function flashNotice(
  set: (fn: (s: ReviewState) => Partial<ReviewState>) => void,
  sessionId: string,
  ok: boolean,
  text: string,
): void {
  const notice = { ok, text };
  set((s) => ({ actionNotice: { ...s.actionNotice, [sessionId]: notice } }));
  setTimeout(() => {
    set((s) => {
      if (s.actionNotice[sessionId] !== notice) return s;
      const actionNotice = { ...s.actionNotice };
      delete actionNotice[sessionId];
      return { actionNotice };
    });
  }, ACTION_NOTICE_MS);
}

// 开发期调试：暴露到全局，便于在控制台验证「物化 → 双侧编译 → 候选页」（仅 DEV，生产构建不携带）
// 用法：__reviewStore.getState().ensureRefined(__reviewStore.getState().activeId)
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__reviewStore = useReviewStore;
}
