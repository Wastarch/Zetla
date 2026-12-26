// M0-12 · 错误定位 —— 日志面板 → 编辑器跳转桥
// 行号是编译时刻的（编辑再偏移只能钳在文件末尾），高亮口径 = 选中报错整行。
// 文件未打开：openFiles 打开并激活，由 EditorWorkspace 激活 effect 消费 pending 落地。
import { useBuffersStore } from "./useBuffers";
import { EditorView } from "@codemirror/view";
import { getEditorView } from "./activeView";

export interface JumpTarget {
  /** 绝对路径（日志里已归一） */
  file: string;
  /** 1-based 行 */
  line: number;
  col?: number;
  lastLine?: number;
}

let pending: JumpTarget | null = null;

/**
 * 通用跳转：打开/切到目标文件并跳行选中（不限扩展名，.tex 与 .bib 等均可）。
 * M1-14d 用于从 .tex 的 \cite{key} 跳到 bib 条目；M0-12 错误定位同样复用之。
 */
export function jumpToFile(file: string, line: number, col?: number, lastLine?: number): void {
  if (line <= 0) return;

  const bs = useBuffersStore.getState();
  const hit = bs.buffers.find(b => b.path === file)
    ?? (__TAURI_PLATFORM__ === "win32" ? bs.buffers.find(b => b.path.toLowerCase() === file.toLowerCase()) : undefined);
  const target = { file: hit?.path ?? file, line, col, lastLine };
  pending = target;
  if (hit && bs.activePath === hit.path) {
    const view = getEditorView(hit.path);
    if (view) applyPendingJump(hit.path, view);
    return;
  }
  if (hit) {
    // 已打开未激活：激活切换会触发 EditorWorkspace 的跳转消费
    useBuffersStore.getState().setActive(hit.path);
  } else {
    // 未打开：openFiles 会激活第一个路径，同样由激活 effect 落地
    void useBuffersStore.getState().openFiles([file]).then(() => {
      // 打开失败（文件不存在/读取报错）时清掉 pending，防止串到别的标签上
      const st = useBuffersStore.getState();
      if (pending === target && !st.buffers.some(b => b.path === file)) pending = null;
    });
  }
}

/** 日志条目点击 → 打开/切到目标文件并跳行选中（无行号/非 .tex 不呼起） */
export function jumpToError(file: string, line: number, col?: number): void {
  // 解析不到行号（line=0）或非 .tex（.sty/生成文件）：只展示不可跳
  if (line <= 0 || !file.toLowerCase().endsWith(".tex")) return;
  jumpToFile(file, line, col);
}

/** Called both on tab activation and when CodeMirror finishes mounting. */
export function applyPendingJump(file: string, view: EditorView) {
  if (!pending || pending.file !== file || useBuffersStore.getState().activePath !== file) return;
  const { line, col, lastLine } = pending;
  pending = null;
  gotoViewLine(view, line, col, true, lastLine);
}

export function gotoViewLine(view: EditorView, line: number, col?: number, selectLine = true, lastLine?: number) {
  const doc = view.state.doc;
  const no = Math.min(Math.max(Math.floor(line) || 1, 1), doc.lines);
  const target = doc.line(no);
  const offset = Math.min(Math.max((col ?? 1) - 1, 0), target.length);
  const pos = target.from + offset;
  const end = doc.line(Math.min(doc.lines, Math.max(no, lastLine ?? no)));
  const selection =
    selectLine !== false ? { anchor: target.from, head: end.to } : { anchor: pos };
  // 上限钳取的行号可能与请求行号不同（文件在编译后又被改过），以后缀提示
  if (no !== line && selectLine) {
    console.warn(`[gotoLine] 行号已钳取：请求 ${line}，实际 ${no}（文件在编译后可能被修改过）`);
  }
  view.dispatch({
    selection,
    effects: EditorView.scrollIntoView(pos, { y: "center" }),
  });
  view.focus();
}
