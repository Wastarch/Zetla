// M0-6 · 项目域 store（zustand）—— 见 docs/开发计划.md M0-6
// 职责：打开/刷新项目、树展开与选中、右键菜单与新建/重命名/删除、资源管理器定位
// 反馈复用编辑域 toast（EditorWorkspace 渲染 useBuffersStore.notice）
import { create } from "zustand";
import { open as openFileDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { configApi, clipboardApi, projectApi } from "@/ipc/invoke";
import { useAppStore } from "@/core/store";
import { useSettingsStore } from "@/core/settings";
import { useBuffersStore } from "@/editor/useBuffers";
import {
  filterTopLevel,
  isSameOrInside,
  parentDir,
  pathKey,
  planExternalImport,
  uniqueCopyName,
  type TreeDropMode,
} from "./treeDrop";
import { compiledPdfName, findNamedPdf, pickArtifactPdf } from "./pdfPreload";
import type { ClipboardFiles, EntryKind, ProjectNode, ProjectTree } from "@/types";

/** 统一 toast 反馈（写入编辑域 notice） */
export function notify(text: string, kind: "ok" | "err" = "ok"): void {
  useBuffersStore.setState({ notice: { text, kind } });
}

export interface CtxState {
  x: number;
  y: number;
  kind: "file" | "dir" | "blank" | "workspace" | "member";
  /** 文件/目录绝对路径；blank 时为项目根 */
  path: string | null;
}

export type EntryDialog =
  | {
      mode: "create";
      /** tex = 旧 .tex 专用（自动补后缀）；file = 任意文件（后缀由 ext 决定）；dir = 目录 */
      kind: "tex" | "file" | "dir";
      dir: string;
      initial: string;
      /** M0-6b：新建文件的后缀（".tex" / ".bib" / "" 表无后缀）；缺省视为 ".tex" */
      ext?: string;
    }
  | { mode: "article"; path: string; initial: string }
  | { mode: "renameWorkspace"; path: string; initial: string }
  | { mode: "workspace"; dir: string; initial: string }
  | { mode: "rename"; from: string; initial: string };

/** M1-43：引入文件跳转未找到时的「创建文件」确认（应用内自建 modal，CreateFileAskDialog 消费） */
export interface CreateFileAsk {
  /** 创建目录（绝对路径） */
  dir: string;
  /** 最终段名（可含后缀；ext 决定是否补） */
  name: string;
  /** 目标未写后缀时补的后缀（".tex" / ".bib"） */
  ext?: string;
  /** 确认框展示用的项目相对完整路径 */
  displayPath: string;
  /** 目标带子目录时提示「缺失的父目录会一并创建」 */
  withParentHint: boolean;
}

/** 输入名是否已带后缀（`a.md` → true；`a` / `a.` / `a.b/c` → false） */
export function hasExt(name: string): boolean {
  return /\.[^./\\]+$/.test(name);
}

/** 合并后缀：已带后缀以输入为准，否则拼接（ext 为空串 = 无后缀） */
export function withExt(name: string, ext?: string): string {
  if (!ext || hasExt(name)) return name;
  return `${name}${ext.startsWith(".") ? ext : `.${ext}`}`;
}

/** 树剪贴板（会话级内存，不进系统剪贴板、不持久化） */
export interface Clip {
  mode: "copy" | "cut";
  paths: string[];
}

/** M1-15d：项目生命周期动作（自建确认/输入对话框；不用 prompt） */
export type ProjectAction =
  | { kind: "rename"; path: string; name: string }
  | { kind: "delete"; path: string; name: string };

/** 把树内复制/剪切同步到系统剪贴板：资源管理器里可直接粘贴；
 *  同时让 pasteInto 能区分「外部刚复制」与「应用内剪贴板」，避免用到旧路径列表。 */
function syncClipboardToSystem(paths: string[], cut: boolean): void {
  void clipboardApi
    .writeFiles(paths, cut)
    .catch((e) => console.warn("[clipboard]", e));
}

/** 系统剪贴板读取失败/无文件时统一返回 null（走应用内剪贴板） */
async function readOsClip(): Promise<ClipboardFiles | null> {
  try {
    const files = await clipboardApi.readFiles();
    return files.paths.length > 0 ? files : null;
  } catch (e) {
    console.warn("[clipboard]", e);
    return null;
  }
}

/** 剪切粘贴落地后清一次系统剪贴板：否则资源管理器再粘一次会去找已移动的源 */
function clearOsClipboard(): void {
  useProjectStore.setState({ osClip: null });
  void clipboardApi.writeFiles([], false).catch(() => {});
}

/** 在树节点中递归查找（键盘粘贴需要判断选中是文件还是目录） */
export function findNode(
  nodes: ProjectNode[] | undefined,
  path: string,
): ProjectNode | null {
  if (!nodes) return null;
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.type === "dir" && n.children) {
      const hit = findNode(n.children, path);
      if (hit) return hit;
    }
  }
  return null;
}

export function base(p: string): string {
  const segs = p.split(/[\\/]/);
  return segs[segs.length - 1] || p;
}

/** 可插入的图件格式（图片 + PDF；EPS 由 xelatex 直接支持，pdflatex 需 epstopdf）。
 *  LaTeX graphicx 对 png/jpg/pdf 原生支持，svg 需 svg 包，故 svg 仅作预览/查看。 */
export const EXT_IMG = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "eps", "tif", "tiff", "avif", "pdf",
]);

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function parentOf(p: string): string {
  return p.replace(/[\\/][^\\/]+$/, "");
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return dir.endsWith(sep) || dir.endsWith("/") ? dir + name : dir + sep + name;
}

/**
 * 剪切式的跨目录移动：同盘 rename 一步完成；跨盘（Windows 无法 rename 到另一分区）
 * 回退成「复制 + 删除源」——与资源管理器一致。复制成功但删源失败时报错，不静默留双份。
 */
async function moveExternal(src: string, to: string): Promise<void> {
  try {
    await projectApi.renameEntry(src, to);
    return;
  } catch {
    await projectApi.copyEntry(src, to);
    try {
      await projectApi.removeEntry(src);
    } catch (e) {
      throw new Error(`${base(src)} 已复制到目标，但删除源失败：${String(e)}`);
    }
  }
}

/**
 * 编译产物位置（与 compile.rs 的 run_job 一致）：
 * M1-15f 起显式 outputDir（相对项目根）时产物在 <root>/<outputDir>/<主文件名>.pdf，
 * 否则与旧版一致落主文件同目录。
 */
export function expectedPdfPath(
  mainFile: string,
  outputDir?: string | null,
  root?: string | null,
): string {
  const stem = base(mainFile).replace(/\.tex$/i, "");
  if (outputDir && outputDir.trim() && root && root.trim()) {
    return joinPath(joinPath(root, outputDir.trim().replace(/\\/g, "/")), `${stem}.pdf`);
  }
  return joinPath(parentOf(mainFile), `${stem}.pdf`);
}

/**
 * M1-15i：把某项目当前打开的标签页 upsert 进持久化 projectSessions（立即写盘，不走防抖）。
 * 切换项目前调用；防抖快照（useWindowMemory）工作期间持续刷新当前项目条目，
 * 这里兜住「切走那一刻」的最终状态，保证其它项目的标签记忆跨重启可恢复。
 */
function captureProjectSession(root: string): void {
  const bs = useBuffersStore.getState();
  const under = (p: string): boolean =>
    p.startsWith(`${root}\\`) || p.startsWith(`${root}/`);
  const openFiles = bs.buffers.filter((b) => under(b.path)).map((b) => b.path);
  const activeFile = bs.activePath && under(bs.activePath) ? bs.activePath : null;
  const st = useSettingsStore.getState();
  const prev = st.persisted.session.projectSessions ?? [];
  const projectSessions = [
    ...prev.filter((p) => p.project !== root),
    { project: root, openFiles, activeFile },
  ];
  void st.persist({ session: { ...st.persisted.session, projectSessions } });
}

/** M1-38：项目树扫描统一取当前「显示隐藏文件」开关 */
function treeShowHidden(): boolean {
  return useSettingsStore.getState().settings.layout.showHiddenFiles === true;
}

/** 在树中按路径查找文件（Windows 路径不区分大小写，用实际大小写返回） */function findFileByPath(nodes: ProjectNode[], path: string): ProjectNode | null {
  const want = path.toLowerCase();
  for (const n of nodes) {
    if (n.type === "file" && n.path.toLowerCase() === want) return n;
    if (n.children) {
      const hit = findFileByPath(n.children, path);
      if (hit) return hit;
    }
  }
  return null;
}

/** Windows 文件名合法性（名称级校验，路径级由 Rust 兜底） */
export function validateName(name: string): string | null {
  if (name === "") return "名称不能为空";
  if (name === "." || name === "..") return "名称不合法";
  if (/[\\/:*?"<>|]/.test(name)) return '名称不能包含 \\ / : * ? " < > |';
  if (/[. ]$/.test(name)) return "名称不能以空格或点结尾";
  return null;
}

/** 树扫描序号：并发扫描只认最后一次（见 refresh 注释） */
let scanSeq = 0;

/** 已编译 PDF 预载序号：并发打开项目时只认最后一次（产物列表是异步 IPC） */
let pdfPreloadSeq = 0;

/**
 * 应用自己刚改了磁盘（导入/粘贴/拖拽/拖出）之后的收尾（调用方已 await 过一次 refresh）：
 *   1) 260ms 后再补扫一次 —— Rust 目录监听的 500ms 防抖刷新可能与本函数交错，
 *      补扫保证最终态一定是最新磁盘内容（多扫一次的成本远小于「文件没出现」的困惑）；
 *   2) 把落地的行滚进视野并闪一下高亮，明确告诉用户「东西进来了」。
 */
function refreshAfterChange(paths: string[] = []): void {
  window.setTimeout(() => void useProjectStore.getState().refresh(true), 260);
  flashTreePaths(paths);
}

/** 新落地行的高亮闪烁 + 滚动到可见（DOM 直接操作：行是下一帧才渲染出来的） */
function flashTreePaths(paths: string[]): void {
  if (paths.length === 0) return;
  const tick = () => {
    let first: HTMLElement | null = null;
    for (const p of paths) {
      const el = document.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(p)}"]`);
      if (!el) continue;
      first ??= el;
      el.classList.add("is-flash");
      window.setTimeout(() => el.classList.remove("is-flash"), 1200);
    }
    first?.scrollIntoView({ block: "nearest" });
  };
  window.setTimeout(tick, 60);
  window.setTimeout(tick, 280);
}

interface ProjectState {
  root: string | null;
  tree: ProjectTree | null;
  /** 树多选集合（M1-40，系统原生语义：单选/Ctrl 加减选/Shift 范围） */
  selected: string[];
  /** Shift 范围选择的锚点（最后一次普通点击/范围点击的起点） */
  anchor: string | null;
  /** 展开的目录（Set） */
  openDirs: Set<string>;
  ctx: CtxState | null;
  entryDialog: EntryDialog | null;
  /** M1-43：引入文件跳转未找到 → 应用内「创建文件」确认（自建 modal，不走系统原生） */
  createFileAsk: CreateFileAsk | null;
  /** M1-46：删除确认（应用内 modal，DeleteAskDialog 消费） */
  deleteAsk: { paths: string[] } | null;
  /** 树剪贴板（复制/剪切，会话级） */
  clip: Clip | null;
  /** 系统剪贴板里的文件（外部复制/剪切；探测结果，仅用于 UI 可用态） */
  osClip: ClipboardFiles | null;
  /** M0-7：从模板新建向导 */
  wizardOpen: boolean;
  /** 向导目标目录默认值（右键目录进入时指定） */
  wizardDir: string | null;
  /** M1-15e：向导预选模板 id（模板库「用此模板新建」传入） */
  wizardTemplateId: string | null;
  /** M1-15e：模板库对话框 */
  libraryOpen: boolean;
  /** 模板库打开时预选模板 id（向导「返回模板库」回填当前模板） */
  libraryInitialId: string | null;
  openLibrary: (templateId?: string) => void;
  closeLibrary: () => void;
  /** M1-16：「根据本项目制作模板」向导对话框 */
  craftOpen: boolean;
  openCraft: () => void;
  closeCraft: () => void;
  /** R5：项目设置对话框（图片目录等） */
  projectSettingsOpen: boolean;
  /** M1-15a：启动恢复上次项目进行中（欢迎页据此延后显示，避免闪现） */
  restoring: boolean;
  /** M1-15b：项目切换器（Ctrl+R / 文件→切换项目） */
  switcherOpen: boolean;
  openSwitcher: () => void;
  closeSwitcher: () => void;

  /** M1-15d：项目生命周期（重命名/删除）确认对话框 */
  projectAction: ProjectAction | null;
  openProjectAction: (a: ProjectAction) => void;
  closeProjectAction: () => void;
  /** M1-15d：重命名项目目录（拒绝活动 root）；成功后同步注册表 */
  renameProject: (path: string, newName: string) => Promise<void>;
  /** M1-15d：删除项目目录（拒绝活动 root）；成功后同步注册表 */
  deleteProject: (path: string) => Promise<void>;
  /** M1-15d：导出项目为 zip（保存对话框 + 排除 aux） */
  exportProject: (path: string) => Promise<void>;

  openProjectDialog: () => Promise<void>;
  openProject: (root: string, options?: { keepTabs: boolean; target?: string }) => Promise<void>;
  /** M1-15a：关闭当前项目（关闭其下缓冲；脏文件取消则中止），回到欢迎页 */
  closeProject: () => Promise<void>;
  /** silent=true 时失败不弹 toast（M0-9a 监听触发的刷新用） */
  refresh: (silent?: boolean) => Promise<void>;
  /** M1-38：切换「显示隐藏文件」，落盘设置并按新口径重扫树 */
  setShowHiddenFiles: (show: boolean) => Promise<void>;
  toggleDir: (path: string) => void;
  /** 全部折叠（资源管理器头部「全部折叠」按钮） */
  collapseAll: () => void;
  select: (path: string) => void;
  /** M1-40：写入多选集合（anchor 缺省取集合最后一项） */
  setSelection: (paths: string[], anchor?: string | null) => void;
  /** M1-40：Ctrl+点击切换某项选中态（不动 anchor） */
  toggleSelect: (path: string) => void;

  openCtx: (ctx: CtxState) => void;
  closeCtx: () => void;
  openEntryDialog: (d: EntryDialog) => void;
  closeEntryDialog: () => void;
  /** M1-43：创建文件确认（应用内 modal） */
  openCreateFileAsk: (a: CreateFileAsk) => void;
  closeCreateFileAsk: () => void;
  /** M1-46：打开/关闭删除确认弹窗 */
  openDeleteAsk: (paths: string[]) => void;
  closeDeleteAsk: () => void;

  /** 树/右键点击文件：tex 系打开到标签，PDF/图片给出查看器提示 */
  openFromTree: (path: string) => void;
  /** M0-6b：新建条目（kind=file 时按 ext 合并后缀；文本类建完自动开标签，图片/PDF 只建不打开） */
  createEntry: (dir: string, kind: EntryKind, name: string, ext?: string) => Promise<void>;
  renameEntry: (from: string, name: string) => Promise<void>;
  /** M1-40：批量删除（改为打开应用内删除确认弹窗，不再用系统原生 confirm） */
  removeEntries: (paths: string[]) => Promise<void>;
  /** M1-46：删除确认弹窗点「删除」后执行实际删除（关闭受影响缓冲） */
  confirmRemoveEntries: (paths: string[]) => Promise<void>;
  revealInExplorer: (path: string) => Promise<void>;
  /** M1-45：在侧栏资源管理器树中定位（展开祖先目录 + 单选 + 滚动到可见）；标签页右键菜单用 */
  revealInTree: (path: string) => void;

  /** 复制到剪贴板（粘贴时用 copy_entry 实际复制） */
  copyPaths: (paths: string[]) => void;
  /** 剪切到剪贴板（粘贴时用 rename_entry 移动） */
  cutPaths: (paths: string[]) => void;
  /** 粘贴到目标目录（冲突报错中止；剪切成功后清空剪贴板） */
  pasteInto: (targetDir: string) => Promise<void>;
  /** M1-26/M1-40：树内多选拖拽落点。move=移动，copy=复制（同名自动加「 - 副本」后缀）；
   *  移动后同步已打开缓冲/展开目录/剪贴板里的旧路径，再重扫树。 */
  dropEntries: (srcs: string[], targetDir: string, mode: TreeDropMode) => Promise<void>;

  /** 探测系统剪贴板文件列表（右键菜单打开/窗口获得焦点时刷新，供「粘贴」可用态与提示） */
  probeOsClipboard: () => Promise<void>;
  /** 把项目外的路径导入目标目录（系统拖入 / 系统剪贴板粘贴）。
   *  copy=复制（同名自动加「 - 副本」），move=剪切移动（跨盘回退复制+删源）。 */
  importPaths: (paths: string[], targetDir: string, mode: TreeDropMode) => Promise<void>;
  /** 系统拖出（拖到资源管理器/桌面）落地后的收尾：move 表示源已离开项目 →
   *  重扫树并把已消失的选中项摘掉；copy 只提示、不动树。 */
  afterDragOut: (effect: "copy" | "move" | "none", paths: string[]) => Promise<void>;

  /** 打开/关闭「从模板新建」向导（dir 缺省用项目根；templateId 预选模板） */
  openWizard: (dir?: string, templateId?: string) => void;
  closeWizard: () => void;
  /** R5：打开/关闭项目设置对话框 */
  openProjectSettings: () => void;
  closeProjectSettings: () => void;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  root: null,
  tree: null,
  selected: [],
  anchor: null,
  openDirs: new Set<string>(),
  ctx: null,
  entryDialog: null,
  createFileAsk: null,
  deleteAsk: null,
  clip: null,
  osClip: null,
  wizardOpen: false,
  wizardDir: null,
  wizardTemplateId: null,
  libraryOpen: false,
  libraryInitialId: null,
  craftOpen: false,
  projectSettingsOpen: false,
  restoring: false,
  switcherOpen: false,
  projectAction: null,

  openProjectDialog: async () => {
    try {
      const picked = await openFileDialog({
        directory: true,
        multiple: false,
        title: "打开项目文件夹",
      });
      if (typeof picked !== "string") return; // 取消
      const { workspaceAction } = await import("./workspace");
      await workspaceAction("openFolder", picked);
    } catch (e) {
      notify(String(e), "err");
    }
  },

  openProject: async (root, options) => {
    // M0-10b 补强：产物发现是异步的，连续切项目时旧项目的迟到结果不得覆盖新项目
    const pdfSeq = ++pdfPreloadSeq;
    try {
      const tree = await projectApi.scanProject(root, treeShowHidden());
      if (pdfSeq !== pdfPreloadSeq) return;
      ++scanSeq;
      // M0-12：切换项目时关掉上一个项目打开的文件（非强制：脏文件弹关闭确认，取消则该文件保留）
      const oldRoot = get().root;
      if (oldRoot && oldRoot !== root) {
        // M1-15i：切走前把旧项目的标签页写入持久化会话（跨重启可恢复）
        captureProjectSession(oldRoot);
        const toClose = useBuffersStore
          .getState()
          .buffers.filter(
            (b) =>
              b.path.startsWith(`${oldRoot}\\`) || b.path.startsWith(`${oldRoot}/`),
          )
          .map((b) => b.path);
        for (const p of options?.keepTabs ? [] : toClose) {
          await useBuffersStore.getState().closeBuffer(p);
        }
      }
      set({
        root,
        tree,
        selected: tree.mainFile ? [tree.mainFile] : [],
        anchor: tree.mainFile ?? null,
        // 根行作为树的第一层节点，默认展开
        openDirs: new Set<string>([root]),
        ctx: null,
      });
      notify(
        `已打开项目 · ${tree.nodes.length} 个条目${
          tree.mainFile ? ` · 主文件 ${base(tree.mainFile)}` : " · 未识别主文件"
        }`,
        "ok",
      );
      // M0-10/M0-12：换项目后旧 PDF 与上次编译结果/状态都不再有效，一并清空
      useAppStore.setState({
        previewPdf: null,
        previewRev: 0,
        lastResult: null,
        compileStatus: "idle",
        compilePct: 0,
        compileCurrent: "",
        compileStep: null,
      });
      useAppStore.getState().clearLog();
      // 打开项目后默认打开根目录 main.tex；不存在时保持当前空编辑区行为。
      // 使用扫描结果确认文件确实存在，避免额外文件系统调用和路径大小写差异。
      const defaultMain = findFileByPath(tree.nodes, joinPath(root, "main.tex"));
      if (options?.target) {
        useBuffersStore.getState().setActive(options.target);
      } else if (options?.keepTabs && tree.mainFile) {
        await useBuffersStore.getState().openFiles([tree.mainFile]);
      } else if (defaultMain) {
        await useBuffersStore.getState().openFiles([defaultMain.path]);
      } else if (options?.keepTabs) {
        useBuffersStore.setState({ activePath: null });
      }
      // M0-10b 补强（2026-12-05 用户指令）：打开项目即检查已有编译 PDF 并直接展开预览。
      // 查找顺序：配置输出目录同名 → 主文件同目录同名 → 输出目录任一 PDF（最新优先）
      // → 主文件同目录任一 PDF → 项目树内任意深度的同名 PDF（历史产物/树过滤兜底）。
      // 产物目录可能是被树过滤的 build/out（M1-38），故不能只靠 findFileByPath。
      if (tree.mainFile) {
        const pdfName = compiledPdfName(tree.mainFile);
        let pdfPath: string | null =
          findFileByPath(
            tree.nodes,
            expectedPdfPath(tree.mainFile, tree.outputDir, root),
          )?.path ?? null;
        if (!pdfPath) {
          // 空 extensions = 只列 PDF（Rust 侧强制补 .pdf）
          let outArtifacts: Awaited<ReturnType<typeof projectApi.listBuildArtifacts>> = [];
          try {
            outArtifacts = await projectApi.listBuildArtifacts(
              root,
              tree.mainFile,
              tree.outputDir ?? null,
              [],
            );
          } catch (e) {
            // 非法 outputDir / 权限问题不阻断主文件目录兜底
            console.warn("[open_pdf_preload:output]", e);
          }
          if (pdfSeq !== pdfPreloadSeq || get().root !== root) return;
          pdfPath = pickArtifactPdf(outArtifacts, pdfName, true);
          let mainArtifacts: Awaited<ReturnType<typeof projectApi.listBuildArtifacts>> | null =
            null;
          if (!pdfPath && tree.outputDir) {
            // outputDir 是相对新配置；旧版 PDF 仍可能在主文件同目录
            try {
              mainArtifacts = await projectApi.listBuildArtifacts(
                root,
                tree.mainFile,
                null,
                [],
              );
            } catch (e) {
              console.warn("[open_pdf_preload:main]", e);
            }
            if (pdfSeq !== pdfPreloadSeq || get().root !== root) return;
            pdfPath = pickArtifactPdf(mainArtifacts ?? [], pdfName, true);
          }
          if (!pdfPath) {
            pdfPath = pickArtifactPdf(outArtifacts, pdfName);
            if (!pdfPath && mainArtifacts) {
              pdfPath = pickArtifactPdf(mainArtifacts, pdfName);
            }
          }
        }
        if (!pdfPath) pdfPath = findNamedPdf(tree.nodes, pdfName);
        if (pdfPath && pdfSeq === pdfPreloadSeq && get().root === root) {
          useAppStore.getState().showPdf(pdfPath);
        }
      }
      // M0-9a：监听项目目录（失败不阻断打开项目，手动「刷新」仍可用）
      if (pdfSeq !== pdfPreloadSeq || get().root !== root) return;
      void projectApi.watchProject(root).catch((e) => {
        console.warn("[watch_project]", e);
      });
      // M1-15a：写回最近项目注册表（upsert；失败不阻断打开，仅记录）
      void configApi
        .registerRecentProject(root)
        .then((list) => useSettingsStore.getState().setRecentProjects(list))
        .catch((e) => console.warn("[register_recent_project]", e));
    } catch (e) {
      notify(String(e), "err");
    }
  },

  closeProject: async () => {
    const root = get().root;
    if (!root) return;
    const isUnder = (p: string) =>
      p.startsWith(`${root}\\`) || p.startsWith(`${root}/`);
    // 关闭属于当前项目的缓冲（脏文件弹关闭确认；取消则该文件保留）
    const toClose = useBuffersStore
      .getState()
      .buffers.filter((b) => isUnder(b.path))
      .map((b) => b.path);
    for (const p of toClose) {
      await useBuffersStore.getState().closeBuffer(p);
    }
    // 仍有属于该项目的缓冲（用户取消了关闭确认）→ 中止关闭项目
    if (useBuffersStore.getState().buffers.some((b) => isUnder(b.path))) return;
    void projectApi.unwatchProject().catch((e) => {
      console.warn("[unwatch_project]", e);
    });
    set({
      root: null,
      tree: null,
      selected: [],
      anchor: null,
      openDirs: new Set<string>(),
      ctx: null,
      entryDialog: null,
      createFileAsk: null,
      deleteAsk: null,
      clip: null,
      osClip: null,
    });
    // 项目关闭后旧的 PDF / 编译结果 / 日志都不再有效
    useAppStore.setState({
      previewPdf: null,
      previewRev: 0,
      lastResult: null,
      compileStatus: "idle",
      compilePct: 0,
      compileCurrent: "",
    });
    useAppStore.getState().clearLog();
  },

  refresh: async (silent = false) => {
    const root = get().root;
    if (!root) return;
    // 同一时刻可能有多份扫描在飞（导入后主动刷新 + 目录监听 500ms 防抖刷新）：
    // 旧结果后到会把刚导入的行「刷掉」，表现得像「资源管理器没自动刷新」→ 只认最后一次
    const seq = ++scanSeq;
    try {
      const tree = await projectApi.scanProject(root, treeShowHidden());
      if (seq !== scanSeq) return; // 已有更新的扫描（成功/在飞）→ 丢弃这次结果
      set({ tree }); // 保留 selected / openDirs
    } catch (e) {
      if (silent) console.warn("[refresh]", e);
      else notify(String(e), "err");
    }
  },
  setShowHiddenFiles: async (show) => {
    const st = useSettingsStore.getState();
    st.setSettings({
      ...st.settings,
      layout: { ...st.settings.layout, showHiddenFiles: show },
    });
    await st.persist({
      layout: { ...st.persisted.layout, showHiddenFiles: show },
    });
    await get().refresh();
  },

  toggleDir: (path) =>
    set((s) => {
      const next = new Set(s.openDirs);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { openDirs: next };
    }),

  // 全部折叠：只折叠根以下目录，根行保持展开；根行被收起时点它会先展开根行
  collapseAll: () => set((s) => ({ openDirs: s.root ? new Set<string>([s.root]) : new Set<string>() })),

  select: (path) => set({ selected: [path], anchor: path }),

  // M1-40：多选集合写入；anchor 缺省取集合最后一项（Shift 后续范围以此为起点）
  setSelection: (paths, anchor) =>
    set({
      selected: paths,
      anchor: anchor === undefined ? (paths[paths.length - 1] ?? null) : anchor,
    }),

  // M1-40：Ctrl+点击切换选中态；anchor 不动（Windows 原生语义，Shift 范围仍从原锚点展开）
  toggleSelect: (path) =>
    set((s) => {
      const has = s.selected.includes(path);
      const selected = has
        ? s.selected.filter((p) => p !== path)
        : [...s.selected, path];
      return { selected, anchor: s.anchor };
    }),

  // 打开右键菜单时顺带探测系统剪贴板：菜单里的「粘贴」要能反映「刚在资源管理器复制过」
  openCtx: (ctx) => {
    set({ ctx });
    if (ctx.kind !== "workspace" && ctx.kind !== "member") void get().probeOsClipboard();
  },
  closeCtx: () => set({ ctx: null }),
  openEntryDialog: (d) => set({ entryDialog: d, ctx: null }),
  closeEntryDialog: () => set({ entryDialog: null }),
  openCreateFileAsk: (a) => set({ createFileAsk: a, ctx: null }),
  closeCreateFileAsk: () => set({ createFileAsk: null }),
  openDeleteAsk: (paths) => set({ deleteAsk: { paths }, ctx: null }),
  closeDeleteAsk: () => set({ deleteAsk: null }),

  openFromTree: (path) => {
    set({ selected: [path], anchor: path, ctx: null });
    // 一律进代码标签页：openFiles 内部按扩展名分流为文本 / 图片查看器 / PDF 查看器。
    // 右侧 PDF 预览仅由编译完成（compile_finished → showPdf）自动弹出，
    // 用户手动打开的文件（含 LaTeX 编译产物）不抢占右侧预览。
    void useBuffersStore.getState().openFiles([path]);
  },

  createEntry: async (dir, kind, name, ext) => {
    const clean = name.trim();
    const bad = validateName(clean);
    if (bad) {
      notify(bad, "err");
      return;
    }
    // M0-6b：文件后缀在前端合并（Rust 侧统一用 kind=file，不再依赖其 .tex 补全逻辑）
    const effExt = ext ?? (kind === "tex" ? ".tex" : undefined);
    const finalName = kind === "dir" ? clean : withExt(clean, effExt);
    try {
      const created = await projectApi.createEntry(
        joinPath(dir, finalName),
        kind === "dir" ? "dir" : "file",
      );
      set({ entryDialog: null });
      await get().refresh();
      // 文本类（含无后缀）建完直接开标签；图片/PDF 只建不打开
      const ext2 = extOf(created);
      if (kind !== "dir" && ext2 !== "pdf" && !EXT_IMG.has(ext2)) {
        await useBuffersStore.getState().openFiles([created]);
      }
      set({ selected: [created], anchor: created });
      notify(`已新建 ${base(created)}`, "ok");
    } catch (e) {
      notify(String(e), "err");
    }
  },

  renameEntry: async (from, name) => {
    const clean = name.trim();
    const bad = validateName(clean);
    if (bad) {
      notify(bad, "err");
      return;
    }
    try {
      const to = joinPath(parentOf(from), clean);
      const newPath = await projectApi.renameEntry(from, to);
      set({ entryDialog: null, selected: [newPath], anchor: newPath });
      // 同步已打开缓冲的 path/name（撤销栈与内容保持不变）
      const buf = useBuffersStore.getState().buffers.find((b) => b.path === from);
      if (buf) {
        useBuffersStore.setState((s) => ({
          buffers: s.buffers.map((b) =>
            b.path === from ? { ...b, path: newPath, name: base(newPath) } : b,
          ),
          activePath: s.activePath === from ? newPath : s.activePath,
        }));
      }
      await get().refresh();
      notify(`已重命名为 ${base(newPath)}`, "ok");
    } catch (e) {
      notify(String(e), "err");
    }
  },

  // M1-46：批量删除改为应用内「删除确认」modal（DeleteAskDialog），不再用系统原生 confirm；
  // 一次确认列出全部名称，确认后逐项删除并关闭受影响缓冲（confirmRemoveEntries）
  removeEntries: async (paths) => {
    if (paths.length === 0) return;
    get().openDeleteAsk(paths);
  },

  // M1-46：删除确认弹窗点「删除」后执行实际删除（M1-40 逻辑原样迁移）
  confirmRemoveEntries: async (paths) => {
    if (paths.length === 0) return;
    set({ deleteAsk: null });
    try {
      for (const path of paths) {
        await projectApi.removeEntry(path);
      }
      const dropped = new Set(paths);
      set((s) => {
        const selected = s.selected.filter((p) => !dropped.has(p));
        return { ctx: null, selected, anchor: selected[selected.length - 1] ?? null };
      });
      // 关闭受影响缓冲（被删文件本身及其子路径）
      const bs = useBuffersStore.getState();
      const affected = bs.buffers
        .filter((b) =>
          paths.some(
            (p) =>
              b.path === p || b.path.startsWith(p + "/") || b.path.startsWith(p + "\\"),
          ),
        )
        .map((b) => b.path);
      for (const p of affected) {
        await useBuffersStore.getState().closeBuffer(p, true);
      }
      await get().refresh();
      notify(`已删除 ${paths.length} 项`, "ok");
    } catch (e) {
      notify(String(e), "err");
    }
  },

  revealInExplorer: async (path) => {
    try {
      await revealItemInDir(path);
      set({ ctx: null });
    } catch (e) {
      notify(String(e), "err");
    }
  },

  // M1-45：在侧栏资源管理器树中定位（标签页右键菜单「在资源管理器视图中显示」）：
  // 展开路径上全部祖先目录 → 单选置中，等 React 渲染展开后再 scrollIntoView。
  revealInTree: (path) => {
    const root = get().root;
    if (!root || !path) return;
    // M1-45 追改（用户指令 2026-11-22）：侧栏没开/不在资源管理器视图时，先开侧栏并
    // 切到资源管理器视图，再展开定位
    const app = useAppStore.getState();
    if (!app.sidebarVisible || app.sidebarView !== "explorer") app.setSidebarView("explorer");
    const ancestors: string[] = [];
    let dir = parentOf(path);
    const rootLower = root.toLowerCase();
    while (dir) {
      ancestors.push(dir);
      if (dir.toLowerCase() === rootLower) break;
      const up = parentOf(dir);
      if (!up || up === dir) break;
      dir = up;
    }
    set((s) => ({
      openDirs: new Set([...s.openDirs, ...ancestors]),
      selected: [path],
      anchor: path,
      ctx: null,
    }));
    // 两段重试：侧栏刚从关闭态挂载时，树行可能要等一帧才在 DOM 里
    const scrollToTreePath = () => {
      document
        .querySelector(`[data-tree-path="${CSS.escape(path)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    };
    window.setTimeout(scrollToTreePath, 80);
    window.setTimeout(scrollToTreePath, 200);
  },
  copyPaths: (paths) => {
    if (paths.length === 0) return;
    set({ clip: { mode: "copy", paths }, ctx: null });
    syncClipboardToSystem(paths, false);
    notify(`已复制 ${paths.length} 项 · 右键目标处粘贴`, "ok");
  },

  cutPaths: (paths) => {
    if (paths.length === 0) return;
    set({ clip: { mode: "cut", paths }, ctx: null });
    syncClipboardToSystem(paths, true);
    notify(`已剪切 ${paths.length} 项 · 右键目标处粘贴`, "ok");
  },

  probeOsClipboard: async () => {
    set({ osClip: await readOsClip() });
  },

  importPaths: async (paths, targetDir, mode) => {
    const st = get();
    const root = st.root;
    if (!root || paths.length === 0) return;
    const tops = filterTopLevel(paths);
    // 目标目录现有条目名（同名复制要避让；移动时同名直接报错，不偷偷改名）
    const inTarget =
      pathKey(targetDir) === pathKey(root)
        ? (st.tree?.nodes ?? [])
        : (findNode(st.tree?.nodes, targetDir)?.children ?? []);
    const taken = new Set(inTarget.map((n) => n.name));
    const plan = planExternalImport(tops, targetDir, mode, taken);
    const results: { src: string; to: string }[] = [];
    const selfSkip = plan.skipped.find((s) => s.why === "self");
    let failed: string | null = selfSkip
      ? `不能把「${base(selfSkip.src)}」放进它自己或它的子目录`
      : null;
    const skipped = plan.skipped.filter((s) => s.why === "inPlace").length;
    for (const step of plan.steps) {
      const to = joinPath(targetDir, step.name);
      try {
        if (mode === "copy") {
          await projectApi.copyEntry(step.src, to);
        } else {
          await moveExternal(step.src, to);
        }
        results.push({ src: step.src, to });
      } catch (e) {
        // 冲突/失败：中止后续（已完成的保留）
        failed = String(e);
        break;
      }
    }

    // 移动会改前缀：展开目录、剪贴板、已打开缓冲一起迁（与 dropEntries 同口径）
    const remap = (p: string): string => {
      if (mode !== "move") return p;
      for (const { src, to } of results) {
        if (pathKey(p) === pathKey(src)) return to;
        if (p.startsWith(`${src}/`) || p.startsWith(`${src}\\`)) {
          return to + p.slice(src.length);
        }
      }
      return p;
    };
    set((s) => {
      const openDirs = new Set([...s.openDirs].map(remap));
      openDirs.add(targetDir); // 落到折叠目录时直接展开，立刻看到结果
      const clip =
        mode === "move" && s.clip?.mode === "cut"
          ? null // 剪切已落地，置灰态随之消失
          : s.clip
            ? { ...s.clip, paths: s.clip.paths.map(remap) }
            : null;
      return {
        selected: results.map((r) => r.to),
        anchor: results.length > 0 ? results[results.length - 1].to : s.anchor,
        openDirs,
        clip,
      };
    });
    if (mode === "move" && results.length > 0) {
      useBuffersStore.setState((s) => ({
        buffers: s.buffers.map((b) => {
          const np = remap(b.path);
          return np === b.path ? b : { ...b, path: np, name: base(np) };
        }),
        activePath: s.activePath ? remap(s.activePath) : s.activePath,
      }));
      // 剪切粘贴已落地：清掉系统剪贴板，免得资源管理器再粘一次已移动的源
      clearOsClipboard();
    }

    await get().refresh();
    // 补扫 + 把新行滚进视野并闪一下：外部拖入/粘贴最容易「看不见结果」
    if (results.length > 0) refreshAfterChange(results.map((r) => r.to));
    if (results.length === 0) {
      if (failed) notify(failed, "err");
      else if (skipped > 0) notify("已在目标目录中，无需粘贴", "ok");
      return;
    }
    const verb = mode === "copy" ? "已复制" : "已移动";
    if (failed) {
      notify(`${verb} ${results.length} 项到 ${base(targetDir)}，其余失败：${failed}`, "err");
    } else {
      notify(
        results.length === 1
          ? `${verb} ${base(results[0].to)} → ${base(targetDir)}`
          : `${verb} ${results.length} 项 → ${base(targetDir)}`,
        "ok",
      );
    }
  },

  // M1-49：从项目树拖到资源管理器/桌面后的收尾。
  // move = 目标把文件搬走了：重扫树 + 摘掉已不存在的选中项（否则选中/右键会指向幽灵路径）；
  // copy = 项目内没有任何变化，只给一条轻提示（用户常需要确认「真的复制出去了」）。
  afterDragOut: async (effect, paths) => {
    if (effect === "none" || paths.length === 0) return;
    if (effect === "copy") {
      // 项目内没有任何变化，只确认一句「确实复制出去了」
      notify(
        paths.length === 1
          ? `已复制 ${base(paths[0])} 到系统`
          : `已复制 ${paths.length} 项到系统`,
        "ok",
      );
      return;
    }
    await get().refresh();
    refreshAfterChange();
    const gone = (p: string): boolean =>
      paths.some((src) => {
        const a = pathKey(p);
        const b = pathKey(src);
        return a === b || a.startsWith(`${b}/`) || a.startsWith(`${b}\\`);
      });
    set((s) => {
      const selected = s.selected.filter((p) => !gone(p));
      return {
        selected,
        anchor: selected[selected.length - 1] ?? null,
        // 展开目录也剔掉已搬走的条目，避免折叠到不存在的路径
        openDirs: new Set([...s.openDirs].filter((p) => !gone(p))),
      };
    });
    notify(
      paths.length === 1
        ? `已移出 ${base(paths[0])} 到系统`
        : `已移出 ${paths.length} 项到系统`,
      "ok",
    );
  },

  pasteInto: async (targetDir) => {
    const clip = get().clip;
    // 先问系统剪贴板：有文件、且与「应用内剪贴板」不是同一批 → 视为外部复制/剪切
    const os = await readOsClip();
    const osPaths = os?.paths ?? [];
    const sameAsClip =
      !!clip &&
      osPaths.length === clip.paths.length &&
      osPaths.every((p) => clip.paths.some((q) => pathKey(q) === pathKey(p)));
    set({ osClip: os });
    if (os && osPaths.length > 0 && !sameAsClip) {
      // 系统剪贴板是唯一的「当前剪贴板」事实：外部复制已取代应用内剪贴板，清掉置灰态
      set({ ctx: null, clip: null });
      await get().importPaths(osPaths, targetDir, os.cut ? "move" : "copy");
      return;
    }
    if (!clip || clip.paths.length === 0) {
      notify("剪贴板为空", "err");
      return;
    }
    // 防呆：目录不能粘贴到自身或其子目录
    for (const src of clip.paths) {
      if (
        targetDir === src ||
        targetDir.startsWith(src + "/") ||
        targetDir.startsWith(src + "\\")
      ) {
        notify(`不能粘贴到「${base(src)}」自身或其子目录`, "err");
        return;
      }
    }
    const created: string[] = [];
    for (const src of clip.paths) {
      const dst = joinPath(targetDir, base(src));
      try {
        if (clip.mode === "copy") await projectApi.copyEntry(src, dst);
        else await projectApi.renameEntry(src, dst);
        created.push(dst);
      } catch (e) {
        // 冲突/失败：中止后续（已完成的保留）
        notify(`粘贴失败 ${base(src)}：${String(e)}`, "err");
        break;
      }
    }
    set((s) => ({
      ctx: null,
      clip: clip.mode === "cut" ? null : s.clip,
      selected: created,
      anchor: created[created.length - 1] ?? s.anchor,
    }));
    if (clip.mode === "cut" && created.length > 0) clearOsClipboard();
    await get().refresh();
    refreshAfterChange(created);
    if (created.length > 0) {
      notify(
        clip.mode === "copy"
          ? `已复制 ${created.length} 项到 ${base(targetDir)}`
          : `已移动 ${created.length} 项到 ${base(targetDir)}`,
        "ok",
      );
    }
  },

  // M1-40：多选拖拽落点。顶层去重后逐项移动/复制；
  // 「目录拖进自身/子目录」整组拒绝，「移动回原目录」的项跳过；
  // 移动会改前缀：已打开缓冲、展开目录、剪贴板一起迁（与原单条 dropEntry 同口径）。
  dropEntries: async (srcs, targetDir, mode) => {
    const st = get();
    const root = st.root;
    if (!root || srcs.length === 0) return;
    const tops = filterTopLevel(srcs);
    const movable: string[] = [];
    let selfProblem: string | null = null;
    for (const src of tops) {
      const isDir = findNode(st.tree?.nodes, src)?.type === "dir";
      if (isDir && isSameOrInside(targetDir, src)) {
        selfProblem ??= "不能把文件夹放进它自己或它的子目录";
        continue;
      }
      // 原地移动（已在目标目录下）的项跳过
      if (mode === "move" && pathKey(targetDir) === pathKey(parentDir(src))) continue;
      movable.push(src);
    }
    if (movable.length === 0) {
      if (selfProblem) notify(selfProblem, "err");
      return;
    }

    // 复制避让基名：目标目录现有条目 + 本批已生成的副本名（逐项累积防重名）
    const inTarget =
      pathKey(targetDir) === pathKey(root)
        ? (st.tree?.nodes ?? [])
        : (findNode(st.tree?.nodes, targetDir)?.children ?? []);
    const taken = new Set(inTarget.map((n) => n.name));
    const results: { src: string; to: string }[] = [];
    let failed: string | null = null;
    for (const src of movable) {
      const name = mode === "copy" ? uniqueCopyName(base(src), taken) : base(src);
      const to = joinPath(targetDir, name);
      try {
        if (mode === "copy") {
          await projectApi.copyEntry(src, to);
          taken.add(base(to));
        } else {
          await projectApi.renameEntry(src, to);
        }
        results.push({ src, to });
      } catch (e) {
        // 冲突/失败：中止后续（已完成的保留）
        failed = String(e);
        break;
      }
    }
    if (results.length === 0) {
      notify(
        `${mode === "copy" ? "复制" : "移动"}失败 ${base(movable[0])}：${failed ?? ""}`,
        "err",
      );
      return;
    }

    const remap = (p: string): string => {
      if (mode !== "move") return p;
      for (const { src, to } of results) {
        if (pathKey(p) === pathKey(src)) return to;
        if (p.startsWith(`${src}/`) || p.startsWith(`${src}\\`)) {
          return to + p.slice(src.length);
        }
      }
      return p;
    };
    set((s) => {
      const openDirs = new Set([...s.openDirs].map(remap));
      openDirs.add(targetDir); // 拖进折叠目录后直接展开，立刻看到落点
      return {
        selected: results.map((r) => r.to),
        anchor: results[results.length - 1].to,
        openDirs,
        clip: s.clip ? { ...s.clip, paths: s.clip.paths.map(remap) } : s.clip,
      };
    });
    if (mode === "move") {
      useBuffersStore.setState((s) => ({
        buffers: s.buffers.map((b) => {
          const np = remap(b.path);
          return np === b.path ? b : { ...b, path: np, name: base(np) };
        }),
        activePath: s.activePath ? remap(s.activePath) : s.activePath,
      }));
    }
    await get().refresh();
    if (results.length > 0) refreshAfterChange(results.map((r) => r.to));
    const verb = mode === "copy" ? "已复制" : "已移动";
    if (failed) {
      notify(
        `${verb} ${results.length} 项到 ${base(targetDir)}，其余失败：${failed}`,
        "err",
      );
    } else {
      notify(
        results.length === 1
          ? `${verb} ${base(results[0].to)} → ${base(targetDir)}`
          : `${verb} ${results.length} 项 → ${base(targetDir)}`,
        "ok",
      );
    }
  },

  openWizard: (dir, templateId) =>
    set({
      wizardOpen: true,
      wizardDir: dir ?? get().root ?? null,
      wizardTemplateId: templateId ?? null,
    }),
  closeWizard: () =>
    set({ wizardOpen: false, wizardDir: null, wizardTemplateId: null }),

  // M1-15e：模板库（入口见 菜单栏「模板」/ 欢迎页）
  openLibrary: (templateId) =>
    set({
      libraryOpen: true,
      libraryInitialId: templateId ?? null,
      ctx: null,
      switcherOpen: false,
    }),
  closeLibrary: () => set({ libraryOpen: false, libraryInitialId: null }),

  // M1-16：根据本项目制作模板向导
  openCraft: () => set({ craftOpen: true, ctx: null, switcherOpen: false }),
  closeCraft: () => set({ craftOpen: false }),

  openProjectSettings: () => set({ projectSettingsOpen: true }),
  closeProjectSettings: () => set({ projectSettingsOpen: false }),

  // M1-15b：项目切换器（命令面板式浮层；Ctrl+R / 文件→切换项目）
  openSwitcher: () => set({ switcherOpen: true, ctx: null }),
  closeSwitcher: () => set({ switcherOpen: false }),

  // ── M1-15d：项目生命周期（重命名 / 删除 / 导出） ──
  openProjectAction: (a) => set({ projectAction: a, ctx: null, switcherOpen: false }),
  closeProjectAction: () => set({ projectAction: null }),

  renameProject: async (path, newName) => {
    try {
      const list = await projectApi.renameProject(path, newName, get().root);
      useSettingsStore.getState().setRecentProjects(list);
      set({ projectAction: null });
      notify(`已重命名为 ${newName.trim()}`, "ok");
    } catch (e) {
      notify(String(e), "err");
    }
  },

  deleteProject: async (path) => {
    try {
      const list = await projectApi.deleteProject(path, get().root);
      useSettingsStore.getState().setRecentProjects(list);
      set({ projectAction: null });
      notify("已删除项目", "ok");
    } catch (e) {
      notify(String(e), "err");
    }
  },

  exportProject: async (path) => {
    try {
      // 默认导出到项目同级目录：<项目>.zip
      const basePath = path.replace(/[\\/]+$/, "");
      const dest = await saveDialog({
        defaultPath: `${basePath}.zip`,
        filters: [{ name: "Zip 压缩包", extensions: ["zip"] }],
      });
      if (typeof dest !== "string" || !dest) return; // 用户取消
      const n = await projectApi.exportProject(path, dest);
      notify(`已导出 ${n} 个文件到 ${dest}`, "ok");
    } catch (e) {
      notify(String(e), "err");
    }
  },
}));
