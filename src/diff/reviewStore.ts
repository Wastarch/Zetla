// Diff 审阅 · 会话表 store（zustand）。D0 落地，D1 起由 DiffTab/SourceDiffView 消费。
// 职责：会话表（buffer 只持 sessionId）、选中 hunk/region、阶段、动作分发。
// 边界：本 store 是唯一知道「端点 → 拉哪个命令」的地方；视图层不直接调 Git API。
// D2：新增精算编排（物化双侧 + 独立编译通道 + 缓存回执）与事件桥；
//     编译事件带 (sessionId, side)，进度按 `${sessionId}:${side}` 分键存放，绝不串台。
// D3：精算改为「进审阅即触发」（ensureRefined + 指纹去重），并为每个 (hunk, side)
//     用 Synctex 正查候选页；查询必须打在该侧物化目录里的那份文件上（行号才属于该侧）。
// D4：候选页改走批量命令（一次 IPC 查完一侧）；两侧 PDF 就绪后用 pdf.js 取词、
//     Worker 做词级比对 → 每个 hunk 一条精确区域 + 两侧裁剪图，阶段抬到 precise。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §3 / §4 / §6 / §9。
import { create } from "zustand";
import { diffApi, projectApi, synctexApi } from "@/ipc/invoke";
import { RustEvents, onKernelEvent } from "@/ipc/events";
import { resolveRecipeSelection } from "@/compile/recipePicker";
import { useBuffersStore } from "@/editor/useBuffers";
import { useSettingsStore } from "@/core/settings";
import { useProjectStore } from "@/project/useProject";
import { gitErrorText } from "@/modules/git/gitClient";
import { addedFileHunks, buildHunks, parseHunkRanges, splitTextLines } from "./hunkModel";
import { applyCompileResult, emptySideText, markSideEmpty } from "./refineModel";
import { anchorKey, isTexSource, matFile, syncLine } from "./pdfStageModel";
import { buildRegions, cropKey, regionRect, type ChangeGroup } from "./wordDiffModel";
import { runWordDiff } from "./wordDiffRunner";
import { cropDataUrl, loadPdf, pageSize, pageWords, renderPageCanvas, type PdfHandle } from "./pdfText";
import type { CompileResult } from "@/types/compile";
import type {
  DiffCompileFinished,
  DiffCompileProgress,
  DiffEndpoint,
  DiffSide,
  DiffSource,
  PdfAnchor,
  PdfRect,
  ReviewAction,
  ReviewSession,
  SourceHunk,
} from "@/types/diff";

/** 单侧一次最多查多少个 hunk 的候选页（纯插入/大改动文件防止 IPC 风暴；D4 已走批量命令） */
const LOCATE_LIMIT = 60;

/** 词级比对最多处理多少页（一处审阅的改动通常落在几页内；超出的页不做裁剪） */
const PRECISE_PAGE_LIMIT = 24;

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
  /**
   * D4：已算过 precise 的指纹（hunk 集合 + 锚点集合）。
   * 锚点是在两侧编译各自完成后**分别**补齐的，若只按 hunk 指纹去重，
   * 先跑的那次会带着半套锚点收工、把后面补来的锚点全挡掉。
   */
  preciseFingerprint: Record<string, string>;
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
  requestAction: (sessionId: string, action: ReviewAction) => Promise<ReviewActionResult>;
  closeSession: (id: string) => void;
}

/** 会话 id：同一 (来源, 端点, 路径) 复用同一会话，重复点同一文件不堆会话 */
export function reviewSessionId(input: ReviewSessionInput): string {
  return `${input.source ?? "git"}:${input.endpoint}:${input.path}`;
}

/**
 * 两侧标签。端点字符串沿用设计文档，差异口径按 git 语义：
 * worktree-vs-head = 工作区 vs 暂存区、index-vs-head = 暂存区 vs HEAD。
 */
function labelsFor(endpoint: DiffEndpoint): { baseLabel: string; targetLabel: string } {
  return endpoint === "index-vs-head"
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
  const raw = await diffApi.hunks(input.root, input.path, input.endpoint);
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

  startSession: async (input) => {
    const id = reviewSessionId(input);
    const { baseLabel, targetLabel } = labelsFor(input.endpoint);
    // 同一会话重拉（改盘/切端点回来）时先沿用旧内容：刷新期间视图不闪空，
    // 新结果到达后整体替换。首次打开时这些字段自然是空。
    const previous = get().sessions[id];
    const sameEndpoint = previous && previous.meta.endpoint === input.endpoint;
    const base: ReviewSession = {
      id,
      root: input.root,
      path: input.path,
      meta: {
        source: input.source ?? "git",
        baseLabel,
        targetLabel,
        generatedAt: new Date().toISOString(),
        stage: "coarse",
        endpoint: input.endpoint,
      },
      hunks: previous?.hunks ?? [],
      // 精确区域与裁剪图都是 anchors 的派生结果：换端点就整批作废
      regions: sameEndpoint ? (previous?.regions ?? []) : [],
      crops: sameEndpoint ? (previous?.crops ?? {}) : {},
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
    // 保存门控（设计 §5）：after 侧取工作区快照，脏缓冲会让 PDF 与编辑器内容不一致
    const dirty = useBuffersStore.getState().dirtyCount();
    if (dirty > 0) {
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
      preciseError: null,
      sideErrors: { before: null, after: null },
      emptySides: { before: false, after: false },
      meta: { ...s.meta, stage: "refining" },
    }));

    for (const side of ["before", "after"] as const) {
      try {
        const mat = await diffApi.materialize(root, id, side, session.meta.endpoint);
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

    // 只查还没锚定、且该侧有有效行号的 hunk；一次 IPC 发完（后端索引只载入一次）
    const queue: { hunk: SourceHunk; line: number }[] = [];
    for (const hunk of session.hunks.slice(0, LOCATE_LIMIT)) {
      if (session.anchors[anchorKey(hunk.id, side)]) continue;
      const line = syncLine(hunk, side);
      if (line === null) continue;
      queue.push({ hunk, line });
    }
    if (queue.length === 0) {
      void get().ensurePrecise(id);
      return;
    }

    const found: Record<string, PdfAnchor> = {};
    try {
      const hits = await synctexApi.batchView(
        pdf,
        queue.map((q) => ({ file, line: q.line })),
      );
      for (let i = 0; i < queue.length; i++) {
        const hit = hits[i];
        if (!hit) continue;
        found[anchorKey(queue[i].hunk.id, side)] = {
          page: hit.page,
          x: hit.x,
          y: hit.y,
          w: hit.width,
          h: hit.height,
        };
      }
    } catch {
      // 没有 .synctex.gz（自定义流程关掉了 synctex）或 IPC 失败：整侧放弃，
      // 窗格退化为「未定位」提示；下次 PDF 就绪事件会再试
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

    // 只算锚点涉及的页：整本比对没有意义（也慢）
    const pages = new Set<number>();
    for (const hunk of session.hunks) {
      for (const side of ["before", "after"] as const) {
        const anchor = session.anchors[anchorKey(hunk.id, side)];
        if (anchor) pages.add(anchor.page);
      }
    }
    if (pages.size === 0) {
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
      const wanted = [...pages].sort((a, b) => a - b).slice(0, PRECISE_PAGE_LIMIT);

      // 逐页取两侧词盒（同页码对齐；跨页漂移在 D5 用页指纹处理）
      const pairs = [];
      for (const page of wanted) {
        if (page > docBefore.numPages || page > docAfter.numPages) continue;
        const [beforeWords, afterWords] = await Promise.all([
          pageWords(docBefore, page),
          pageWords(docAfter, page),
        ]);
        pairs.push({ page, before: beforeWords, after: afterWords });
      }
      const changes = await runWordDiff(pairs);
      const groupsByPage = new Map<number, ChangeGroup[]>(changes.map((c) => [c.page, c.groups]));
      const regions = buildRegions(session.hunks, session.anchors, groupsByPage);

      // 裁剪：同一页只渲染一次整页图，切完就释放位图 —— 24 页 × 2 侧的整页 canvas
      // 同时驻留会吃掉几百 MB（A4@2x ≈ 8 MB/页），逐页渲染逐页释放最稳
      const jobs = new Map<string, { side: DiffSide; page: number; items: { key: string; rect: PdfRect | null }[] }>();
      for (const region of regions) {
        if (!region.typeset) continue;
        for (const side of ["before", "after"] as const) {
          const rect = regionRect(region, side);
          if (!rect) continue;
          const pageKey = `${side}:${rect.page}`;
          const job = jobs.get(pageKey) ?? { side, page: rect.page, items: [] };
          job.items.push({ key: cropKey(region.hunkId, side), rect });
          jobs.set(pageKey, job);
        }
      }

      const crops: Record<string, string> = {};
      for (const job of jobs.values()) {
        const doc = job.side === "before" ? docBefore : docAfter;
        try {
          const size = await pageSize(doc, job.page);
          const canvas = await renderPageCanvas(doc, job.page);
          for (const item of job.items) {
            if (!item.rect) continue;
            crops[item.key] = cropDataUrl(canvas, item.rect, size.w, size.h);
          }
          // 立刻放掉位图：不依赖 GC 决定什么时候回收 8 MB
          canvas.width = 0;
          canvas.height = 0;
        } catch {
          // 该页渲染失败：这些卡片退回源码占位，不影响其余页
        }
      }

      // 期间会话可能已被重拉（hunk 变了）：指纹不符就丢弃这批结果
      const cur = get().sessions[id];
      if (!cur || preciseFingerprintOf(cur) !== fingerprint) return;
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

  // D5 才接 review_action（AI 落盘）/ git_stage_hunk：现在一律拒绝，视图据此置灰操作条。
  requestAction: async (_sessionId, _action) => ({ ok: false, reason: "当前版本不支持落盘操作" }),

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
      return {
        sessions,
        refining,
        refineFingerprint,
        preciseBusy,
        preciseFingerprint,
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

// 开发期调试：暴露到全局，便于在控制台验证「物化 → 双侧编译 → 候选页」（仅 DEV，生产构建不携带）
// 用法：__reviewStore.getState().ensureRefined(__reviewStore.getState().activeId)
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__reviewStore = useReviewStore;
}
