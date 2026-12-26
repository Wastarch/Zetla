// 全局状态（zustand）—— 项目、编译、编辑器的共享状态
import { create } from "zustand";
import type { CompileResult, CompileStepProgress, ProjectInfo, TexDistInfo } from "@/types";
import { OUTLINE_H_DEFAULT, BUILD_FILES_H_DEFAULT } from "@/outline/outlineLayout";

export type CompileStatus = "idle" | "running" | "ok" | "error" | "cancelled";

/** 内置侧栏视图（M1-5a/M1-12a/M1-14f）。M1-8 起侧栏视图集合对外开放：
 *  模块可经 LatexModule.view 声明自带视图（如 "table"），故 SidebarView 放宽为 string。
 *  M1-12a：原「符号 / 公式」两视图合并为「公式」单视图（内部含 快捷工具/公式模板 两页签，
 *  输入/输出双区结构，见 src/project/MathView.tsx）
 *  M1-28：大纲改为资源管理器底部 section，不再是独立视图（Ctrl+B 2 空缺）。 */
export const BUILTIN_SIDEBAR_VIEWS = ["explorer", "math", "references", "search"] as const;
export type BuiltinSidebarView = (typeof BUILTIN_SIDEBAR_VIEWS)[number];
/**
 * 侧栏视图 id：内置 4 项 + 模块自带视图（运行期由 ModuleViewDecl 提供）。
 * 用 `string & {}` 保留内置值字面量提示，同时允许任意模块视图 id。
 */
export type SidebarView = BuiltinSidebarView | (string & {});

/** 偏好设置页当前打开的页签（null = 关闭） */
export type SettingsPane =
  | "general"
  | "build"
  | "editor"
  | "pdf"
  | "look"
  | "snippets"
  | "about"
  | "modules"
  | "diagram"
  | "zotero";

/** 全局状态接口（M0-13：useWindowMemory 订阅布局字段需要类型） */
export type LogTab = "errors" | "warnings" | "all" | "terminal" | "chat";

export interface AppState {
  // ── 布局 ──
  /** M0-13 前移：资源树可见性（视图菜单/快捷键切换） */
  sidebarVisible: boolean;
  toggleSidebar: () => void;
  /** M1-5a：侧栏当前视图（活动栏竖排图标切换；仅会话内记忆，不落盘） */
  sidebarView: SidebarView;
  /** M1-5a：活动栏点击 —— 同视图再点=折叠，异视图=切换并展开 */
  selectSidebarView: (v: SidebarView) => void;
  /** M1-5a：菜单/快捷键直接指定视图（总是展开，不折叠） */
  setSidebarView: (v: SidebarView) => void;

  /** M0-13：侧栏宽度（170–560，拖拽写入，偏好设置持久化） */
  sidebarWidth: number;
  /** M0-13：编辑区/预览比例（0.2–0.75，拖拽写入，偏好设置持久化） */
  previewRatio: number;
  /** PDF 预览内「缩略图/目录」侧栏宽度（110–380，拖拽写入，偏好设置持久化） */
  pvSideWidth: number;
  /** M1-28：资源管理器底部大纲区是否展开（持久化；首次默认展开） */
  outlineExpanded: boolean;
  toggleOutline: () => void;
  /** M1-28：大纲区展开高度（96–480，拖拽顶部横线调整；持久化） */
  outlineHeight: number;
  setOutlineHeight: (h: number) => void;
  /** M1-39：资源管理器底部「构建文件」折叠面板是否展开（默认折叠，持久化） */
  buildFilesExpanded: boolean;
  toggleBuildFiles: () => void;
  /** M1-40：构建文件面板展开高度（96–480，拖拽顶部横线调整；持久化） */
  buildFilesHeight: number;
  setBuildFilesHeight: (h: number) => void;
  /** M1-41：手动清理构建产物后强制构建文件面板重列（会话内，不持久化） */
  buildFilesRev: number;
  bumpBuildFilesRev: () => void;

  // ── 偏好设置（M0-14a）──
  /** 设置页状态：null 关闭；否则为打开时停留的页签 */
  settingsDialog: SettingsPane | null;
  openSettings: (pane?: SettingsPane) => void;
  closeSettings: () => void;

  // ── PDF 预览（M0-10）──
  previewVisible: boolean;
  togglePreview: () => void;
  /** 最近一次「成功」编译的 PDF 路径（失败时保留旧值，不清屏） */
  previewPdf: string | null;
  /** 成功编译计数：同路径重编译也能触发重新加载 */
  previewRev: number;
  /** 直接展示指定 PDF（项目树 / 文件菜单打开已有 PDF） */
  showPdf: (path: string) => void;

  // ── SyncTeX 正向跳转目标（M1-4）──
  /** 源码 Ctrl+点击 → PDF 高亮 + 滚动定位；seq 保证重复跳同一位置仍触发。
   *  x/y/w/h 为 pt（scale=1 基准，y 自页顶向下） */
  pdfSync: { page: number; x: number; y: number; w: number; h: number; seq: number } | null;
  setPdfSync: (t: { page: number; x: number; y: number; w: number; h: number }) => void;

  // ── 实时预览「静默锚定」目标（M1-18c）──
  /** live 编译完成后把 PDF 滚到光标所在位置：只滚动定位，**不**闪现高亮（区别于 pdfSync）。
   *  坐标同 pdfSync（pt，y 自页顶向下）；seq 保证同一位置连续触发也会重新应用 */
  pdfAnchor: { page: number; x: number; y: number; w: number; h: number; seq: number } | null;
  setPdfAnchor: (t: { page: number; x: number; y: number; w: number; h: number }) => void;

  // ── 项目 ──
  project: ProjectInfo | null;
  openProject: (p: ProjectInfo) => void;
  closeProject: () => void;

  // ── 编译 ──
  compileStatus: CompileStatus;
  compilePct: number;
  compileCurrent: string;
  lastResult: CompileResult | null;
  /** M2：当前正在跑的 Recipe 步骤（null = 未开始 / 已结束），状态栏进度条旁展示 */
  compileStep: CompileStepProgress | null;
  /** 已接受的最大任务代号：latest-wins 下旧任务的迟到事件不得覆盖新任务 */
  compileStepSeq: number;
  setCompiling: (pct: number, current: string) => void;
  setCompileStep: (s: CompileStepProgress | null) => void;
  setCompileDone: (r: CompileResult) => void;
  resetCompile: () => void;

  // ── 编译日志（M0-9：原始输出；M0-12：错误/警告结构化页签） ──
  logVisible: boolean;
  toggleLog: () => void;
  /** M1-16：日志面板高度（120–560，拖拽上边界写入，偏好设置持久化） */
  logHeight: number;
  setLogHeight: (h: number) => void;
  /** 底部日志面板当前页签（terminal = 内置终端，feat/terminal） */
  logTab: LogTab;
  setLogTab: (t: LogTab) => void;
  compileLog: string[];
  appendLog: (lines: string[]) => void;
  clearLog: () => void;

  // ── 快捷插入片段浮层（M2-5b：菜单「插入 → 插入代码片段…」唤起） ──
  /** 浮层开关；插入动作直接展开选中片段（不依赖补全扩展，空前缀可用） */
  snippetPickerOpen: boolean;
  setSnippetPickerOpen: (open: boolean) => void;

  // ── TeX 环境（M0-15a）──
  /** 最近一次发行版检测结果（null=尚未检测） */
  env: TexDistInfo | null;
  /** 环境引导面板开关 */
  envGuideOpen: boolean;
  /** 自动安装向导开关（M0-15b/c） */
  envSetupOpen: boolean;
  /** dev-only：模拟「未检测到 TeX」（仅引导面板调试按钮使用，不落盘，重启重置） */
  envDebugMock: boolean;
  setEnv: (info: TexDistInfo | null) => void;
  setEnvGuideOpen: (open: boolean) => void;
  setEnvSetupOpen: (open: boolean) => void;
  setEnvDebugMock: (on: boolean) => void;
}

/** 日志保留上限（防止长时间编译吃内存） */
const LOG_LIMIT = 800;

export const useAppStore = create<AppState>((set) => ({
  sidebarVisible: true,
  toggleSidebar: () => set((s) => ({ sidebarVisible: !s.sidebarVisible })),
  sidebarView: "explorer",
  selectSidebarView: (v) =>
    set((s) =>
      s.sidebarView === v
        ? { sidebarVisible: !s.sidebarVisible }
        : { sidebarView: v, sidebarVisible: true },
    ),
  setSidebarView: (v) => set({ sidebarView: v, sidebarVisible: true }),
  sidebarWidth: 258,
  previewRatio: 0.5,
  pvSideWidth: 132,
  outlineExpanded: true,
  toggleOutline: () => set((s) => ({ outlineExpanded: !s.outlineExpanded })),
  outlineHeight: OUTLINE_H_DEFAULT,
  setOutlineHeight: (h) => set({ outlineHeight: h }),
  buildFilesExpanded: false,
  toggleBuildFiles: () => set((s) => ({ buildFilesExpanded: !s.buildFilesExpanded })),
  buildFilesHeight: BUILD_FILES_H_DEFAULT,
  setBuildFilesHeight: (h) => set({ buildFilesHeight: h }),
  buildFilesRev: 0,
  bumpBuildFilesRev: () => set((s) => ({ buildFilesRev: s.buildFilesRev + 1 })),

  // ── 偏好设置（M0-14a）──
  settingsDialog: null,
  openSettings: (pane = "build") => set({ settingsDialog: pane }),
  closeSettings: () => set({ settingsDialog: null }),

  previewVisible: true,
  togglePreview: () => set((s) => ({ previewVisible: !s.previewVisible })),
  previewPdf: null,
  previewRev: 0,
  showPdf: (path) =>
    set((s) => ({
      previewPdf: path,
      previewRev: s.previewRev + 1,
      previewVisible: true,
    })),

  pdfSync: null,
  setPdfSync: (t) =>
    set((s) => ({
      pdfSync: { ...t, seq: (s.pdfSync?.seq ?? 0) + 1 },
    })),

  pdfAnchor: null,
  setPdfAnchor: (t) =>
    set((s) => ({
      pdfAnchor: { ...t, seq: (s.pdfAnchor?.seq ?? 0) + 1 },
    })),

  project: null,
  openProject: (p) =>
    set({
      project: p,
      lastResult: null,
      compileStatus: "idle",
      compileStep: null,
      previewPdf: null,
      previewRev: 0,
    }),
  closeProject: () =>
    set({
      project: null,
      lastResult: null,
      compileStatus: "idle",
      compilePct: 0,
      compileStep: null,
      previewPdf: null,
      previewRev: 0,
    }),

  compileStatus: "idle",
  compilePct: 0,
  compileCurrent: "",
  lastResult: null,
  compileStep: null,
  compileStepSeq: 0,
  setCompiling: (pct, current) =>
    set({ compileStatus: "running", compilePct: pct, compileCurrent: current }),
  setCompileStep: (s) =>
    set((state) => {
      // 清显示时保留已见代号：否则被顶替的旧任务事件又能重新写进来
      if (s === null) return { compileStep: null };
      // 旧任务（代号更小）的迟到事件一律丢弃
      if (s.seq < state.compileStepSeq) return {};
      return { compileStep: s, compileStepSeq: s.seq };
    }),
  setCompileDone: (r) =>
    set((s) => {
      // 只有成功且拿到产物才更新预览；失败保留上一次成功的 PDF
      const fresh = r.status === "ok" && !!r.pdfPath;
      return {
        compileStatus:
          r.status === "ok" ? "ok" : r.status === "cancelled" ? "cancelled" : "error",
        lastResult: r,
        compilePct: 100,
        compileCurrent: "",
        compileStep: null,
        previewPdf: fresh ? r.pdfPath! : s.previewPdf,
        previewRev: fresh ? s.previewRev + 1 : s.previewRev,
      };
    }),
  resetCompile: () =>
    set({ compileStatus: "idle", compilePct: 0, compileCurrent: "", compileStep: null }),

  logVisible: false,
  toggleLog: () => set((s) => ({ logVisible: !s.logVisible })),
  logHeight: 212,
  setLogHeight: (h) => set({ logHeight: h }),
  logTab: "errors",
  setLogTab: (t) => set({ logTab: t }),
  compileLog: [],
  appendLog: (lines) =>
    set((s) => {
      if (lines.length === 0) return s;
      const next = s.compileLog.concat(lines);
      return { compileLog: next.length > LOG_LIMIT ? next.slice(-LOG_LIMIT) : next };
    }),
  clearLog: () => set({ compileLog: [] }),

  // ── 快捷插入片段浮层 ──
  snippetPickerOpen: false,
  setSnippetPickerOpen: (open) => set({ snippetPickerOpen: open }),

  // ── TeX 环境（M0-15a）──
  env: null,
  envGuideOpen: false,
  envSetupOpen: false,
  envDebugMock: false,
  setEnv: (info) => set({ env: info }),
  setEnvGuideOpen: (open) => set({ envGuideOpen: open }),
  setEnvSetupOpen: (open) => set({ envSetupOpen: open }),
  setEnvDebugMock: (on) => set({ envDebugMock: on }),
}));
