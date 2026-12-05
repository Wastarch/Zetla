// Git 工作台 · U1：Changes 过滤态（侧栏与总览页共享，localStorage 记忆）。
// 存储的是低风险 UI 偏好，读时过 changesModel.normalizeFilter 白名单，手改 localStorage 不崩溃。
import { create } from "zustand";
import {
  DEFAULT_CHANGE_FILTER,
  normalizeFilter,
  type ChangeFilter,
  type ChangeStatusFilter,
  type FileKind,
} from "./changesModel.ts";

export const CHANGE_FILTER_KEY = "zetla.git.changes.filter.v1";

function readFilter(): ChangeFilter {
  try {
    const raw = typeof window === "undefined" ? null : window.localStorage.getItem(CHANGE_FILTER_KEY);
    return normalizeFilter(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_CHANGE_FILTER };
  }
}

function writeFilter(filter: ChangeFilter): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(CHANGE_FILTER_KEY, JSON.stringify(filter));
  } catch {
    // 隐私模式 / 配额满：过滤态只在本次会话有效，不影响功能
  }
}

interface ChangeFilterState {
  filter: ChangeFilter;
  setQuery: (query: string) => void;
  setKind: (kind: FileKind | "all") => void;
  setStatus: (status: ChangeStatusFilter) => void;
  reset: () => void;
}

export const useChangeFilterStore = create<ChangeFilterState>((set, get) => {
  const patch = (next: ChangeFilter) => {
    writeFilter(next);
    set({ filter: next });
  };
  return {
    filter: readFilter(),
    setQuery: (query) => patch({ ...get().filter, query }),
    setKind: (kind) => patch({ ...get().filter, kind }),
    setStatus: (status) => patch({ ...get().filter, status }),
    reset: () => patch({ ...DEFAULT_CHANGE_FILTER }),
  };
});
