// Git 工作台 · U3：网络操作状态 + 日志行（zustand）。
// 约束：同一时刻只允许一个网络操作（fetch/pull/push），避免两个 git 进程抢 refs 锁；
// 日志行由 Rust `git:net-log` 推送，按 opId 过滤过期行（重试/切项目不会串台）。
import { create } from "zustand";
import { onKernelEvent, RustEvents } from "@/ipc/events";
import type { NetLogPayload } from "@/types/git";

/** 日志最多保留行数：足够排障，又不会无限吃内存 */
const MAX_LINES = 300;

let seq = 0;

export interface NetState {
  opId: string | null;
  label: string | null;
  lines: string[];
  /** 最近一次网络操作开始时间（ms）；未开始时 null */
  startedAt: number | null;
  busy: boolean;
  error: string | null;
  lastResult: "ok" | "err" | null;
  /** 开始一次操作：返回 opId，供 IPC 透传 */
  begin: (label: string) => string;
  pushLine: (payload: NetLogPayload) => void;
  finish: (ok: boolean, error?: string | null) => void;
  clear: () => void;
}

export const useNetStore = create<NetState>((set, get) => ({
  opId: null,
  label: null,
  lines: [],
  startedAt: null,
  busy: false,
  error: null,
  lastResult: null,

  begin: (label) => {
    // 已有操作在跑：复用当前 opId，绝不并发下发第二条网络命令
    const cur = get();
    if (cur.busy && cur.opId) return cur.opId;
    const opId = `net-${Date.now()}-${++seq}`;
    set({ opId, label, lines: [], startedAt: Date.now(), busy: true, error: null, lastResult: null });
    return opId;
  },

  pushLine: (payload) => {
    const cur = get();
    if (!cur.opId || payload.opId !== cur.opId) return; // 过期回执丢弃
    const next = [...cur.lines, payload.line];
    set({ lines: next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next });
  },

  finish: (ok, error = null) => {
    set({ busy: false, lastResult: ok ? "ok" : "err", error });
  },

  clear: () => {
    if (get().busy) return;
    set({ opId: null, label: null, lines: [], startedAt: null, error: null, lastResult: null });
  },
}));

/** 全局只挂一次：Rust 行流 → store（重复调用无副作用） */
let bridgeStarted = false;

export function initNetBridge(): void {
  if (bridgeStarted) return;
  bridgeStarted = true;
  const push = (payload: NetLogPayload) => useNetStore.getState().pushLine(payload);
  for (const event of [RustEvents.gitNetLog, RustEvents.gitInstallLog]) {
    void onKernelEvent<NetLogPayload>(event, push).catch(() => {
      // 非 Tauri 环境（浏览器预览 / 单测）没有事件通道：静默降级，不影响命令本身
    });
  }
}

/** 最近 N 行日志（同步面板用） */
export function tailLines(lines: readonly string[], n = 5): string[] {
  return lines.slice(Math.max(0, lines.length - n));
}
