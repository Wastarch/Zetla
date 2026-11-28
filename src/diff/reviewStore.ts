// Diff 审阅 · 会话表 store（zustand）。D0 落地，D1 起由 DiffTab/SourceDiffView 消费。
// 职责：会话表（buffer 只持 sessionId）、选中 hunk/region、阶段、动作分发。
// 边界：本 store 是唯一知道「端点 → 拉哪个命令」的地方；视图层不直接调 Git API。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §3 / §4。
import { create } from "zustand";
import { diffApi, projectApi } from "@/ipc/invoke";
import { gitErrorText } from "@/modules/git/gitClient";
import { addedFileHunks, buildHunks, parseHunkRanges, splitTextLines } from "./hunkModel";
import type {
  DiffEndpoint,
  DiffSource,
  ReviewAction,
  ReviewSession,
  SourceHunk,
} from "@/types/diff";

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
  /** 建立/刷新会话并立即拉粗结果（hunk 秒出）；失败也会返回带 error 的会话 */
  startSession: (input: ReviewSessionInput) => Promise<ReviewSession>;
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

  startSession: async (input) => {
    const id = reviewSessionId(input);
    const { baseLabel, targetLabel } = labelsFor(input.endpoint);
    // 同一会话重拉（改盘/切端点回来）时先沿用旧内容：刷新期间视图不闪空，
    // 新结果到达后整体替换。首次打开时这些字段自然是空。
    const previous = get().sessions[id];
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
      regions: previous?.regions ?? [],
      crops: previous?.crops ?? {},
      pdfs: previous?.pdfs ?? { before: null, after: null },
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

  selectHunk: (id) => set({ selectedHunkId: id, selectedRegionId: null }),

  selectRegion: (id) => {
    const { activeId, sessions } = get();
    const region = id && activeId ? sessions[activeId]?.regions.find((r) => r.id === id) : undefined;
    set({ selectedRegionId: id, ...(region ? { selectedHunkId: region.hunkId } : {}) });
  },

  setSyncScroll: (on) => set({ syncScroll: on }),

  // D5 才接 review_action（AI 落盘）/ git_stage_hunk：现在一律拒绝，视图据此置灰操作条。
  requestAction: async (_sessionId, _action) => ({ ok: false, reason: "当前版本不支持落盘操作" }),

  closeSession: (id) =>
    set((s) => {
      if (!s.sessions[id]) return s;
      const sessions = { ...s.sessions };
      delete sessions[id];
      return {
        sessions,
        activeId: s.activeId === id ? null : s.activeId,
        selectedHunkId: null,
        selectedRegionId: null,
      };
    }),
}));

/** 命令式取会话（非 React 上下文：联动/事件回调里用） */
export function getReviewSession(id: string | null): ReviewSession | null {
  if (!id) return null;
  return useReviewStore.getState().sessions[id] ?? null;
}
