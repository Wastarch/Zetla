// M0-5 · 缓冲区管理（多文件标签页）—— 见 docs/开发计划.md M0-5
// 职责：打开/关闭/切换缓冲、脏状态、保存（写盘+回读校验）
// 说明：编辑器实例状态（撤销栈/光标/滚动）由 EditorWorkspace 的多实例方案（A）持有，
//       本 store 只存「文档数据」；M0-12 错误定位通过 openFiles + setActive 复用。
import { create } from "zustand";
import { confirm } from "@tauri-apps/plugin-dialog";
import { projectApi } from "@/ipc/invoke";
import { useSettingsStore } from "@/core/settings";
import { startCompile } from "@/compile/useCompile";
import { sameTextIgnoringEol } from "./externalReload";
import { reorderByDrop } from "./bufferOrder";
import type { SettingsPane } from "@/core/store";
import type { FileDoc } from "@/types";
import type { DiffPayload } from "@/types/diff";
import type { GitPage } from "@/types/git";
import { gitPageLabel } from "@/modules/git/workbench/pageModel";

/** 正在写盘的缓冲路径（防止手动保存与自动保存并发互踩） */
const savingPaths = new Set<string>();

/** git-page 上次停留的页面（模块级；关闭标签后重开沿用） */
let lastGitPage: GitPage = "changes";

/**
 * 保存时自动编译：手动保存（Ctrl+S / 保存菜单 / 保存按钮，silent=false）成功后，
 * 若设置开启且保存的是 .tex 文件，防抖触发一次编译。连续保存（如「全部保存」）
 * 会合并为一次编译；自动保存（silent=true）不触发，避免频繁编译。
 */
let compileOnSaveTimer: number | undefined;
function scheduleCompileOnSave(): void {
  const build = useSettingsStore.getState().settings.build;
  if (!build.compileOnSave) return;
  // M1-18c：实时预览开启时，「保存即编译」已被编辑触发的 live 编译完全覆盖；
  // 两者叠加会让每次保存多排一次编译（再被 latest-wins 顶掉），纯属浪费 CPU
  if (build.livePreview) return;
  if (compileOnSaveTimer !== undefined) window.clearTimeout(compileOnSaveTimer);
  compileOnSaveTimer = window.setTimeout(() => {
    compileOnSaveTimer = undefined;
    void startCompile();
  }, 400);
}

/**
 * M1-18a · 实时预览（Live Preview）：编辑内容变更后，若设置开启且编辑的是 .tex，
 * 停止输入 livePreviewDelayMs 后静默触发一次编译。与「保存时自动编译」解耦
 * （后者由 saveBuffer 触发）。M1-18b 起后端 latest-wins，重叠触发会顶掉旧任务；
 * M1-18c 起以 `{ live: true }` 触发——不抢日志面板、失败静默、成功后按光标行锚定 PDF。
 */
let livePreviewTimer: number | undefined;
function scheduleLivePreview(path: string): void {
  const build = useSettingsStore.getState().settings.build;
  if (!build.livePreview) return;
  if (!path.toLowerCase().endsWith(".tex")) return;
  const delay = Math.min(2000, Math.max(200, build.livePreviewDelayMs || 600));
  if (livePreviewTimer !== undefined) window.clearTimeout(livePreviewTimer);
  livePreviewTimer = window.setTimeout(() => {
    livePreviewTimer = undefined;
    void startCompile({ live: true });
  }, delay);
}

/** 偏好设置伪 buffer 路径（单例；设置页可「作为标签页显示」常驻编辑区） */
export const SETTINGS_BUFFER_PATH = "settings://preferences";
/** Diff 审阅伪 buffer 路径（单例；点击别的变更文件复用同一标签并替换载荷） */
export const DIFF_BUFFER_PATH = "diff://view";
/** Git Graph 伪 buffer 路径（单例提交历史视图；永不脏、不落盘） */
export const GIT_GRAPH_BUFFER_PATH = "git-graph://view";
/**
 * Git 工作台页面伪 buffer 路径（单例；页面记在 buffer.page 上，换页只改字段不新建标签）。
 * 固定路径而不是 `git-page://<page>`：换页若改 path 会连带影响 activePath / 拖拽排序 / 会话记忆。
 */
export const GIT_PAGE_BUFFER_PATH = "git-page://view";

/** 缓冲类型：`text`=普通文本文档（LaTeX 等，可编辑/可保存）；`image`/`pdf`=只读查看器，不持有文本；
 *  `figure`/`diagram`/`settings`/`diff`/`git-graph`/`git-page`=单例伪 buffer（content/savedContent 恒为 ""，不脏、不落盘） */
export type BufferKind =
  | "text"
  | "image"
  | "pdf"
  | "figure"
  | "diagram"
  | "settings"
  | "diff"
  | "git-graph"
  | "git-page";

/** 一个打开的文档（标签页） */
export interface EditorBuffer {
  /** 绝对路径（唯一键） */
  path: string;
  /** 标签显示名（文件名） */
  name: string;
  /** 当前编辑内容（查看器缓冲恒为 ""） */
  content: string;
  /** 上次保存的内容（脏 = content !== savedContent；查看器缓冲恒为 ""） */
  savedContent: string;
  /** 打开/保存后回读的编码，"utf-8" | "gbk" | ...（查看器缓冲无意义，恒 "utf-8"） */
  encoding: string;
  /** 换行符（查看器缓冲恒 "lf"） */
  eol: "lf" | "crlf";
  /** 是否已挂载 CM 实例（首次激活后为 true，切走只隐藏不卸载） */
  mounted: boolean;
  /** 缓冲类型（决定渲染方式与是否可保存） */
  kind: BufferKind;
  /** 仅 settings 伪 buffer 使用：该 Tab 停留的设置页签（与弹窗位置互不干扰） */
  pane?: SettingsPane;
  /** 仅 diff 伪 buffer 使用：当前展示的文件差异载荷 */
  diff?: DiffPayload;
  /** 仅 git-page 伪 buffer 使用：当前停留的页面（changes / branches / remotes / stashes / history） */
  page?: GitPage;
}

/** 轻量反馈（toast） */
export interface BuffersNotice {
  text: string;
  kind: "ok" | "err";
}

/** 光标位置（全局状态栏展示；由活动编辑器 onCursorChange 写入） */
export interface CursorPos {
  line: number;
  col: number;
}

function basename(p: string): string {
  const segs = p.split(/[\\/]/);
  return segs[segs.length - 1] || p;
}

/** 图片扩展名（与 useProject.EXT_IMG 保持一致；本地副本避免循环依赖） */
const IMG_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "eps", "tif", "tiff", "avif",
]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** 按扩展名判定缓冲类型：图片/PDF → 查看器；其余 → 文本 */
function bufferKind(p: string): BufferKind {
  const ext = extOf(p);
  if (ext === "pdf") return "pdf";
  if (IMG_EXT.has(ext)) return "image";
  return "text";
}

/** 缓冲区 store 状态（外部订阅/键计算用，如 useWindowMemory 的会话记忆） */
export interface BuffersState {
  buffers: EditorBuffer[];
  activePath: string | null;
  notice: BuffersNotice | null;
  /** 光标位置（活动编辑器；状态栏展示） */
  cursor: CursorPos;

  /** 打开文件（去重；已存在则激活）；返回是否成功打开新文件 */
  openFiles: (paths: string[]) => Promise<void>;
  /** 激活指定缓冲 */
  setActive: (path: string) => void;
  /** 标签拖拽排序：把 path 移到「原数组插入位置」dropIndex（0..buffers.length）；
   *  位置未变时不改动 state，避免无谓的会话写盘。活动标签、内容、脏状态均不受影响。 */
  reorderBuffer: (path: string, dropIndex: number) => void;
  /** 打开拼图预览 Tab（单例伪 buffer；永不脏、不落盘）；P1 */
  openFigure: () => void;
  /** 打开绘图工作台 Tab（单例伪 buffer `diagram://editor`；永不脏、不落盘）；M2·F1-1 */
  openDiagram: () => void;
  /** 打开/刷新差异 Tab（单例伪 buffer `diff://view`；永不脏、不落盘） */
  openDiff: (payload: DiffPayload) => void;
  /** 打开提交历史 Tab（单例伪 buffer `git-graph://view`；永不脏、不落盘） */
  openGitGraph: () => void;
  /** 打开 Git 工作台页面 Tab（单例伪 buffer `git-page://view`；永不脏、不落盘）。
   *  已存在则激活并换页（Tab 标题随之变），不新建标签；省略 page 时沿用上次页面。 */
  openGitPage: (page?: GitPage) => void;
  /** 打开偏好设置 Tab（单例伪 buffer `settings://preferences`；永不脏、不落盘）。
   *  可指定进入的页签；已存在则仅激活（并更新停留页签）。 */
  openSettingsTab: (pane?: SettingsPane) => void;
  /** 关闭缓冲；脏文件先经原生确认，取消返回 false */
  closeBuffer: (path: string, force?: boolean) => Promise<boolean>;
  /** 编辑器内容变更 */
  updateContent: (path: string, content: string) => void;
  /** 保存指定缓冲：write_file → 回读校验 → markSaved；silent 不弹「已保存」toast（自动保存用），失败仍弹 */
  saveBuffer: (path: string, options?: { silent?: boolean }) => Promise<boolean>;
  /** 保存全部脏缓冲（侧栏/菜单栏共用）；返回保存个数 */
  saveAllBuffers: (opts?: { silent?: boolean }) => Promise<number>;
  /** M0-14a · 自动保存全部脏缓冲（静默成功；失败汇总一条 toast），返回是否全部成功 */
  autosaveDirty: () => Promise<boolean>;
  /** 脏缓冲数量（退出确认等用） */
  dirtyCount: () => number;
  /** 首次激活后标记已挂载 */
  markMounted: (path: string) => void;
  clearNotice: () => void;
  /** 更新光标位置（状态栏行/列展示） */
  setCursor: (pos: CursorPos) => void;
  /** 放弃缓冲、重新从盘读回（revert_file 回填并清脏）；返回是否成功。
   *  2026-11-14 起外部改动不再自动提示，需要手工重读时调用本方法。 */
  revertBuffer: (path: string) => Promise<boolean>;
  /** 外部文件被改动后自动重载已打开的文本缓冲（不提示、不覆盖未保存改动）。
   *  三重守卫：仅文本 + 当前干净 + 读盘期间内容未变；内容与磁盘相同（多为自身保存回显）直接跳过。
   *  返回是否真的重载了内容。 */
  reloadExternalFile: (path: string) => Promise<boolean>;
  /** 诊断用：缓冲是否脏 */
  isDirty: (path: string) => boolean;
}

export const useBuffersStore = create<BuffersState>((set, get) => ({
  buffers: [],
  activePath: null,
  notice: null,
  cursor: { line: 1, col: 1 },

  openFiles: async (paths) => {
    const unique = [...new Set(paths.filter((p) => p && p.trim() !== ""))];
    if (unique.length === 0) return;

    const fresh: EditorBuffer[] = [];
    for (const p of unique) {
      if (get().buffers.some((b) => b.path === p)) continue;
      if (fresh.some((b) => b.path === p)) continue;
      try {
        const kind = bufferKind(p);
        if (kind === "text") {
          const d: FileDoc = await projectApi.readFile(p);
          fresh.push({
            path: p,
            name: basename(p),
            content: d.content,
            savedContent: d.content,
            encoding: d.encoding,
            eol: d.eol,
            mounted: false,
            kind,
          });
        } else {
          // 图片 / PDF：仅建查看器缓冲，不读取二进制文本（避免误当文本回读/污染脏状态）
          fresh.push({
            path: p,
            name: basename(p),
            content: "",
            savedContent: "",
            encoding: "utf-8",
            eol: "lf",
            mounted: false,
            kind,
          });
        }
      } catch (e) {
        set({ notice: { text: `打开失败 ${basename(p)}：${String(e)}`, kind: "err" } });
      }
    }

    // 激活目标：优先用户点选的第一个（新打开或已打开），否则第一个新文件
    const opened = new Set([...get().buffers.map((b) => b.path), ...fresh.map((b) => b.path)]);
    const active =
      (unique[0] && opened.has(unique[0]) ? unique[0] : undefined) ??
      fresh[0]?.path ??
      get().activePath;

    set((s) => ({
      buffers: [...s.buffers, ...fresh],
      activePath: active,
      notice: fresh[0]
        ? {
            text:
              fresh[0].kind === "text"
                ? `已打开 ${fresh[0].name} · encoding=${fresh[0].encoding} · eol=${fresh[0].eol}`
                : `已打开 ${fresh[0].name}（预览）`,
            kind: "ok",
          }
        : s.notice,
    }));
  },

  setActive: (path) => {
    if (get().buffers.some((b) => b.path === path)) set({ activePath: path });
  },

  reorderBuffer: (path, dropIndex) => {
    const reordered = reorderByDrop(get().buffers, path, dropIndex);
    if (reordered) set({ buffers: reordered });
  },

  openFigure: () => {
    const existing = get().buffers.find((b) => b.kind === "figure");
    if (existing) {
      set({ activePath: existing.path });
      return;
    }
    const path = "figure://preview";
    const buf: EditorBuffer = {
      path,
      name: "拼图预览",
      content: "",
      savedContent: "",
      encoding: "utf-8",
      eol: "lf",
      mounted: false,
      kind: "figure",
    };
    set((s) => ({ buffers: [...s.buffers, buf], activePath: path }));
  },

  // M2·F1-1：绘图工作台伪 buffer，与 openFigure 同构。
  // 单例：已存在则仅激活（不重复开 Tab）；content/savedContent 恒为 ""，
  // 因此 closeBuffer 不弹未保存确认、saveBuffer/saveAllBuffers 直接跳过（只处理 kind==="text"）。
  openDiagram: () => {
    const existing = get().buffers.find((b) => b.kind === "diagram");
    if (existing) {
      set({ activePath: existing.path });
      return;
    }
    const path = "diagram://editor";
    const buf: EditorBuffer = {
      path,
      name: "绘图",
      content: "",
      savedContent: "",
      encoding: "utf-8",
      eol: "lf",
      mounted: false,
      kind: "diagram",
    };
    set((s) => ({ buffers: [...s.buffers, buf], activePath: path }));
  },

  // 差异 Tab：单例；再次打开别的文件只替换载荷并激活（不新建标签）。
  openDiff: (payload) => {
    const existing = get().buffers.find((b) => b.kind === "diff");
    if (existing) {
      set((s) => ({
        activePath: existing.path,
        buffers: s.buffers.map((b) =>
          b.kind === "diff" ? { ...b, diff: payload } : b,
        ),
      }));
      return;
    }
    const buf: EditorBuffer = {
      path: DIFF_BUFFER_PATH,
      name: "差异审阅",
      content: "",
      savedContent: "",
      encoding: "utf-8",
      eol: "lf",
      mounted: false,
      kind: "diff",
      diff: payload,
    };
    set((s) => ({ buffers: [...s.buffers, buf], activePath: buf.path }));
  },

  // Git Graph Tab：与 openDiagram 同构的单例伪 buffer（内部自己管分页与过滤状态）。
  openGitGraph: () => {
    const existing = get().buffers.find((b) => b.kind === "git-graph");
    if (existing) {
      set({ activePath: existing.path });
      return;
    }
    const buf: EditorBuffer = {
      path: GIT_GRAPH_BUFFER_PATH,
      name: "Git Graph",
      content: "",
      savedContent: "",
      encoding: "utf-8",
      eol: "lf",
      mounted: false,
      kind: "git-graph",
    };
    set((s) => ({ buffers: [...s.buffers, buf], activePath: buf.path }));
  },

  // Git 工作台页面 Tab：单例；换页只改 page/name 并激活，绝不新建第二个标签。
  // 关闭后重开沿用上次页面（模块级变量，不进 AppSettings —— 属会话内瞬时状态）。
  openGitPage: (page) => {
    const target = page ?? lastGitPage;
    lastGitPage = target;
    const name = gitPageLabel(target);
    const existing = get().buffers.find((b) => b.kind === "git-page");
    if (existing) {
      set((s) => ({
        activePath: existing.path,
        buffers: s.buffers.map((b) =>
          b.kind === "git-page" ? { ...b, page: target, name } : b,
        ),
      }));
      return;
    }
    const buf: EditorBuffer = {
      path: GIT_PAGE_BUFFER_PATH,
      name,
      content: "",
      savedContent: "",
      encoding: "utf-8",
      eol: "lf",
      mounted: false,
      kind: "git-page",
      page: target,
    };
    set((s) => ({ buffers: [...s.buffers, buf], activePath: buf.path }));
  },

  // 偏好设置 Tab：与 openDiagram 同构的单例伪 buffer。
  // 已存在则激活并同步停留页签；content/savedContent 恒为 ""，不脏、不落盘。
  openSettingsTab: (pane) => {
    const existing = get().buffers.find((b) => b.kind === "settings");
    if (existing) {
      set((s) => ({
        activePath: existing.path,
        buffers: pane
          ? s.buffers.map((b) => (b.kind === "settings" ? { ...b, pane } : b))
          : s.buffers,
      }));
      return;
    }
    const buf: EditorBuffer = {
      path: SETTINGS_BUFFER_PATH,
      name: "偏好设置",
      content: "",
      savedContent: "",
      encoding: "utf-8",
      eol: "lf",
      mounted: false,
      kind: "settings",
      pane: pane ?? "build",
    };
    set((s) => ({ buffers: [...s.buffers, buf], activePath: buf.path }));
  },

  closeBuffer: async (path, force) => {
    const buf = get().buffers.find((b) => b.path === path);
    if (!buf) return false;
    if (!force && buf.content !== buf.savedContent) {
      const ok = await confirm(
        `「${buf.name}」有未保存的修改，确定关闭？\n关闭后这些修改将丢失。`,
        { title: "关闭未保存文件", kind: "warning", okLabel: "关闭", cancelLabel: "取消" },
      );
      if (!ok) return false;
    }
    set((s) => {
      const idx = s.buffers.findIndex((b) => b.path === path);
      const buffers = s.buffers.filter((b) => b.path !== path);
      let activePath = s.activePath;
      if (s.activePath === path) {
        activePath = buffers.length
          ? buffers[Math.min(idx, buffers.length - 1)]!.path
          : null;
      }
      return { buffers, activePath };
    });
    return true;
  },

  updateContent: (path, content) => {
    set((s) => ({
      buffers: s.buffers.map((b) => (b.path === path ? { ...b, content } : b)),
    }));
    // M1-18a：编辑 .tex 后按设置防抖触发实时预览编译（未开启时该函数立即返回）
    scheduleLivePreview(path);
  },

  saveBuffer: async (path, options) => {
    const silent = !!options?.silent;
    const buf = get().buffers.find((b) => b.path === path);
    if (!buf) return false;
    // 查看器缓冲（图片/PDF）不可保存：避免把二进制当文本写盘、避免 Ctrl+S 副作用
    if (buf.kind !== "text") return false;
    // 自动保存与手动保存并发时直接跳过（写的是同一快照，残余脏状态由两者之一收尾）
    if (savingPaths.has(path)) return false;
    savingPaths.add(path);
    const written = buf.content;
    try {
      await projectApi.writeFile(path, written);
      const d = await projectApi.readFile(path); // 回读校验往返
      const intact = d.content === written || d.content === written.replace(/\n/g, "\r\n");
      set((s) => ({
        buffers: s.buffers.map((b) =>
          b.path === path
            ? {
                ...b,
                savedContent: written,
                encoding: d.encoding,
                eol: d.eol,
              }
            : b,
        ),
        // 静默模式（自动保存）成功不弹 toast；往返有差异仅在手动保存时提示
        notice: silent
          ? s.notice
          : {
              text: `已保存 ${buf.name} · encoding=${d.encoding} · eol=${d.eol} · 往返${
                intact ? "无损" : "内容有差异"
              }`,
              kind: intact ? "ok" : "err",
            },
      }));
      // 手动保存 .tex 成功后，按设置触发自动编译（自动保存 silent=true 不触发）
      if (!silent && path.toLowerCase().endsWith(".tex")) {
        scheduleCompileOnSave();
      }
      return true;
    } catch (e) {
      set({ notice: { text: `保存失败 ${buf.name}：${String(e)}`, kind: "err" } });
      return false;
    } finally {
      savingPaths.delete(path);
    }
  },

  saveAllBuffers: async (opts?: { silent?: boolean }) => {
    const silent = !!opts?.silent;
    const dirty = get().buffers.filter((b) => b.kind === "text" && b.content !== b.savedContent);
    for (const b of dirty) {
      await get().saveBuffer(b.path, silent ? { silent: true } : undefined);
    }
    if (dirty.length > 0 && !silent) {
      set({ notice: { text: `已保存全部 ${dirty.length} 个文件`, kind: "ok" } });
    }
    return dirty.length;
  },

  // M0-14a · 自动保存：静默写全部脏缓冲；「保存未成功且仍脏且无其他保存接手」才算失败，汇总一条 toast
  autosaveDirty: async () => {
    const dirty = get().buffers.filter((b) => b.kind === "text" && b.content !== b.savedContent);
    const failed: string[] = [];
    for (const b of dirty) {
      const ok = await get().saveBuffer(b.path, { silent: true });
      const buf = get().buffers.find((x) => x.path === b.path);
      if (!ok && buf && buf.content !== buf.savedContent && !savingPaths.has(b.path)) {
        failed.push(buf.name);
      }
    }
    if (dirty.length > 0 && failed.length > 0) {
      set({ notice: { text: `自动保存失败：${failed.join("、")}`, kind: "err" } });
    }
    return failed.length === 0;
  },

  markMounted: (path) => {
    set((s) => ({
      buffers: s.buffers.map((b) => (b.path === path ? { ...b, mounted: true } : b)),
    }));
  },

  clearNotice: () => set({ notice: null }),

  setCursor: (pos) => set({ cursor: pos }),

  revertBuffer: async (path) => {
    const buf = get().buffers.find((b) => b.path === path);
    if (!buf || buf.kind !== "text") return false;
    try {
      const d = await projectApi.revertFile(path);
      set((s) => ({
        buffers: s.buffers.map((b) =>
          b.path === path
            ? {
                ...b,
                content: d.content,
                savedContent: d.content,
                encoding: d.encoding,
                eol: d.eol,
              }
            : b,
        ),
      }));
      return true;
    } catch (e) {
      set({ notice: { text: `重新加载失败 ${buf.name}：${String(e)}`, kind: "err" } });
      return false;
    }
  },

  reloadExternalFile: async (path) => {
    const buf = get().buffers.find((b) => b.path === path);
    if (!buf || buf.kind !== "text") return false;
    // 守卫一：有未保存改动绝不覆盖（用户工作优先）
    if (buf.content !== buf.savedContent) return false;
    const snapshot = buf.content;
    try {
      const d = await projectApi.revertFile(path);
      // 守卫二：内容没变（自身保存回显 / 重复事件 / 仅 EOL 差异）→ 不做无谓重载，避免重置 CM 撤销栈
      if (sameTextIgnoringEol(d.content, snapshot)) return false;
      // 守卫三：读盘这段时间里用户又开始编辑 → 放弃覆盖，保留用户内容
      const cur = get().buffers.find((b) => b.path === path);
      if (!cur || cur.content !== snapshot || cur.content !== cur.savedContent) return false;
      set((s) => ({
        buffers: s.buffers.map((b) =>
          b.path === path
            ? { ...b, content: d.content, savedContent: d.content, encoding: d.encoding, eol: d.eol }
            : b,
        ),
      }));
      return true;
    } catch (e) {
      set({ notice: { text: `外部更新重读失败 ${buf.name}：${String(e)}`, kind: "err" } });
      return false;
    }
  },

  isDirty: (path) => {
    const b = get().buffers.find((x) => x.path === path);
    return !!b && b.content !== b.savedContent;
  },

  dirtyCount: () => get().buffers.filter((b) => b.content !== b.savedContent).length,
}));

/** 便捷选择器（组件内用） */
export const selectActive = (s: BuffersState): EditorBuffer | null =>
  s.buffers.find((b) => b.path === s.activePath) ?? null;
