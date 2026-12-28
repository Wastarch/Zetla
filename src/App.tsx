// LaTeX 工作台 · 应用入口
// M0-5：mockup 全屏结构 .app > .workspace > .center（M0-6 加 sidebar、M0-13 加 titlebar/menubar/preview）
// M0-13：三栏宽度/显隐进 store（useWindowMemory 负责持久化与启动恢复），验收抽屉 LabDrawer 已移除
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/core/store";
import { useSettingsEffects, useSettingsStore } from "@/core/settings";
import { onThemeFallback, reloadUserThemes } from "@/core/theme";
import { checkEnvOnStartup } from "@/env/useEnvCheck";
import { EditorWorkspace } from "@/editor/EditorWorkspace";
import { Sidebar } from "@/project/Sidebar";
import { ActivityBar } from "@/project/ActivityBar";
import { CtxMenu } from "@/project/CtxMenu";
import { EntryDialog } from "@/project/EntryDialog";
import { CreateFileAskDialog } from "@/project/CreateFileAskDialog";
import { DeleteAskDialog } from "@/project/DeleteAskDialog";
import { ProjectSwitcher } from "@/project/ProjectSwitcher";
import { ProjectActionDialog } from "@/project/ProjectActionDialog";
import { ToastHost } from "@/ui/ToastHost";
import { TemplateWizard } from "@/template/TemplateWizard";
import { TemplateLibraryDialog } from "@/template/TemplateLibraryDialog";
import { TemplateCraftDialog } from "@/template/TemplateCraftDialog";
import { WelcomeScreen } from "@/project/WelcomeScreen";
import { useProjectStore, notify } from "@/project/useProject";
import { useBuffersStore } from "@/editor/useBuffers";
import { ProjectSettingsDialog } from "@/ui/ProjectSettingsDialog";
import { MenuBar } from "@/ui/MenuBar";
import { StatusBar } from "@/ui/StatusBar";
import { LogPanel } from "@/ui/LogPanel";
import { SettingsDialog } from "@/ui/SettingsDialog";
import { EnvGuideDialog } from "@/ui/EnvGuideDialog";
import { EnvSetupWizard } from "@/env/EnvSetupWizard";
// Git 工作台 · U0：右栏由固定 PDF 预览改为上下文面板（PDF 审阅 / 详情 双页签，PDF 保活）
import { activateArticle, articleFor, useWorkspace } from "@/project/workspace";
import { useChat } from "@/modules/chat/useChat";
import { ContextPane } from "@/modules/git/workbench/ContextPane";
import { useCompileBridge } from "@/compile/useCompile";
import { useModuleRuntime } from "@/core/useModuleRuntime";
import { useProjectWatch } from "@/project/useProjectWatch";
import { useUpdateCheck } from "@/modules/updater/useUpdateCheck";
import { startReferenceWatcher } from "@/modules/reference/useReferenceStore";
// Zotero 联动 · P2：沉浸式引用插入浮层（Ctrl+Alt+K；状态由模块级 store 驱动）
import { CitationPicker } from "@/modules/zotero/CitationPicker";
// Zotero 联动 · P11：新建 .bib 后「补齐引用环境」确认窗（全局，store 驱动）
import { BibSetupDialog } from "@/modules/zotero/BibSetupDialog";
// M2-5b：快捷输入代码片段浮层（插入菜单唤起；store 驱动开关）
import { SnippetPicker } from "@/ui/SnippetPicker";
import { refreshUserSnippets } from "@/editor/snippetsSupport";
import { useAutosave } from "@/editor/useAutosave";
import { useWindowMemory } from "@/window/useWindowMemory";
// M2 · 图片插入 TikZ · P2：暂存图的启动扫描与换项目清理
import {
  discardSessionStagedImages,
  sweepStagedImages,
} from "@/modules/diagram/imageStaging";
import "./styles/zetla.css";
import "./App.css";

/** M1-5a：活动栏固定宽度（常驻左侧；须与 zetla.css 中 .activity 的 width 一致） */
const ACTIVITY_W = 44;

function App() {
  // M0-13：侧栏/预览宽度与显隐进全局 store（useWindowMemory 启动恢复 + 防抖持久化）
  const sidebarVisible = useAppStore((s) => s.sidebarVisible);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const previewVisible = useAppStore((s) => s.previewVisible);
  const previewRatio = useAppStore((s) => s.previewRatio);
  const settingsPane = useAppStore((s) => s.settingsDialog);
  // M1-15a：无活动项目且无打开文档 → 欢迎页（替换编辑区；见 WelcomeScreen）
  // loaded 门控：设置加载完成前不显示，避免启动恢复上次项目时欢迎页闪现
  const loaded = useSettingsStore((s) => s.loaded);
  const root = useProjectStore((s) => s.root);
  const standaloneDir = useBuffersStore((s) => {
    if (root || !s.activePath || !s.buffers.some(b => b.path === s.activePath && b.kind === "text")) return null;
    const end = Math.max(s.activePath.lastIndexOf("/"), s.activePath.lastIndexOf("\\"));
    return end < 0 ? null : s.activePath.slice(0, end + 1);
  });
  const ws = useWorkspace(s => s.current);
  const activeFile = useBuffersStore(s => s.activePath);
  const owner = articleFor(ws, activeFile);
  useEffect(() => {
    if (owner && owner !== useProjectStore.getState().root && !useProjectStore.getState().restoring && !useWorkspace.getState().busy) {
      void activateArticle(owner, activeFile ?? undefined, false);
    }
  }, [owner, activeFile]);
  const chatRoot = owner ?? root ?? standaloneDir;
  useEffect(() => { useChat.getState().reset(chatRoot); }, [chatRoot]);
  useEffect(() => {
    useAppStore.setState({ logVisible: root !== null });
  }, [root]);
  const restoring = useProjectStore((s) => s.restoring);
  const bufferCount = useBuffersStore((s) => s.buffers.length);
  const showWelcome = loaded && !restoring && !ws && root === null && bufferCount === 0;

  // 拖拽中读 avail 不批最新值，用 ref
  const wsRef = useRef<HTMLDivElement | null>(null);
  const [wsW, setWsW] = useState(() => window.innerWidth);

  // M0-9：编译事件桥（全应用只注册一次）
  useCompileBridge();
  // M1-1：模块接口层运行时（能力登记 / DEV 演示模块 / 设置→注册表 / 总线钩子）
  useModuleRuntime();
  // M1-13：启动自动检测更新一次（Gitee 优先 → GitHub 兜底）
  useUpdateCheck();
  // M0-9a：项目目录变更 → 资源树自动刷新
  useProjectWatch();
  // M1-14a：引用索引监听（项目树 / 已打开 .bib 变更 → 防抖重建 key 索引）
  useEffect(() => {
    startReferenceWatcher();
  }, []);
  // M0-14a：偏好设置启动加载 + 编辑器 CSS 生效 + 定时自动保存
  useEffect(() => {
    void useSettingsStore.getState().load();
  }, []);
  // M2-5b：启动加载用户自定义片段（合并进编辑器补全源；失败仅内置包可用）
  useEffect(() => {
    void refreshUserSnippets();
  }, []);
  // M0-15a/15b：启动检测 TeX 环境；未找到时自动打开引导（每次启动一次，检测失败不弹窗）
  useEffect(() => {
    void checkEnvOnStartup();
  }, []);
  // P2：启动扫描清掉上次会话遗留的孤儿暂存图；Rust 侧对已被 .tex 引用的会保守保留。
  // root 变化时（换项目 / 关闭项目）清理旧项目的暂存；Tab 仍开且源码仍含图片节点时
  // 由 imageStaging 延后到关 Tab，避免打断继续编辑。
  useEffect(() => {
    void sweepStagedImages();
  }, []);
  useEffect(() => {
    if (!root) return;
    return () => {
      void discardSessionStagedImages({ keepIfEditing: true });
    };
  }, [root]);
  // N3：主题 id 缺失/非法时统一提示。必须先于 useSettingsEffects 注册，
  // 否则启动回退（在 useSettingsEffects 的 effect 里发生）会早于监听错过事件。
  useEffect(
    () =>
      onThemeFallback(({ requested, fallbackId, reason }) => {
        const label = reason === "missing" ? "不存在" : "非法";
        notify(`风格主题「${requested}」${label}，已切换到 ${fallbackId}`, "err");
      }),
    [],
  );
  // N4：先把 config_dir/Zetla/themes 的用户包扫进注册表，再允许应用主题。
  // 顺序颠倒会把合法的导入 id 当成缺失主题回退并误报 toast（原生模块加载是异步的）。
  const [themesReady, setThemesReady] = useState(false);
  useEffect(() => {
    void reloadUserThemes().finally(() => setThemesReady(true));
  }, []);
  useSettingsEffects(themesReady);
  useAutosave();
  // M0-13：窗口几何/布局/上次项目（settings 加载完成后统一恢复）
  useWindowMemory();

  const draggingRef = useRef(false);
  const RESIZER_W = 5;
  const avail = Math.max(
    0,
    wsW - ACTIVITY_W - (sidebarVisible ? sidebarWidth + RESIZER_W : 0) - RESIZER_W,
  );
  /** 预览宽度：比例换算，预览≥300、编辑区≥360 兜底 */
  const previewW = Math.round(
    Math.min(Math.max(previewRatio * avail, 300), Math.max(300, avail - 360)),
  );
  const availRef = useRef(avail);
  availRef.current = avail;

  useEffect(() => {
    const el = wsRef.current;
    if (!el) return;
    setWsW(el.clientWidth);
    const ro = new ResizeObserver(() => setWsW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const startResize = useCallback(() => {
    draggingRef.current = true;
    document.body.classList.add("col-resizing");
  }, []);
  // 右侧预览拖拽：从窗口右缘往左量宽度
  const prevDragRef = useRef(false);
  const startPrevResize = useCallback(() => {
    prevDragRef.current = true;
    document.body.classList.add("col-resizing");
  }, []);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (draggingRef.current) {
        // 侧栏左边界在活动栏右侧 → 宽度 = 指针 x − 活动栏宽
        useAppStore.setState({
          sidebarWidth: Math.min(Math.max(e.clientX - ACTIVITY_W, 170), 560),
        });
      }
      if (prevDragRef.current) {
        // 从窗口右缘量，换算成比例（拖拽后窗口缩放仍按比例分配）
        const a = Math.max(availRef.current, 1);
        useAppStore.setState({
          previewRatio: Math.min(0.75, Math.max(0.2, (window.innerWidth - e.clientX) / a)),
        });
      }
    };
    const onUp = () => {
      if (!draggingRef.current && !prevDragRef.current) return;
      draggingRef.current = false;
      prevDragRef.current = false;
      document.body.classList.remove("col-resizing");
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  return (
    <div className="app">
      <MenuBar />
      <div className="workspace" ref={wsRef}>
        {/* M1-5a：活动栏常驻（侧栏折叠时仍在，用于切回/展开） */}
        <ActivityBar />
        {sidebarVisible && (
          <>
            <Sidebar style={{ width: sidebarWidth }} />
            <div
              className="resizer"
              title="拖拽调整侧栏宽度"
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                startResize();
              }}
            />
          </>
        )}
        {/* M1-16：右侧主列（VSCode 式）—— 日志面板停靠在主列底部，
            不横跨侧栏；侧栏保持整列高度 */}
        <div className="main-col">
          {showWelcome ? (
            <WelcomeScreen />
          ) : ws && !activeFile ? (
            <div className="main-row" aria-label="工作区编辑区" />
          ) : (
            <div className="main-row">
              <EditorWorkspace />
              {previewVisible && (
                <>
                  <div
                    className="resizer"
                    title="拖拽调整预览宽度"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      startPrevResize();
                    }}
                  />
                  <ContextPane style={{ width: previewW }} />
                </>
              )}
            </div>
          )}
          <LogPanel />
        </div>
      </div>
      <StatusBar />
      <CitationPicker />
      <BibSetupDialog />
      <SnippetPicker />
      <ToastHost />
      <CtxMenu />
      <EntryDialog />
      <CreateFileAskDialog />
      <DeleteAskDialog />
      <ProjectSwitcher />
      <ProjectActionDialog />
      <TemplateWizard />
      <TemplateLibraryDialog />
      <TemplateCraftDialog />
      <ProjectSettingsDialog />
      {settingsPane !== null && <SettingsDialog />}
      {/* M0-15a：TeX 环境引导（放在设置页之后，同开时叠在其上层） */}
      <EnvGuideDialog />
      {/* M0-15b：TeX 自动安装向导 */}
      <EnvSetupWizard />
    </div>
  );
}

export default App;
