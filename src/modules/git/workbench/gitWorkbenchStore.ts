// Git 工作台 · U0：右栏上下文面板状态（页签 + auto-follow 锁定 + 选中项）。
// 选中项（selection）在 U0 恒为 null——Graph / 各 git-page 的选中写这里由 U2–U4 接通，
// 这里先把容器与「手动选择后锁定、页面变化才解锁」的规则定死。
import { create } from "zustand";
import type { ContextTab } from "./pageModel";
import type { HistoryMode } from "../historyModel";

/** 右栏详情可展示的选中对象种类 */
export type WorkbenchSelectionKind = "commit" | "branch" | "remote" | "stash" | "history";

export interface WorkbenchSelection {
  kind: WorkbenchSelectionKind;
  /** commit=oid / branch=分支名 / remote=远程名 / stash=stash@{n} / history=oid */
  id: string;
  /** history 条目带文件路径 */
  path?: string;
  /** commit：父提交 oid 列表，供右栏详情点父提交跳转（Graph 选中时一并写入） */
  parents?: string[];
  /** commit：提交主题，供右栏确认弹窗文案 */
  subject?: string;
}

export interface GitWorkbenchState {
  tab: ContextTab;
  /** 用户在同一页面内手动选过页签 → 锁定，直到页面（contextKey）变化 */
  locked: boolean;
  /** 上一次 auto-follow 时的页面 key（kind:page） */
  contextKey: string;
  /** V4：固定上下文——页面变化时不再自动切页签 */
  pinned: boolean;
  selection: WorkbenchSelection | null;
  /** V1：侧栏 / 状态栏的「提交」直达信号；CommitDock 监听后展开并聚焦标题 */
  commitFocusTick: number;
  requestCommitFocus: () => void;
  togglePinned: () => void;
  /** U4：文件历史页的目标（相对路径 + 当前视图），由项目树/标签页入口写入 */
  historyTarget: HistoryTarget | null;
  /** U4：只切「历史 / Blame」视图，保留当前文件 */
  setHistoryMode: (mode: HistoryMode) => void;
  setHistoryTarget: (target: HistoryTarget | null) => void;
  /** ContextPane 在页面变化时调用：换默认页签并解锁 */
  syncContext: (contextKey: string, fallback: ContextTab) => void;
  /** 用户点击页签（manual=true 锁定；auto=false 用于程序化切换） */
  setTab: (tab: ContextTab, manual?: boolean) => void;
  setSelection: (selection: WorkbenchSelection | null) => void;
}

/** U4：文件历史页目标 */
export interface HistoryTarget {
  /** 相对项目根，正斜杠 */
  path: string;
  mode: HistoryMode;
}

export const useGitWorkbenchStore = create<GitWorkbenchState>((set, get) => ({
  tab: "pdf",
  locked: false,
  contextKey: "",
  pinned: false,
  selection: null,
  historyTarget: null,
  commitFocusTick: 0,

  requestCommitFocus: () => set((s) => ({ commitFocusTick: s.commitFocusTick + 1 })),

  togglePinned: () => set((s) => ({ pinned: !s.pinned, locked: !s.pinned || s.locked })),

  setHistoryMode: (mode) => {
    const target = get().historyTarget;
    if (!target) return;
    set({ historyTarget: { ...target, mode } });
  },

  setHistoryTarget: (target) => set({ historyTarget: target }),

  syncContext: (contextKey, fallback) => {
    const s = get();
    if (s.pinned) {
      if (s.contextKey !== contextKey) set({ contextKey });
      return;
    }
    if (s.contextKey !== contextKey) {
      set({ contextKey, tab: fallback, locked: false });
      return;
    }
    if (!s.locked && s.tab !== fallback) set({ tab: fallback });
  },

  setTab: (tab, manual = true) => set({ tab, locked: manual }),

  setSelection: (selection) => set({ selection }),
}));
