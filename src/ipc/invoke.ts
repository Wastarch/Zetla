// 类型安全 invoke 封装 —— 按域分组，签名与 Rust 命令一一对应
// 每新增一个 Tauri command，先在此补签名，再实现 Rust 端（类型即协议）
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type {
  AppSettings,
  ClipboardFiles,
  EntryKind,
  BuildArtifact,
  FileDoc,
  GitBranchesRaw,
  GitBranchListRaw,
  GitBlameRaw,
  GitDetect,
  GitFileAtRaw,
  GitIdentity,
  GitInstallResult,
  GitLogRaw,
  GitMutation,
  GitNumstatRaw,
  GitRefsRaw,
  GitRemotesRaw,
  GitShowRaw,
  GitStashFilesRaw,
  GitStashListRaw,
  GitStatusRaw,
  GitSyncPreview,
  HostingAccount,
  HostingCreateResult,
  HostingCredentialsView,
  HostingLoginPoll,
  HostingLoginStart,
  HostingOwners,
  HostingProviderId,
  HostingProviderInfo,
  CreateRepoInput,
  ImportImageResult,
  ProjectConfig,
  ProjectEntry,
  ProjectInfo,
  ProjectTree,
  RecipeInfo,
  SnippetDef,
  SyncTexHit,
  TemplateAnalysis,
  TemplateManifest,
  TemplateMeta,
  TemplateVar,
  TexDistInfo,
  TexError,
  TexInstallResult,
  TerminalCreated,
  WriteOptions,
} from "@/types";
import type {
  TikzPreviewResult,
  TikzExportPayload,
  TikzExportResult,
  TikzImageAsset,
  TikzSourceCandidate,
} from "@/types/diagram";
import type { ThemeDescriptor } from "@/types/theme";
import type {
  DiffCompileAck,
  DiffEndpoint,
  DiffHunksRaw,
  DiffMaterialize,
  DiffSide,
} from "@/types/diff";
import type {
  ZoteroBinding,
  ZoteroHealth,
  ZoteroSearchResult,
  ZoteroWriteResult,
} from "@/types/zotero";

/** 底层透传（未封装的命令临时入口） */
export function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return tauriInvoke<T>(cmd, args);
}

// ── 环境/编译 ──────────────────────────────────────────────
export const compileApi = {
  detectTexDistribution: () => call<TexDistInfo>("detect_tex_distribution"),
  /** 开始编译（立即返回；进度/结果走 compile_progress / compile_finished 事件）
   *  steps 仅作旧配置兼容透传（设置页已无编辑入口；老 config.json 残留时由后端合成兼容 Recipe）；
   *  M2：流程由可选 recipe 决定 —— null/缺省时由后端按 defaultRecipe → 内置 latexmk 解析；
   *  显式传 null 保证 IPC 参数键存在，避免 Tauri 对 Option 缺键的实现差异。 */
  compileProject: (
    root: string,
    mainFile: string,
    engine: string,
    steps: string[],
    recipe?: string | null,
    /** M1-15f：输出目录（相对项目根；null = 主文件同目录） */
    outputDir?: string | null,
  ) =>
    call<void>("compile_project", {
      root,
      mainFile,
      engine,
      steps,
      recipe: recipe ?? null,
      outputDir: outputDir ?? null,
    }),
  /** 取消当前编译（杀掉子进程） */
  cancelCompile: () => call<void>("cancel_compile"),
  /** M2：列出可用编译流程（内置 + 用户级；内置 builtin=true / deletable=false） */
  listRecipes: (engine: string) => call<RecipeInfo[]>("list_recipes", { engine }),
  /** M0-11：解析 .log → 结构化错误（编译结果已内联 errors，此入口供 M0-12 复用） */
  parseTexLog: (logPath: string) => call<TexError[]>("parse_tex_log", { logPath }),
  /** M0-15b/c：开始自动安装 TeX Live（立即返回；进度/结果走 tex_install_* 事件） */
  installTex: (distro: string, installDir: string | null, scheme: string | null) =>
    call<void>("install_tex", { distro, installDir, scheme }),
  /** 当前平台「安装目录留空」时实际使用的默认 TeX Live 目录（供向导显示） */
  getDefaultTexInstallDir: () => call<string>("get_default_tex_install_dir"),
  /** M0-15b/c：取消自动安装（杀安装器进程树 / 中断下载） */
  cancelTexInstall: () => call<void>("cancel_tex_install"),
  /** 下载阶段手动切换镜像（stall / 低速会自动换源，此入口供用户主动干预） */
  switchTexMirror: () => call<void>("switch_tex_mirror"),
  /** M0-15b/c：接管已有 TeX Live（校验引擎并写 config/台账/标记） */
  adoptTexInstall: (root: string) => call<TexInstallResult>("adopt_tex_install", { root }),
};

// ── SyncTeX 双向跳转（M1-4）───────────────────────────────
export const synctexApi = {
  /** 正向：源码位置 → PDF 位置（编辑器 Ctrl+点击 / 视图菜单）。
   *  pdf 仅用于定位同目录同主名的 .synctex(.gz)；未编译时返回错误 */
  view: (inputFile: string, line: number, column: number, pdf: string) =>
    call<SyncTexHit | null>("synctex_view", { inputFile, line, column, pdf }),
  /** 反向：PDF 点击点（pt，距页顶向下）→ 源码位置。
   *  root 为项目根：命中路径在磁盘上不存在时（项目搬迁）由后端重锚 */
  edit: (pdf: string, page: number, x: number, y: number, root: string | null) =>
    call<SyncTexHit | null>("synctex_edit", { pdf, page, x, y, root }),
  /** D4：批量正查。一次审阅的几十个 hunk 只发一次 IPC（索引只载入一次），
   *  回执与请求一一对应，未命中为 null（原顺序不变） */
  batchView: (pdf: string, requests: { file: string; line: number; column?: number }[]) =>
    call<(SyncTexHit | null)[]>("synctex_batch_view", { pdf, requests }),
};

// ── 模板 ──────────────────────────────────────────────────
export const templateApi = {
  listTemplates: () => call<TemplateMeta[]>("list_templates"),
  getTemplate: (id: string) => call<TemplateManifest>("get_template", { id }),
  createProject: (templateId: string, vars: Record<string, unknown>, targetPath: string) =>
    call<ProjectInfo>("create_project", { templateId, variables: vars, targetPath }),
  // M1-16：根据本项目制作模板（分析 + 制作）；导入统一只收 .zip
  analyzeProject: (root: string) =>
    call<TemplateAnalysis>("analyze_project", { root }),
  makeTemplate: (opts: {
    root: string;
    name: string;
    description?: string;
    category?: string;
    variables: TemplateVar[];
    files: string[];
    exportPath?: string;
    install: boolean;
  }) =>
    call<TemplateMeta>("make_template", {
      root: opts.root,
      name: opts.name,
      description: opts.description ?? null,
      category: opts.category ?? null,
      variables: opts.variables,
      files: opts.files,
      exportPath: opts.exportPath ?? null,
      install: opts.install,
    }),
  importTemplate: (src: string) => call<TemplateMeta>("import_template", { src }),
  /** M1-15e：删除用户模板（内置模板会拒绝） */
  deleteTemplate: (id: string) => call<void>("delete_template", { id }),
};

// ── 项目/文档 ─────────────────────────────────────────────
export const projectApi = {
  initializeWorkspace: (parent: string, name: string | null, article: string | null) =>
    call<string | null>("initialize_workspace", { parent, name, article }),
  workspaceFolders: (root: string) => call<{ manifest: string; exists: boolean; articles: string[]; materials: string[] }>("workspace_folders", { root }),
  /** M1-38：showHidden=true 时项目树纳入点号文件/目录（.git 与重型目录仍跳过） */
  scanProject: (path: string, showHidden = false) =>
    call<ProjectTree>("scan_project", { path, showHidden }),
  /** M1-39：构建产物（输出目录浅扫；后缀由设置传入，PDF 恒列入） */
  listBuildArtifacts: (
    root: string,
    mainFile: string,
    outputDir: string | null,
    extensions: string[],
  ) =>
    call<BuildArtifact[]>("list_build_artifacts", {
      root,
      mainFile,
      outputDir,
      extensions,
    }),
  /** 新建条目（M0-6），返回最终绝对路径 */
  createEntry: (path: string, kind: EntryKind) =>
    call<string>("create_entry", { path, kind }),
  removeEntry: (path: string) => call<void>("remove_entry", { path }),
  /** 重命名/移动（M0-6），返回新绝对路径 */
  renameEntry: (from: string, to: string) => call<string>("rename_entry", { from, to }),
  /** 复制文件/目录（M0-6 补充），返回新绝对路径；目标已存在会报错 */
  copyEntry: (from: string, to: string) => call<string>("copy_entry", { from, to }),
  /** M1-49：从项目树拖出到系统。命令立即返回，拖放循环在 Rust 线程上跑到松手，
   *  落地效果由 drag_out_done 事件回执（copy/move/none），move 后源文件已不在项目里 */
  startDragOut: (paths: string[], copy: boolean) =>
    call<void>("start_drag_out", { paths, copy }),
  /** R5 拖拽图片：图片字节落盘到项目图片目录（imageDir），返回落盘信息 */
  importImage: (root: string, imageDir: string, fileName: string, bytes: Uint8Array) =>
    call<ImportImageResult>("import_image", { root, imageDir, fileName, bytes }),
  /** R5 插入菜单：从磁盘源路径复制图片到项目图片目录 */
  importImageFromPath: (root: string, imageDir: string, srcPath: string) =>
    call<ImportImageResult>("import_image_from_path", { root, imageDir, srcPath }),
  /** R5 生成前同名冲突检测：项目图片目录下是否已存在同名文件 */
  imageExists: (root: string, imageDir: string, fileName: string) =>
    call<boolean>("image_exists", { root, imageDir, fileName }),
  /** R5 项目设置：写回 .ltex/config.json 的 imageDir */
  saveProjectConfig: (root: string, imageDir: string) =>
    call<void>("save_project_config", { root, imageDir }),
  /** M1-15c：读取项目可视化配置（设置面板回填） */
  getProjectConfig: (root: string) => call<ProjectConfig>("get_project_config", { root }),
  /** M1-15c：写回项目可视化配置（保留 templateId/modules 等未管理键） */
  updateProjectConfig: (root: string, config: ProjectConfig) =>
    call<void>("update_project_config", { root, config }),
  /** M1-15d：重命名项目目录（拒绝活动 root）；返回更新后的注册表 */
  renameProject: (path: string, newName: string, activeRoot: string | null) =>
    call<ProjectEntry[]>("rename_project", { path, newName, activeRoot }),
  /** M1-15d：删除项目目录（拒绝活动 root）；返回更新后的注册表 */
  deleteProject: (path: string, activeRoot: string | null) =>
    call<ProjectEntry[]>("delete_project", { path, activeRoot }),
  /** M1-15d：导出项目为 zip（排除 aux 与重型目录）；返回文件数 */
  exportProject: (root: string, destZip: string) =>
    call<number>("export_project", { root, destZip }),
  readFile: (path: string) => call<FileDoc>("read_file", { path }),
  writeFile: (path: string, content: string, options?: WriteOptions) =>
    call<void>("write_file", { path, content, options }),
  revertFile: (path: string) => call<FileDoc>("revert_file", { path }),
  cleanAux: (path: string, extensions: string[]) =>
    call<{ removed: number; paths: string[] }>("clean_aux", { root: path, extensions }),
  /** M1-41：手动清理 —— 先预览快照（total=0 时前端不弹确认） */
  previewBuildOutputs: (path: string, mainFile: string, outputDir: string | null) =>
    call<{ token: number; files: string[]; total: number; dirLabel: string }>(
      "preview_build_outputs",
      { root: path, mainFile, outputDir },
    ),
  /** M1-41：按预览 token 执行清理，前端不能指定删除路径 */
  cleanBuildOutputs: (token: number) =>
    call<{ removed: number; dirsRemoved: number; paths: string[] }>(
      "clean_build_outputs",
      { token },
    ),
  /** M0-9a：监听项目根的文件增减（重复调用即换根） */
  watchProject: (root: string) => call<void>("watch_project", { root }),
  unwatchProject: () => call<void>("unwatch_project"),
};

// ── 资源管理器 · 系统剪贴板文件互操作 ───────────────────────
// 用于「资源管理器里复制/剪切 → 项目树粘贴」「项目树复制 → 资源管理器粘贴」。
// 仅 Windows 有原生 CF_HDROP 实现：读在其它平台返回空列表，写返回错误（前端忽略）。
export const clipboardApi = {
  /** 读取系统剪贴板中的文件列表（无文件时 paths 为空；cut=true 表示这次是剪切） */
  readFiles: () => call<ClipboardFiles>("read_clipboard_files"),
  /** 把路径列表写入系统剪贴板（cut=true 标记为移动，资源管理器粘贴后会删除源） */
  writeFiles: (paths: string[], cut: boolean) =>
    call<void>("write_clipboard_files", { paths, cut }),
};

// ── 应用配置 / 偏好设置（M0-14a）──────────────────────────
export const configApi = {
  loadAppConfig: () => call<AppSettings>("load_app_config"),
  saveAppConfig: (config: AppSettings) => call<void>("save_app_config", { config }),
  /** 当前平台实际使用的全局配置文件绝对路径（设置页展示用） */
  getAppConfigPath: () => call<string>("get_app_config_path"),
  // M1-15a：项目注册表（最近/置顶/归档）；均返回更新后的完整列表，供前端同步镜像
  recentWorkspaceManifests: () => call<[string, string | null][]>("recent_workspace_manifests"),
  listRecentProjects: () => call<ProjectEntry[]>("list_recent_projects"),
  registerRecentProject: (root: string) =>
    call<ProjectEntry[]>("register_recent_project", { root }),
  pinProject: (path: string, pinned: boolean) =>
    call<ProjectEntry[]>("pin_project", { path, pinned }),
  archiveProject: (path: string, archived: boolean) =>
    call<ProjectEntry[]>("archive_project", { path, archived }),
};

// ── 主题包导入通道（N4）───────────────────────────────────────
// 用户包在 config_dir/Zetla/themes/，与内置包返回同一 ThemeDescriptor 形状。
// builtinIds 由前端注册表传入，让 Rust 端也能复核内置 id 冲突（防绕过 UI）。
export const themeApi = {
  /** 扫描用户主题目录；损坏或缺文件的包自动跳过 */
  listUserThemes: () => call<ThemeDescriptor[]>("list_user_themes"),
  /** 导入 .zetla-theme / .zip；失败返回含具体校验原因的 Err */
  importTheme: (path: string, builtinIds: string[]) =>
    call<ThemeDescriptor>("import_theme", { path, builtinIds }),
  /** 移除用户主题；内置主题由 UI 与 Rust 双重拒绝 */
  removeTheme: (id: string, builtinIds: string[]) =>
    call<void>("remove_theme", { id, builtinIds }),
};

// ── Zotero 联动（P0：只读连接地基）────────────────────────────
// 所有 HTTP 都在 Rust 侧发出：Zotero 10 丢弃带 Origin / 浏览器 UA 的请求，
// BBT CAYW 也禁止浏览器访问；前端只拿结构化结果，绝不直接 fetch 23119。
export const zoteroApi = {
  /** 连接自检：GET /api/ 读响应头 + 探测 BBT；任何失败都以 state 返回（不抛断连异常） */
  health: (port: number) => call<ZoteroHealth>("zotero_health", { port }),
  /** 单独探测 Better BibTeX（probe=1 只返回 ready，不弹 Zotero 选择器） */
  probeBbt: (port: number) => call<boolean>("zotero_probe_bbt", { port }),

  // ── P1 · 自动化同步（只读 HTTP / 受管 .bib 写盘 / 绑定与映射缓存 / 多路径监听）──
  /** 分类列表原始 JSON（解析放 zoteroSync.ts 纯逻辑） */
  fetchCollections: (port: number) => call<string>("zotero_fetch_collections", { port }),
  /** 题录原始 JSON；collectionKey 为空 = 全库 top-level；start 供「加载更多」翻页；q 供分类内搜索 */
  fetchItems: (port: number, collectionKey: string | null, limit?: number, start?: number, q?: string) =>
    call<string>("zotero_fetch_items", {
      port,
      collectionKey,
      limit: limit ?? null,
      start: start ?? null,
      q: q ?? null,
    }),
  /** P5：Zotero 主窗口当前选中目标 + 分类树（connector 端点，原始 JSON） */
  selectedCollection: (port: number) =>
    call<string>("zotero_selected_collection", { port }),
  /** BBT pull export：直接拿 BibTeX 文本 */
  fetchBbtExport: (port: number, collectionKey: string, format: "bibtex" | "biblatex") =>
    call<string>("zotero_fetch_bbt_export", { port, collectionKey, format }),
  /** P6：读受管 .bib 原文（字段级合并前提；文件不存在返回空串） */
  readBib: (root: string, bibPath: string) =>
    call<string>("zotero_read_bib", { root, bibPath }),
  /** 原子写项目内 .bib（UTF-8 + LF，内容未变则不写盘；返回 hash） */
  writeBib: (root: string, bibPath: string, content: string) =>
    call<ZoteroWriteResult>("zotero_write_bib", { root, bibPath, content }),
  /** P4：按 itemKey 读单条题录（原始 JSON，单对象） */
  fetchItem: (port: number, itemKey: string) =>
    call<string>("zotero_fetch_item", { port, itemKey }),
  /** P4：on-demand 幂等追加条目块（Rust 侧按 key 去重，只追加缺失部分） */
  appendBib: (root: string, bibPath: string, content: string) =>
    call<ZoteroWriteResult>("zotero_append_entries", { root, bibPath, text: content }),
  /** 项目级绑定读写（.ltex/config.json 的 zoteroBindings） */
  getBindings: (root: string) => call<ZoteroBinding[]>("zotero_get_bindings", { root }),
  setBindings: (root: string, bindings: ZoteroBinding[]) =>
    call<void>("zotero_set_bindings", { root, bindings }),
  /** P9：项目级参考文献格式（.ltex/config.json 的 zoteroBibFormat） */
  getBibFormat: (root: string) => call<string>("zotero_get_bib_format", { root }),
  setBibFormat: (root: string, value: string) =>
    call<void>("zotero_set_bib_format", { root, value }),
  /** citekey ↔ itemKey 映射缓存（.ltex/zotero/map.json） */
  loadMap: (root: string) => call<string | null>("zotero_load_map", { root }),
  saveMap: (root: string, json: string) => call<void>("zotero_save_map", { root, json }),
  /** 多路径 watcher：替换整组监听；返回实际监听的目录数 */
  watchBibs: (paths: string[]) => call<number>("zotero_watch_bibs", { paths }),
  unwatchBibs: () => call<void>("zotero_unwatch_bibs"),

  // ── P2 · Citation Picker 全库搜索（只读；显式 limit/start，Total-Results 透传）──
  search: (port: number, q: string, limit = 30, start = 0) =>
    call<ZoteroSearchResult>("zotero_search", {
      port,
      q,
      qmode: "everything",
      limit,
      start,
    }),

  // ── P3-1b · 打开目标下拉：只读附件清单（open-pdf 需要附件 itemKey）──
  /** 父条目的子项原始 JSON；parentKey 必须是 8 位 itemKey */
  fetchChildren: (port: number, parentKey: string, limit = 50) =>
    call<string>("zotero_fetch_children", { port, parentKey, limit }),

  // ── P3-2 · 悬浮卡片：附件本地路径（只读 /file/view/url，供 asset 协议内嵌预览）──
  /** 附件 itemKey 必须是 8 位；返回本地绝对路径，不落盘、不缓存外泄 */
  fetchAttachmentPath: (port: number, attachmentKey: string) =>
    call<string>("zotero_attachment_path", { port, attachmentKey }),

  // ── P3-3 · 悬浮卡片：CSL 格式化引文（只读 include=bib,citation）──
  /** 返回单条题录 JSON（含 `bib` / `citation` 两段 XHTML）；样式 id 由 Rust 再校验一次 */
  citation: (port: number, itemKey: string, style: string) =>
    call<string>("zotero_citation", { port, itemKey, style }),

  // ── P3-6 · 完整性诊断：回收站清单（只读，仅用于判定映射是否失效）──
  /** 回收站题录原始 JSON；limit 缺省 100（Rust 侧封顶 500） */
  trashItems: (port: number, limit?: number) =>
    call<string>("zotero_trash_items", { port, limit: limit ?? null }),
};

// ── 绘图模块 · 图片插入 TikZ · P2 暂存图生命周期 ─────────────────────────
/** 与 Rust commands/image_staging.rs 的 StagedImageEntry 对齐 */
export interface StagedImageEntry {
  absPath: string;
  sha256: string;
  createdAt: string;
  owned: boolean;
}
export interface StagingReport {
  deleted: string[];
  kept: string[];
  promoted: string[];
}

export const stagingApi = {
  /** 登记一张已落盘的暂存图（重复登记同路径会刷新 sha256） */
  stageImage: (root: string, absPath: string) =>
    call<StagedImageEntry>("stage_image", { root, absPath }),
  listStagedImages: (root: string) =>
    call<StagedImageEntry[]>("list_staged_images", { root }),
  /** 按「主文档最终写入的 \includegraphics 路径命中者」移出 manifest（文件永久保留） */
  promoteStagedImages: (root: string, absPaths: string[]) =>
    call<StagingReport>("promote_staged_images", { root, absPaths }),
  /** 安静删除：所有权 + 项目根 + sha256 三重校验；absPaths=null 清理全部 */
  discardStagedImages: (root: string, absPaths: string[] | null) =>
    call<StagingReport>("discard_staged_images", { root, absPaths }),
  /** 启动扫描：清上次会话残留；已被 .tex 引用的保守保留 */
  sweepStagedImages: (root: string) =>
    call<StagingReport>("sweep_staged_images", { root }),
};

// ── 绘图模块（M2 · F1-6 XeLaTeX 精确预览 / F3-7 按画布尺寸导出）────────────────────
/** F3-7：固定画布尺寸（world pt），只在 Rust 的派生 standalone 片段里生效，绝不写 CM6 source */
export interface TikzCanvasSizeArg {
  widthPt: number;
  heightPt: number;
}

export const diagramApi = {
  /** 只编译 tikzpicture 片段 → standalone PDF → SVG 文本；失败以 status:"error" 返回。
   *  P1：source 为「图片路径已换 token」的派生副本，assets 给出 token → 真实路径，
   *  projectRoot 供 Rust 做越界校验；无图片时后两参为空，行为与 P1 之前一致。 */
  tikzPreview: (
    source: string,
    engine: string,
    canvas?: TikzCanvasSizeArg,
    assets?: TikzImageAsset[],
    projectRoot?: string | null,
  ) =>
    call<TikzPreviewResult>("tikz_preview", {
      source,
      engine,
      canvas: canvas ?? null,
      assets: assets ?? [],
      projectRoot: projectRoot ?? null,
    }),
  /** F5-1：编译片段 → 转 PNG/SVG/PDF → 落盘到 outPath；覆盖前先以 force:true 重试 */
  tikzExport: (payload: TikzExportPayload) =>
    call<TikzExportResult>("tikz_export", payload as unknown as Record<string, unknown>),
  /** v1：扫描项目内 .tikz 整文件与 .tex/.ltx 的 tikzpicture 环境 */
  scanTikzSources: (root: string) =>
    call<TikzSourceCandidate[]>("scan_tikz_sources", { root }),
  /** 解析用户从项目外手动导入的单个 TikZ 文件（.tikz/.tex/.ltx） */
  parseTikzFile: (path: string) =>
    call<TikzSourceCandidate[]>("parse_tikz_file", { path }),
};

// ── 用户自定义快捷输入片段（M2-5a，独立 snippets.json）──────
export const snippetsApi = {
  /** 读用户自定义片段（缺失/损坏回空列表；内置包在前端 DEFAULT_SNIPPETS） */
  loadUserSnippets: () => call<SnippetDef[]>("load_user_snippets"),
  /** 保存用户自定义片段（整对象写入，Rust 归一化）；返回归一化后的列表供前端镜像 */
  saveUserSnippets: (snippets: SnippetDef[]) =>
    call<SnippetDef[]>("save_user_snippets", { snippets }),
};

// ── 日志面板内置终端（feat/terminal）──────────────────────
export const terminalApi = {
  /** 创建 PTY 会话（cwd 传当前项目根；null 回退主目录；立即返回，输出走 terminal_output 事件） */
  createTerminal: (cwd: string | null, rows: number, cols: number) =>
    call<TerminalCreated>("terminal_create", { cwd: cwd ?? null, rows, cols }),
  /** 写入键盘输入（data = base64 字节） */
  writeTerminal: (id: number, data: string) => call<void>("terminal_write", { id, data }),
  /** 前端尺寸变化后同步 pty 行列 */
  resizeTerminal: (id: number, rows: number, cols: number) =>
    call<void>("terminal_resize", { id, rows, cols }),
  /** 显式关闭会话（杀子进程） */
  killTerminal: (id: number) => call<void>("terminal_kill", { id }),
};

// ── Git 客户端集成（G0：命令签名与 Rust 一一对应）─────────────
export const gitApi = {
  /** 能力探测；未安装 git 返回 available=false（不抛异常） */
  detect: () => call<GitDetect>("git_detect"),
  /** porcelain v2 -z 原文（解析交给 statusModel.ts 纯函数） */
  repositoryRoot: (root: string) => call<string>("git_repository_root", { root }),
  status: (root: string) => call<GitStatusRaw>("git_status", { root }),
  /** E1：在项目根初始化仓库（仅创建 .git，不改工作区、不建提交） */
  init: (root: string) => call<GitMutation>("git_init", { root }),
  /** E2：按平台拉起安装器；opId 来自 netStore.begin()，用于过滤 git:install-log */
  install: (platform: string, opId: string) =>
    call<GitInstallResult>("git_install", { platform, opId }),
  stage: (root: string, paths: string[]) =>
    call<GitMutation>("git_stage", { root, paths }),
  unstage: (root: string, paths: string[]) =>
    call<GitMutation>("git_unstage", { root, paths }),
  /** untracked=true 走 git clean -f -d；其余走 git restore --worktree */
  discard: (root: string, paths: string[], untracked: boolean) =>
    call<GitMutation>("git_discard", { root, paths, untracked }),
  commit: (root: string, message: string, amend: boolean) =>
    call<GitMutation>("git_commit", { root, message, amend }),
  /** 单文件统一 diff；staged=true 看暂存区 */
  diffFile: (root: string, path: string, staged: boolean) =>
    call<string>("git_diff_file", { root, path, staged }),
  /** user.name / user.email 探测（未配置返回 null，不抛错） */
  identity: (root: string) => call<GitIdentity>("git_identity", { root }),
  /** 中止合并（冲突横幅） */
  abortMerge: (root: string) => call<GitMutation>("git_abort_merge", { root }),
  /** G2/G4：分页提交历史；scope="head" 仅当前 HEAD ancestry，"all" 全部分支/标签；
   *  refr 非空时按该引用（完整 ref）过滤，后端先解析成 oid 再作为范围 */
  logPage: (
    root: string,
    skip: number,
    limit: number,
    scope: "head" | "all",
    includeRemote: boolean,
    refr?: string,
  ) =>
    call<GitLogRaw>("git_log_page", {
      root,
      skip,
      limit,
      scope,
      includeRemote,
      refr: refr ?? null,
    }),
  /** G2：commit 详情原文（多行消息 + numstat，解析在 logModel.ts） */
  showCommit: (root: string, oid: string) =>
    call<GitShowRaw>("git_show_commit", { root, oid }),
  /** G2：单文件提交视角 diff（第一父 → 该提交），正文已按文件编码解码 */
  diffCommit: (root: string, oid: string, path: string) =>
    call<string>("git_diff_commit", { root, oid, path }),
  /** G3：本地分支列表原文（解析在 branchModel.ts） */
  branches: (root: string) => call<GitBranchesRaw>("git_branches", { root }),
  /** G4：本地/远程分支与标签的完整 ref 原文（解析在 refModel.ts） */
  refs: (root: string) => call<GitRefsRaw>("git_refs", { root }),
  /** G3：切换分支或 detached 到提交哈希（ref 经后端白名单校验） */
  checkoutRef: (root: string, refr: string) =>
    call<GitMutation>("git_checkout_ref", { root, refr }),
  /** G3：新建分支并切换（名称经 git check-ref-format 校验） */
  branchCreate: (root: string, name: string) =>
    call<GitMutation>("git_branch_create", { root, name }),
  /** U2：从指定提交新建分支，不切换（分支名与 oid 后端双重校验） */
  branchCreateAt: (root: string, name: string, oid: string) =>
    call<GitMutation>("git_branch_create_at", { root, name, oid }),
  /** U2：撤销指定提交；冲突时回执 conflicts[]，工作区不干净时直接拒绝 */
  revert: (root: string, oid: string) =>
    call<GitMutation>("git_revert", { root, oid }),
  /** U1：增删统计原文；staged=true 读暂存区，false 读工作区（二进制为 -/-） */
  numstat: (root: string, staged: boolean) =>
    call<GitNumstatRaw>("git_numstat", { root, staged }),
  /** U1：把构建产物建议行追加到项目根 .gitignore；后端白名单校验 + 去重，绝不自动调用 */
  gitignoreAppend: (root: string, lines: string[]) =>
    call<GitMutation>("git_gitignore_append", { root, lines }),

  // ── U3：分支 / 远程 / 储藏 ──────────────────────────────────
  /** 本地 + 远程分支富列表原文（tip/upstream/↑↓/时间/摘要） */
  branchList: (root: string) => call<GitBranchListRaw>("git_branch_list", { root }),
  branchRename: (root: string, oldName: string, newName: string) =>
    call<GitMutation>("git_branch_rename", { root, old: oldName, new: newName }),
  /** force=true 才走 -D；前端必须二次确认（未合并分支会丢提交） */
  branchDelete: (root: string, name: string, force: boolean) =>
    call<GitMutation>("git_branch_delete", { root, name, force }),
  branchMerge: (root: string, name: string) =>
    call<GitMutation>("git_branch_merge", { root, name }),
  branchRebase: (root: string, name: string) =>
    call<GitMutation>("git_branch_rebase", { root, name }),
  /** 按 git 状态文件中止 merge/rebase/cherry-pick/revert，不信任前端传操作名 */
  abortOperation: (root: string) => call<GitMutation>("git_abort_operation", { root }),
  remotes: (root: string) => call<GitRemotesRaw>("git_remotes", { root }),
  remoteAdd: (root: string, name: string, url: string) =>
    call<GitMutation>("git_remote_add", { root, name, url }),
  remoteSetUrl: (root: string, name: string, url: string) =>
    call<GitMutation>("git_remote_set_url", { root, name, url }),
  remoteRemove: (root: string, name: string) =>
    call<GitMutation>("git_remote_remove", { root, name }),
  /** 网络命令统一带 opId（与 git:net-log 行流对齐）；remote 为空表示 fetch --all */
  fetch: (root: string, opId: string, remote: string | null, prune: boolean) =>
    call<GitMutation>("git_fetch", { root, opId, remote, prune }),
  pull: (root: string, opId: string, mode: "merge" | "rebase") =>
    call<GitMutation>("git_pull", { root, opId, mode }),
  push: (
    root: string,
    opId: string,
    remote: string,
    branch: string,
    setUpstream: boolean,
    forceWithLease: boolean,
  ) =>
    call<GitMutation>("git_push", {
      root,
      opId,
      remote,
      branch,
      setUpstream,
      forceWithLease,
    }),
  syncPreview: (root: string) => call<GitSyncPreview>("git_sync_preview", { root }),
  stashList: (root: string) => call<GitStashListRaw>("git_stash_list", { root }),
  stashPush: (root: string, message: string | null, includeUntracked: boolean) =>
    call<GitMutation>("git_stash_push", { root, message, includeUntracked }),
  stashApply: (root: string, index: number) =>
    call<GitMutation>("git_stash_apply", { root, index }),
  stashPop: (root: string, index: number) =>
    call<GitMutation>("git_stash_pop", { root, index }),
  stashDrop: (root: string, index: number) =>
    call<GitMutation>("git_stash_drop", { root, index }),
  stashBranch: (root: string, name: string, index: number) =>
    call<GitMutation>("git_stash_branch", { root, name, index }),
  stashShow: (root: string, index: number) =>
    call<GitStashFilesRaw>("git_stash_show", { root, index }),
  // U4：文件历史（--follow 分页）/ Blame / 历史版本读写
  logFile: (root: string, path: string, skip: number, limit: number) =>
    call<GitLogRaw>("git_log_file", { root, path, skip, limit }),
  blameFile: (root: string, path: string, force: boolean) =>
    call<GitBlameRaw>("git_blame_file", { root, path, force }),
  showFileAt: (root: string, path: string, oid: string) =>
    call<GitFileAtRaw>("git_show_file_at", { root, path, oid }),
  restorePathAt: (root: string, path: string, oid: string) =>
    call<GitMutation>("git_restore_path_at", { root, path, oid }),
};

// ── H：平台账号登录与远程建仓（token 只在系统钥匙串，不经前端）──────
export const hostingApi = {
  providers: () => call<HostingProviderInfo[]>("git_hosting_providers"),
  credentials: (provider: HostingProviderId) =>
    call<HostingCredentialsView>("git_hosting_credentials", { provider }),
  setCredentials: (provider: HostingProviderId, clientId: string, clientSecret: string | null) =>
    call<void>("git_hosting_set_credentials", { provider, clientId, clientSecret }),
  cancelLogin: () => call<void>("git_hosting_cancel_login"),
  openUrl: (url: string) => call<void>("git_hosting_open_url", { url }),
  loginBegin: (
    provider: HostingProviderId,
    host: string | null,
    clientId: string | null,
    clientSecret: string | null,
  ) =>
    call<HostingLoginStart>("git_hosting_login_begin", {
      provider,
      host,
      clientId,
      clientSecret,
    }),
  loginPoll: (provider: HostingProviderId) =>
    call<HostingLoginPoll>("git_hosting_login_poll", { provider }),
  account: (provider: HostingProviderId) =>
    call<HostingAccount | null>("git_hosting_account", { provider }),
  logout: (provider: HostingProviderId) =>
    call<void>("git_hosting_logout", { provider }),
  listOwners: (provider: HostingProviderId) =>
    call<HostingOwners>("git_hosting_list_owners", { provider }),
  createRepo: (input: CreateRepoInput) =>
    call<HostingCreateResult>("git_hosting_create_repo", { input }),
};

// ── Diff 审阅（D0：结构化 hunk；D2 起精算命令陆续补齐）────────────
export const diffApi = {
  /** 结构化 hunk 原始回执：Rust 只挑 `@@` 头行 + 按侧探测编码回读两侧全文，
   *  行号/类型/id 由 `src/diff/hunkModel.ts` 组装（纯逻辑走 Node 单测） */
  hunks: (
    root: string,
    path: string,
    endpoint: DiffEndpoint,
    baseOid?: string | null,
    targetOid?: string | null,
  ) =>
    call<DiffHunksRaw>("git_diff_hunks", {
      root,
      path,
      endpoint,
      baseOid: baseOid ?? null,
      targetOid: targetOid ?? null,
    }),
  /** D2：物化一侧内容（before = 暂存区/HEAD/父提交，after = 工作区/目标提交）到 <git-dir>/zetla/review */
  materialize: (
    root: string,
    sessionId: string,
    side: DiffSide,
    endpoint: DiffEndpoint,
    baseOid?: string | null,
    targetOid?: string | null,
  ) =>
    call<DiffMaterialize>("git_materialize", {
      root,
      sessionId,
      side,
      endpoint,
      baseOid: baseOid ?? null,
      targetOid: targetOid ?? null,
    }),
  /** D2：编译一侧内容。命中缓存时回执直接带 result；否则结果走 diff_compile_finished */
  compile: (args: {
    root: string;
    sessionId: string;
    side: DiffSide;
    mainFile: string;
    engine: string;
    recipe: string | null;
    /** U2b：提交端点与 oid 参与缓存 key，避免串台 */
    endpoint?: DiffEndpoint;
    baseOid?: string | null;
    targetOid?: string | null;
  }) => call<DiffCompileAck>("diff_compile", args),
  /** D2：取消某一侧精算（不影响另一侧，也不影响主编译） */
  cancelCompile: (sessionId: string, side: DiffSide) =>
    call<void>("cancel_diff_compile", { sessionId, side }),
  /** D2：关标签页时清掉物化目录（失败静默：用户占用文件很常见） */
  cleanup: (root: string, sessionId: string) =>
    call<void>("diff_review_cleanup", { root, sessionId }),
  /** D5：只暂存这一块改动（按 hunk 头行号定位，补丁在 Rust 侧从 git diff 原始字节里切） */
  stageHunk: (root: string, path: string, oldStart: number, newStart: number) =>
    call<GitMutation>("git_stage_hunk", { root, path, oldStart, newStart }),
  /** D5：只还原这一块改动（staged=false 丢弃工作区这一块；true 取消暂存这一块） */
  restoreHunk: (root: string, path: string, oldStart: number, newStart: number, staged: boolean) =>
    call<GitMutation>("git_restore_hunk", { root, path, oldStart, newStart, staged }),
  /** D5：AI 会话的接受/拒绝落盘（当前后端恒返回 not supported） */
  reviewAction: (sessionId: string, action: string) =>
    call<void>("review_action", { sessionId, action }),
};

// ── 基础设施（M0-1 验收用） ───────────────────────────────
export interface PingReply {
  msg: string;
  ts: number;
}

export const coreApi = {
  ping: () => call<PingReply>("ping"),
};
