// M0-5 · 编辑工作区（TabBar + 多实例编辑区）
// 方案 A：每个缓冲区一个 LaTeXEditor 实例，首次激活后常驻、切走仅 hidden 隐藏 ——
// 撤销栈 / 光标 / 滚动由 CM 原生状态天然隔离，切回无状态搬运。
// M0-13 前移：移除编辑器内部状态行，光标位置经 useBuffers.cursor 上提到全局状态栏。
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { quoteSelection, SelectionChatMenu } from "./SelectionChatMenu";
import { langOf } from "./langByExt";
import { useLangOverride } from "./langOverride";
import type { EditorView } from "@codemirror/view";
import type { SourceQuote } from "@/modules/chat/useChat";
import { TabBar } from "./TabBar";
import { SettingsTab } from "@/ui/SettingsDialog";
import { LaTeXEditor, type LaTeXEditorHandle } from "./LaTeXEditor";
import { EditorToolbar } from "./EditorToolbar";
import { FindReplacePanel } from "./FindReplacePanel";
import { ImageViewer } from "./ImageViewer";
import { PdfPreview } from "@/preview/PdfPreview";
import FigurePreviewTab from "@/modules/figure/FigurePreviewTab";
import { setActiveView, setActiveEditorHandle, clearAllSearchQueries } from "./activeView";
import { applyPendingJump } from "./jump";
import { jumpToPdfFromSource } from "@/preview/syncTex";
import { useBuffersStore } from "./useBuffers";
import { useSettingsStore } from "@/core/settings";
import { useAppStore } from "@/core/store";
import { useFindStore } from "./findStore";
import { findPanelBridge } from "./findStore";

// M2·F1-1：绘图工作台挂在 diagram://editor 伪 buffer 上。
// 懒加载：F1-3 起 Tab 内会引入 vendored tikz-editor 引擎，避免打进主 bundle。
const DiagramTab = lazy(() => import("@/modules/diagram/DiagramTab"));
// Git 客户端集成 · G1：差异标签页懒加载（git 模块未启用时不进主 bundle）
const DiffTab = lazy(() => import("@/diff/DiffTab"));
// Git 工作台 · V0：图谱与各管理页合并为单一工作台 Tab（懒加载）
const GitWorkbenchTab = lazy(() => import("@/modules/git/workbench/GitWorkbenchTab"));

export function EditorWorkspace() {
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; source: SourceQuote | null; view: EditorView } | null>(null);
  const buffers = useBuffersStore((s) => s.buffers);
  const activePath = useBuffersStore((s) => s.activePath);
  // 工具栏仅对「可编辑文本缓冲」且确为 .tex 源文件显示（.bib/.txt/.log 等不显示）
  const showEditorToolbar = useBuffersStore(
    (s) =>
      s.activePath != null &&
      s.buffers.find((b) => b.path === s.activePath)?.kind === "text" &&
      /\.tex$/i.test(s.activePath),
  );
  const openFiles = useBuffersStore((s) => s.openFiles);
  const updateContent = useBuffersStore((s) => s.updateContent);
  const saveBuffer = useBuffersStore((s) => s.saveBuffer);
  const markMounted = useBuffersStore((s) => s.markMounted);
  const setCursor = useBuffersStore((s) => s.setCursor);
  // M0-14a：自动换行来自偏好设置（LaTeXEditor Compartment 热生效）
  const settings = useSettingsStore((s) => s.settings);

  /** 每个已挂载缓冲的编辑器句柄 */
  const handles = useRef<Record<string, LaTeXEditorHandle | null>>({});
  const setHandle = useCallback(
    (path: string) => (h: LaTeXEditorHandle | null) => {
      handles.current[path] = h;
    },
    [],
  );

  /** 光标位置已上提至 useBuffers.cursor（全局状态栏消费） */

  // 激活切换：标记已挂载 + 隐藏→显示后重新测量 + 刷新行/列 + 登记菜单栏命令桥
  // M0-12：登记句柄给 jump.ts；有待跳错误时在此落地（选中整行）
  useEffect(() => {
    if (!activePath) {
      setActiveView(null);
      setActiveEditorHandle(null);
      setCursor({ line: 1, col: 1 });
      return;
    }
    markMounted(activePath);
    const h = handles.current[activePath];
    h?.refresh();
    setActiveView(h?.getView() ?? null);
    setActiveEditorHandle(h ?? null);
    const pos = h?.getCursorPos();
    setCursor(pos ?? { line: 1, col: 1 });
    const view = h?.getView();
    if (view) applyPendingJump(activePath, view);
  }, [activePath, markMounted, setCursor]);

  // 打开文件（Ctrl+O / 文件菜单共用）
  const openDialog = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        filters: [
          { name: "LaTeX 源文件", extensions: ["tex", "ltx", "cls", "sty"] },
          { name: "BibTeX 文献", extensions: ["bib"] },
          { name: "BibTeX 样式", extensions: ["bst"] },
          {
            name: "BibLaTeX / docTeX / ConTeXt",
            extensions: ["bbx", "cbx", "lbx", "dtx", "ins", "ctx"],
          },
          { name: "编译日志", extensions: ["log"] },
        ],
      });
      if (!picked) return; // 用户取消
      await openFiles(typeof picked === "string" ? [picked] : picked);
    } catch (e) {
      useBuffersStore.setState({ notice: { text: String(e), kind: "err" } });
    }
  }, [openFiles]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === "o") {
        e.preventDefault();
        void openDialog();
      }
      if ((e.ctrlKey || e.metaKey) && k === "s") {
        // 焦点在编辑器内时 CM 的 Mod-s 已 preventDefault，这里不重复保存
        if (e.defaultPrevented) return;
        e.preventDefault();
        const p = useBuffersStore.getState().activePath;
        if (p) void saveBuffer(p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openDialog, saveBuffer]);

  // 查找面板状态 + 当前缓冲类型（非文本不显示面板）
  const findOpen = useFindStore((s) => s.open);
  const activeKind = useBuffersStore(
    (s) => s.buffers.find((b) => b.path === s.activePath)?.kind ?? null,
  );

  // 面板关闭时清理所有编辑器（含隐藏缓冲）残留的搜索高亮
  useEffect(() => {
    if (!findOpen) clearAllSearchQueries();
  }, [findOpen]);

  // 切到非文本缓冲（diff / Graph / 图片 / PDF）时，隐藏上一个编辑器残留的浮层。
  // CM6 的补全/悬浮提示渲染在 body 上，不随 buffer-pane 的 hidden 一起消失，
  // 会浮在 diff 正文上遮挡代码；拖拽影像同理。
  useEffect(() => {
    const floating = activeKind !== "text";
    document.body.classList.toggle("pane-float-suppressed", floating);
    return () => document.body.classList.remove("pane-float-suppressed");
  }, [activeKind]);

  // 切到非文本缓冲（图片 / PDF）时关闭查找面板
  useEffect(() => {
    if (findOpen && activeKind !== "text") useFindStore.getState().closeFind();
  }, [findOpen, activeKind]);

  // 查找快捷键：Ctrl+F / Ctrl+H 打开；F3 / Shift+F3 导航；Esc 关闭；Ctrl+Shift+F 打开全局搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const fs = useFindStore.getState();
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === "f") {
        e.preventDefault();
        if (fs.open) findPanelBridge.focusFind?.();
        else fs.openFind();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && k === "h") {
        e.preventDefault();
        fs.openFind({ replaceMode: true });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === "f") {
        e.preventDefault();
        useAppStore.getState().setSidebarView("search");
        return;
      }
      if (!fs.open) return;
      if (e.key === "F3") {
        e.preventDefault();
        if (e.shiftKey) findPanelBridge.prev?.();
        else findPanelBridge.next?.();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        fs.closeFind();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <section className="center">
      {menu && menu.path === activePath && <SelectionChatMenu {...menu} onClose={() => setMenu(null)} />}
      <TabBar onFind={() => useFindStore.getState().openFind()} />

      {showEditorToolbar && <EditorToolbar />}

      <div className="code-wrap">
        {buffers.length === 0 ? (
          <div className="empty">
            <img
              className="empty-mark"
              src="/logo.svg"
              alt="Zetla"
              draggable={false}
            />
            <div className="big">未打开任何文档</div>
            <p>按 Ctrl+O 或「文件 → 打开文件…」选择 .tex 文档开始编辑</p>
          </div>
        ) : (
          buffers.map((b) => (
            <div
              key={b.path}
              className="buffer-pane"
              hidden={b.path !== activePath}
              onContextMenu={e => {
                if (b.kind !== "text") return;
                const view = handles.current[b.path]?.getView();
                if (!view || !view.contentDOM.contains(e.target as Node)) return;
                const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
                if (pos !== null && !view.state.selection.ranges.some(r => pos >= r.from && pos <= r.to)) {
                  view.dispatch({ selection: { anchor: pos } });
                }
                const lang = useLangOverride.getState().byPath[b.path] ?? langOf(b.path);
                const source = lang === "latex" ? quoteSelection(view.state, b.path) : null;
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, path: b.path, source, view });
              }}
            >
              {b.mounted || b.path === activePath ? (
                b.kind === "image" ? (
                  <ImageViewer path={b.path} name={b.name} />
                ) : b.kind === "pdf" ? (
                  <PdfPreview path={b.path} style={{ position: "absolute", inset: 0 }} />
                ) : b.kind === "figure" ? (
                  <FigurePreviewTab />
                ) : b.kind === "diagram" ? (
                  <Suspense
                    fallback={
                      <div style={{ padding: 24, color: "var(--fg-muted, #888)" }}>
                        加载绘图工作台…
                      </div>
                    }
                  >
                    <DiagramTab />
                  </Suspense>
                ) : b.kind === "settings" ? (
                  <SettingsTab pane={b.pane} />
                ) : b.kind === "diff" ? (
                  <Suspense fallback={<div className="side-loading">加载差异…</div>}>
                    <DiffTab />
                  </Suspense>
                ) : b.kind === "git-workbench" ? (
                  <Suspense fallback={<div className="side-loading">加载 Git 工作台…</div>}>
                    <GitWorkbenchTab page={b.page ?? "changes"} />
                  </Suspense>
                ) : (
                  <LaTeXEditor
                    ref={setHandle(b.path)}
                    value={b.content}
                    height="100%"
                    lineWrapping={settings.editor.lineWrapping}
                    onChange={(v) => updateContent(b.path, v)}
                    onSave={() => saveBuffer(b.path)}
                    onCursorChange={(line, col) => {
                      // 只接收活动编辑器的光标事件
                      if (useBuffersStore.getState().activePath === b.path) setCursor({ line, col });
                    }}
                    onJumpToPdf={(line, col) => void jumpToPdfFromSource(b.path, line, col)}
                    path={b.path}
                    placeholder="开始输入 LaTeX…"
                  />
                )
              ) : null}
            </div>
          ))
        )}
        {/* M1-find：单文件查找替换浮动面板（仅文本缓冲显示） */}
        {findOpen && activeKind === "text" && <FindReplacePanel />}
      </div>
    </section>
  );
}

export default EditorWorkspace;
