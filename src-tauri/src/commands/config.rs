// M0-14a · 应用配置持久化（偏好设置页数据层）
// %APPDATA%\Zetla\config.json（与 mockup 底部 hint 一致；Tauri config_dir 为 Roaming AppData）
// schema v1：schemaVersion / editor / autosave / build / pdf；M0-13 追加 window/session/layout
// 读写口径：缺文件或 JSON 损坏 → 回退默认值；越界/非法值 → 归一化；写盘 → 建目录 + 临时文件替换
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::Manager;

pub const CONFIG_DIR_NAME: &str = "Zetla";
pub const CONFIG_FILE_NAME: &str = "config.json";

/// 编辑器/终端字体族：**任意字体名**（M1-22 起取消白名单；归一化仅去空白，空回退默认）
pub const DEFAULT_FONT_FAMILY: &str = "IBM Plex Mono";
/// 终端字号合法范围（独立于编辑器 8–32，终端面板高度有限取更窄区间）
pub const TERM_FONT_SIZE_MIN: u32 = 8;
pub const TERM_FONT_SIZE_MAX: u32 = 24;
/// 终端默认字号
pub const TERM_FONT_SIZE_DEFAULT: u32 = 12;
/// 终端光标样式白名单
pub const TERM_CURSOR_STYLES: [&str; 3] = ["block", "bar", "underline"];
/// 终端回滚行数合法范围
pub const TERM_SCROLLBACK_MIN: u32 = 100;
pub const TERM_SCROLLBACK_MAX: u32 = 50000;
/// 终端默认工作目录模式（project=项目根 / home=用户主目录）
pub const TERM_CWD_MODES: [&str; 2] = ["project", "home"];
/// 编辑器字号合法范围（M0-14a 用户追加：Ctrl+滚轮缩放字体后为连续区间，越界回退默认）
pub const FONT_SIZE_MIN: u32 = 8;
pub const FONT_SIZE_MAX: u32 = 32;
/// 自动保存间隔可选值（秒）
pub const AUTOSAVE_INTERVALS: [u32; 4] = [5, 15, 30, 60];
/// PDF 默认缩放可选值
pub const PDF_ZOOMS: [&str; 4] = ["fit-width", "100", "125", "150"];

/// 侧栏宽度合法范围（与 App 拖拽范围一致）；预览比例合法范围
pub const SIDEBAR_MIN: u32 = 170;
pub const SIDEBAR_MAX: u32 = 560;
pub const PREVIEW_RATIO_MIN: f64 = 0.2;
pub const PREVIEW_RATIO_MAX: f64 = 0.75;
/// PDF 预览内缩略图/目录侧栏宽度范围（与 PdfPreview 拖拽范围一致）
pub const PV_SIDE_MIN: u32 = 110;
pub const PV_SIDE_MAX: u32 = 380;
pub const PV_SIDE_DEFAULT: u32 = 132;
/// M1-16：底部日志面板高度（拖拽上边界调整；与前端 LogPanel 的 LOG_MIN_H/LOG_MAX_H 一致）
pub const LOG_H_MIN: u32 = 120;
pub const LOG_H_MAX: u32 = 560;
pub const LOG_H_DEFAULT: u32 = 212;
/// M1-28：资源管理器底部大纲区高度（与前端 src/outline/outlineLayout.ts 常量一致）
pub const OUTLINE_H_MIN: u32 = 96;
pub const OUTLINE_H_MAX: u32 = 480;
pub const OUTLINE_H_DEFAULT: u32 = 180;
/// M1-40：资源管理器底部「构建文件」面板高度（与前端 outlineLayout.ts 常量一致）
pub const BUILD_FILES_H_MIN: u32 = 96;
pub const BUILD_FILES_H_MAX: u32 = 480;
pub const BUILD_FILES_H_DEFAULT: u32 = 152;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    pub schema_version: u32,
    pub editor: EditorConfig,
    pub autosave: AutosaveConfig,
    pub build: BuildConfig,
    pub pdf: PdfConfig,
    /// 窗口尺寸/位置（M0-13）；None=未记录过，用 tauri.conf 默认
    pub window: WindowConfig,
    /// 会话记忆（M0-13）：上次打开项目根路径
    pub session: SessionConfig,
    /// 布局（M0-13）：侧栏/预览宽度与显隐
    pub layout: LayoutConfig,
    /// 通用开关（M0-13 设置页「通用」页签）
    pub general: GeneralConfig,
    /// TeX 代装记录（M0-15a）
    pub tex: TexConfig,
    /// @deprecated Perl 代装记录（M0-15b/c：TeX Live 自带 Perl，保留为兼容旧配置）
    pub perl: PerlConfig,
    /// M1-1：功能模块开关（模块 id → 是否启用；空 = 各模块走前端 defaultEnabled）
    pub modules: BTreeMap<String, bool>,
    /// M1-10：公式模块配置（收藏 / 自定义 / 插入行为）
    pub formula: FormulaConfig,
    /// M1-8：表格模块配置（默认线型 / 转义 / 编号 / 位置）
    pub table: TableConfig,
    /// M1-15a：最近项目注册表（path = projectId；上限见 MAX_RECENT）
    pub recent_projects: Vec<ProjectEntry>,
    /// M1-17：LaTeX 语法高亮配色（数据驱动；设置页「外观与保存 → 语法高亮」编辑）
    pub highlight: HighlightConfig,
    /// M1-22：内置终端配置（设置页「编辑器 → 终端」分组）
    pub terminal: TerminalConfig,
    /// Zotero 联动 · P0：连接与同步偏好（设置页「Zotero 联动」分组）
    pub zotero: ZoteroConfig,
}

impl Default for AppConfig {
    fn default() -> Self {
        AppConfig {
            schema_version: 1,
            editor: EditorConfig::default(),
            autosave: AutosaveConfig::default(),
            build: BuildConfig::default(),
            pdf: PdfConfig::default(),
            window: WindowConfig::default(),
            session: SessionConfig::default(),
            layout: LayoutConfig::default(),
            general: GeneralConfig::default(),
            tex: TexConfig::default(),
            perl: PerlConfig::default(),
            modules: BTreeMap::new(),
            formula: FormulaConfig::default(),
            table: TableConfig::default(),
            recent_projects: Vec::new(),
            highlight: HighlightConfig::default(),
            terminal: TerminalConfig::default(),
            zotero: ZoteroConfig::default(),
        }
    }
}

// ─────────────────────────────────────────────────────────────
// Zotero 联动 · P0 配置（与 src/types/zotero.ts ZoteroSettings 一一对应）
// 默认关闭：不改变存量用户行为；开启后本期也只做只读自检，不写回 Zotero。
// ─────────────────────────────────────────────────────────────

/// 端口固定走 localhost，主机不可配置（防端口转发 / SSRF）
pub const ZOTERO_DEFAULT_PORT: u16 = 23119;
/// 轮询间隔合法范围（秒）：太密会打搅 Zotero，太疏则状态灯滞后
pub const ZOTERO_POLL_MIN: u32 = 10;
pub const ZOTERO_POLL_MAX: u32 = 300;
pub const ZOTERO_POLL_DEFAULT: u32 = 30;
/// 引用命令白名单（P2 Citation Picker 使用；与前端 ZOTERO_COMMANDS 一致）
pub const ZOTERO_COMMANDS: [&str; 6] = ["cite", "citep", "citet", "autocite", "parencite", "textcite"];
/// citekey 生成策略白名单（P1 使用）
pub const ZOTERO_KEY_STRATEGIES: [&str; 2] = ["bbt-first", "zetla"];
pub const ZOTERO_DEFAULT_CSL_STYLE: &str = "china-national-standard-gb-t-7714-2015-numeric";
/// M1-34：Citation Picker 列表可配置列白名单（title 恒显，不参与配置）
pub const ZOTERO_PICKER_COLUMN_IDS: [&str; 7] = [
    "authors",
    "year",
    "publication",
    "doi",
    "citeKey",
    "citedCount",
    "status",
];
/// M1-35：列宽可持久化的全部列 id（含恒显的 title）
pub const ZOTERO_PICKER_WIDTH_IDS: [&str; 8] = [
    "title",
    "authors",
    "year",
    "publication",
    "doi",
    "citeKey",
    "citedCount",
    "status",
];
/// M1-34：Picker 列表默认显示列（title 之外）
pub const ZOTERO_PICKER_COLUMNS_DEFAULT: [&str; 4] = ["authors", "year", "citeKey", "status"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ZoteroConfig {
    /// 总开关；false 时不自动发请求、状态栏不显示连接灯（设置页仍可手动自检）
    pub enabled: bool,
    /// 本地 API 端口（默认 23119；Juris-M 为 24119）
    pub port: u16,
    /// P1：定时/窗口获焦自动同步
    pub auto_sync: bool,
    /// P1：编译前校验 .bib 与 \cite 一致性
    pub sync_on_compile: bool,
    /// P6：定时轮询 Zotero 元数据变更并字段级同步到受管 .bib（默认关，用户手动开启）
    pub metadata_poll_enabled: bool,
    /// P2：Citation Picker 默认引用命令
    pub default_command: String,
    /// P3：CSL 引文预览样式 id（仅预览/复制，不驱动 LaTeX 输出）
    pub csl_style: String,
    /// P1：citekey 策略（优先 BBT / Zetla 自生成）
    pub key_strategy: String,
    /// P0：状态自检轮询间隔（秒）
    pub poll_interval_seconds: u32,
    /// M1-34：Citation Picker 列表显示列（title 恒显；与前端 pickerColumns 对应）
    pub picker_columns: Vec<String>,
    /// M1-35：Citation Picker 列宽覆盖（px，键为列 id；与前端 pickerColumnWidths 对应）
    pub picker_column_widths: BTreeMap<String, u32>,
}

impl Default for ZoteroConfig {
    fn default() -> Self {
        ZoteroConfig {
            enabled: false,
            port: ZOTERO_DEFAULT_PORT,
            auto_sync: true,
            sync_on_compile: true,
            metadata_poll_enabled: false,
            default_command: "cite".to_string(),
            csl_style: ZOTERO_DEFAULT_CSL_STYLE.to_string(),
            key_strategy: "bbt-first".to_string(),
            poll_interval_seconds: ZOTERO_POLL_DEFAULT,
            picker_columns: ZOTERO_PICKER_COLUMNS_DEFAULT
                .iter()
                .map(|s| s.to_string())
                .collect(),
            picker_column_widths: BTreeMap::new(),
        }
    }
}

/// Zotero 配置归一化：端口、枚举白名单、样式 id 字符集、轮询钳制。
/// 注意 normalize(default) 必须与 default 完全相等（配置往返单测依赖此性质）。
pub fn normalize_zotero(mut z: ZoteroConfig) -> ZoteroConfig {
    if z.port == 0 {
        z.port = ZOTERO_DEFAULT_PORT;
    }
    if !ZOTERO_COMMANDS.contains(&z.default_command.as_str()) {
        z.default_command = "cite".to_string();
    }
    if !ZOTERO_KEY_STRATEGIES.contains(&z.key_strategy.as_str()) {
        z.key_strategy = "bbt-first".to_string();
    }
    z.csl_style = z.csl_style.trim().to_string();
    if z.csl_style.is_empty()
        || z.csl_style.len() > 128
        || !z
            .csl_style
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        z.csl_style = ZOTERO_DEFAULT_CSL_STYLE.to_string();
    }
    z.poll_interval_seconds = z
        .poll_interval_seconds
        .clamp(ZOTERO_POLL_MIN, ZOTERO_POLL_MAX);
    // M1-34：显示列白名单过滤 + 去重，空表回退默认（normalize(default) 仍 == default）
    let mut seen = std::collections::HashSet::new();
    z.picker_columns.retain(|c| {
        ZOTERO_PICKER_COLUMN_IDS.contains(&c.as_str()) && seen.insert(c.clone())
    });
    if z.picker_columns.is_empty() {
        z.picker_columns = ZOTERO_PICKER_COLUMNS_DEFAULT
            .iter()
            .map(|s| s.to_string())
            .collect();
    }
    // M1-35：列宽覆盖只保留白名单键，并钳制到 48–600px（与前端同一范围）
    z.picker_column_widths.retain(|k, _| ZOTERO_PICKER_WIDTH_IDS.contains(&k.as_str()));
    for w in z.picker_column_widths.values_mut() {
        *w = (*w).clamp(48, 600);
    }
    z
}

/// 窗口几何：None 表示未记录（沿用 tauri.conf.json 的初始窗口配置）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowConfig {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionConfig {
    /// 上次打开的项目根路径（绝对路径）；打开项目时写回
    pub last_project: Option<String>,
    /// M0-13c：上次离开时打开的编辑器标签页（绝对路径，按打开顺序）
    pub open_files: Vec<String>,
    /// M0-13c：上次离开时的活动标签（须在 open_files 内；None=无活动标签）
    pub active_file: Option<String>,
    /// M1-15i：各项目的标签页记忆（project = 项目根绝对路径），供切换器跨重启恢复；
    /// 旧配置缺字段 → serde default 空表
    pub project_sessions: Vec<ProjectSession>,
}

/// M1-15i：单个项目的标签页记忆（与前端 useWindowMemory sessionSnapshot 对齐）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSession {
    /// 项目根绝对路径
    pub project: String,
    /// 该项目上次离开时打开的标签页（绝对路径，按打开顺序）
    pub open_files: Vec<String>,
    /// 该项目上次离开时的活动标签（须在 open_files 内；None=无）
    pub active_file: Option<String>,
}

/// M0-13c：会话标签页数量上限（防呆；超出按打开顺序截断）
pub const MAX_OPEN_FILES: usize = 50;

/// M1-15i：项目标签记忆条数上限（超出按「最近写入」保留；注册表 MAX_RECENT 量级）
pub const MAX_PROJECT_SESSIONS: usize = 20;

/// M1-15i：单个项目会话归一化——去空白/去重、截断至上限；active_file 不在列表内则置空；
/// project 为空则整体丢弃（返回 None）
fn normalize_project_session(mut ps: ProjectSession) -> Option<ProjectSession> {
    let project = ps.project.trim().to_string();
    if project.is_empty() {
        return None;
    }
    ps.project = project;
    let mut files: Vec<String> = Vec::new();
    for p in ps.open_files.drain(..) {
        let t = p.trim().to_string();
        if t.is_empty() || files.iter().any(|f| f == &t) {
            continue;
        }
        files.push(t);
    }
    files.truncate(MAX_OPEN_FILES);
    ps.open_files = files;
    ps.active_file = ps
        .active_file
        .take()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty() && ps.open_files.iter().any(|p| p == a));
    Some(ps)
}

/// M1-15i：项目会话列表归一化——逐条 normalize，按 project 去重（保留最后一次写入），
/// 截断至 MAX_PROJECT_SESSIONS
fn normalize_project_sessions(list: Vec<ProjectSession>) -> Vec<ProjectSession> {
    let mut out: Vec<ProjectSession> = Vec::new();
    for ps in list {
        if let Some(p) = normalize_project_session(ps) {
            // 同项目再次写入：移除旧条目（upsert 语义，顺序 = 最近使用）
            out.retain(|x| x.project != p.project);
            out.push(p);
        }
    }
    let excess = out.len().saturating_sub(MAX_PROJECT_SESSIONS);
    if excess > 0 {
        out.drain(0..excess); // 保留最近的（尾部）
    }
    out
}

/// M0-13c：会话归一化——去空白/去重、截断至上限；active_file 不在列表内则置空
/// （M1-15i：同时归一化 project_sessions）
pub fn normalize_session(mut session: SessionConfig) -> SessionConfig {
    let mut files: Vec<String> = Vec::new();
    for p in session.open_files.drain(..) {
        let t = p.trim();
        if t.is_empty() || files.iter().any(|f| f == t) {
            continue;
        }
        files.push(t.to_string());
    }
    files.truncate(MAX_OPEN_FILES);
    session.open_files = files;
    session.active_file = session
        .active_file
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty() && session.open_files.iter().any(|p| p == a));
    session.project_sessions = normalize_project_sessions(session.project_sessions);
    session
}

/// M1-15a：最近项目注册表条目（与 src/types/project.ts ProjectEntry 对齐；path = projectId）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectEntry {
    /// 项目根绝对路径（= projectId）
    pub path: String,
    /// 展示名（可由 .ltex/config.json 的 name 覆盖，缺省取目录名）
    pub name: String,
    /// 模板 id（来自 .ltex/config.json 的 templateId；无则 null）
    pub template_id: Option<String>,
    /// 置顶
    pub pinned: bool,
    /// 归档（不移动/删除目录，仅欢迎页分组）
    pub archived: bool,
    /// 最近一次打开时间（ISO-8601；无则 null）
    pub last_opened: Option<String>,
}

/// M1-15a：最近项目注册表上限（防呆；超出按最近优先截断）
pub const MAX_RECENT: usize = 20;

/// M1-15a：注册表归一化——清洗每个条目 / 按 path 去重（保留最后出现者）/
/// 截断至上限 / 排序（未归档在前 → 置顶在前 → last_opened 倒序，None 最后）。
/// 仅影响内存顺序与非法值，不触碰磁盘。
pub fn normalize_recent(mut v: Vec<ProjectEntry>) -> Vec<ProjectEntry> {
    // 1) 清洗每个条目
    for e in &mut v {
        e.path = e.path.trim().to_string();
        let name = e.name.trim().to_string();
        e.name = if name.is_empty() {
            Path::new(&e.path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        } else {
            name
        };
        e.template_id = clean_opt_str(e.template_id.take());
        e.last_opened = clean_opt_str(e.last_opened.take());
    }
    // 2) 去重（按 path；保留最后出现者）
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut dedup: Vec<ProjectEntry> = Vec::new();
    for e in v.into_iter().rev() {
        if e.path.is_empty() || !seen.insert(e.path.clone()) {
            continue;
        }
        dedup.push(e);
    }
    dedup.reverse();
    // 3) 排序：未归档在前 → 同组置顶在前 → last_opened 倒序（None 最后）
    dedup.sort_by(|a, b| {
        a.archived
            .cmp(&b.archived)
            .then_with(|| b.pinned.cmp(&a.pinned))
            .then_with(|| match (&a.last_opened, &b.last_opened) {
                (None, None) => std::cmp::Ordering::Equal,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (Some(x), Some(y)) => y.cmp(x),
            })
    });
    // 4) 截断至上限（排序后截断 → 保留最相关/最近的 20 条）
    dedup.truncate(MAX_RECENT);
    dedup
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LayoutConfig {
    pub sidebar_visible: bool,
    pub sidebar_width: u32,
    pub preview_visible: bool,
    /// 编辑区/预览比例（0.2–0.75）
    pub preview_ratio: f64,
    /// PDF 预览内缩略图/目录侧栏宽度（110–380，拖拽调整）
    pub pv_side_width: u32,
    /// M1-16：底部编译日志面板高度（120–560，拖拽上边界调整）
    pub log_height: u32,
    /// M1-28：资源管理器底部大纲区是否展开（默认 true）
    pub outline_expanded: bool,
    /// M1-28：大纲区展开高度（96–480，拖拽顶部横线调整）
    pub outline_height: u32,
    /// M1-38：项目树是否显示隐藏文件（点号项；默认关）
    pub show_hidden_files: bool,
    /// M1-39：资源管理器底部「构建文件」折叠面板是否展开（默认折叠）
    pub build_files_expanded: bool,
    /// M1-40：构建文件面板展开高度（96–480，拖拽顶部横线调整）
    pub build_files_height: u32,
}

impl Default for LayoutConfig {
    fn default() -> Self {
        LayoutConfig {
            sidebar_visible: true,
            sidebar_width: 258,
            preview_visible: true,
            preview_ratio: 0.5,
            pv_side_width: PV_SIDE_DEFAULT,
            log_height: LOG_H_DEFAULT,
            outline_expanded: true,
            outline_height: OUTLINE_H_DEFAULT,
            show_hidden_files: false,
            build_files_expanded: false,
            build_files_height: BUILD_FILES_H_DEFAULT,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GeneralConfig {
    pub restore_last_project: bool,
    pub remember_window: bool,
    pub restore_layout: bool,
    /// M1-2b：亮暗模式（"light" / "dark" / "auto"=跟随系统；缺省与非法值均按 light）
    #[serde(default = "default_theme")]
    pub theme: String,
    /// N1：风格主题 ID（data-theme 的值）。Rust 不维护风格白名单——
    /// 新增/导入主题只改前端注册表与主题包，不需要改 Rust 或发版。
    #[serde(default = "default_style_theme")]
    pub style_theme: String,
}

/// 主题缺省值（旧配置无 theme 字段时走亮色）
fn default_theme() -> String {
    "light".to_string()
}

/// N1：默认风格主题（旧配置无 styleTheme 字段时补此值）
pub const DEFAULT_STYLE_THEME: &str = "zetla";
fn default_style_theme() -> String {
    DEFAULT_STYLE_THEME.to_string()
}

impl Default for GeneralConfig {
    fn default() -> Self {
        // theme 保持原有派生的空串（normalize 会补 light）；styleTheme 必须有值，
        // 否则 write→read 经 normalize 后与内存对象不等（写盘读回往返测试）
        Self {
            restore_last_project: false,
            remember_window: false,
            restore_layout: false,
            theme: String::new(),
            style_theme: default_style_theme(),
        }
    }
}

/// M0-15a：Zetla 代装的 TeX（检测优先用、编译时注入子进程 PATH）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TexConfig {
    /// 发行版：texlive；None=没有 Zetla 代装记录
    pub distro: Option<String>,
    /// TeX 安装根目录（台账/卸载器也读这个）
    pub install_dir: Option<String>,
    /// 引擎可执行目录（xelatex.exe 所在；优先级最高的搜索位置）
    pub engine_bin_dir: Option<String>,
}

/// M0-15a：tex.distro 白名单
pub const TEX_DISTROS: [&str; 1] = ["texlive"];

/// @deprecated M0-15b/c：TeX Live 自带 Perl，此结构体保留仅为兼容旧配置
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PerlConfig {
    pub install_dir: Option<String>,
}

/// M1-10：公式定义（内置库 + 用户自定义共用）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FormulaDef {
    /// 稳定 id（内置：fr-xxx；自定义：c-<时间戳>-<随机>）
    pub id: String,
    /// 展示名
    pub name: String,
    /// LaTeX 内容（内部片段，或 is_env 时的完整环境）
    pub latex: String,
    /// 分类
    pub category: String,
    /// 近似字形/说明（可选）
    pub glyph: Option<String>,
    /// 描述（可选；参与搜索）
    pub desc: Option<String>,
    /// 整段已是完整环境（插入时不套编号/行内包裹）；缺省 false
    pub is_env: bool,
}

/// M1-10：公式模块配置（收藏 / 自定义 / 插入行为）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FormulaConfig {
    /// 收藏的内置公式 id（去重、上限 100）
    pub favorites: Vec<String>,
    /// 用户自定义公式（按 id 去重、上限 200）
    pub custom: Vec<FormulaDef>,
    /// 插入时是否带公式编号：true=equation（编号），false=equation*（无编号）
    pub numbered: bool,
    /// 插入时是否为行内公式：true=$...$，false=display 环境（numbered 不生效）
    pub inline: bool,
}

/// M1-10：收藏数量上限（防呆）
pub const MAX_FAVORITES: usize = 100;
/// M1-10：自定义公式数量上限（防呆）
pub const MAX_CUSTOM_FORMULAS: usize = 200;

/// M1-10：公式配置归一化——favorites 去空白/去重/截断；custom 去空白 + 必填校验 +
/// 按 id 去重（后者覆盖）/截断；numbered/inline 保持布尔。
pub fn normalize_formula(mut f: FormulaConfig) -> FormulaConfig {
    let mut seen: Vec<String> = Vec::new();
    f.favorites.retain(|id| {
        let t = id.trim();
        !t.is_empty() && !seen.iter().any(|s| s == t) && {
            seen.push(t.to_string());
            true
        }
    });
    f.favorites.truncate(MAX_FAVORITES);

    let mut by_id: std::collections::HashMap<String, FormulaDef> = std::collections::HashMap::new();
    for mut d in f.custom.drain(..) {
        let id = d.id.trim().to_string();
        let name = d.name.trim().to_string();
        let latex = d.latex.trim().to_string();
        let category = d.category.trim().to_string();
        if id.is_empty() || name.is_empty() || latex.is_empty() || category.is_empty() {
            continue; // 必填字段缺失 → 丢弃
        }
        d.id = id;
        d.name = name;
        d.latex = latex;
        d.category = category;
        d.glyph = clean_opt_str(d.glyph);
        d.desc = clean_opt_str(d.desc);
        by_id.insert(d.id.clone(), d);
    }
    let mut custom: Vec<FormulaDef> = by_id.into_values().collect();
    custom.truncate(MAX_CUSTOM_FORMULAS);
    f.custom = custom;
    f
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorConfig {
    pub font_family: String,
    pub font_size: u32,
    pub line_wrapping: bool,
    /// M0-14a 用户追加：Ctrl+滚轮缩放编辑器字体（默认开）
    pub mouse_wheel_zoom: bool,
    /// M1 小地图（默认开）
    pub minimap: bool,
    /// M1-31：光标靠近括号时高亮配对括号（默认开）
    pub bracket_matching: bool,
    /// M1-31：行号区折叠箭头（默认开）
    pub fold_gutter: bool,
}

impl Default for EditorConfig {
    fn default() -> Self {
        EditorConfig {
            font_family: DEFAULT_FONT_FAMILY.to_string(),
            font_size: 13,
            line_wrapping: true,
            mouse_wheel_zoom: true,
            minimap: true,
            bracket_matching: true,
            fold_gutter: true,
        }
    }
}

/// M1-22：内置终端配置（与 src/types/settings.ts TerminalSettings 一一对应，camelCase）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalConfig {
    /// 字体族；**空串 = 跟随编辑器字体**（前端解析实际栈）
    pub font_family: String,
    /// 字号（8–24）
    pub font_size: u32,
    /// 光标样式（block / bar / underline）
    pub cursor_style: String,
    /// 光标闪烁
    pub cursor_blink: bool,
    /// 回滚行数（100–50000；xterm 建实例时生效）
    pub scrollback: u32,
    /// 选中文本自动复制
    pub copy_on_select: bool,
    /// 右键粘贴剪贴板
    pub right_click_paste: bool,
    /// 默认工作目录（project=项目根 / home=用户主目录）
    pub default_cwd: String,
}

impl Default for TerminalConfig {
    fn default() -> Self {
        TerminalConfig {
            font_family: String::new(),
            font_size: TERM_FONT_SIZE_DEFAULT,
            cursor_style: "block".to_string(),
            cursor_blink: true,
            scrollback: 5000,
            copy_on_select: false,
            right_click_paste: true,
            default_cwd: "project".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutosaveConfig {
    pub enabled: bool,
    pub interval_seconds: u32,
    pub pause_while_compiling: bool,
}

impl Default for AutosaveConfig {
    fn default() -> Self {
        AutosaveConfig {
            enabled: true,
            interval_seconds: 30,
            pause_while_compiling: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BuildConfig {
    pub save_before_compile: bool,
    /// M1-3：默认编译引擎（"auto"=跟随项目 .ltex/config.json；显式值全局覆盖）
    #[serde(default = "default_build_engine")]
    pub engine: String,
    /// M1-3：编译流程步骤序列（空=自动 latexmk；非空=按序直跑，
    /// 如 ["latex","bibtex","latex","latex"] = LaTeX → BibTeX → LaTeX → LaTeX）
    #[serde(default = "default_build_steps")]
    pub steps: Vec<String>,
    /// 保存时自动编译：手动保存 .tex 成功后触发编译（不含自动保存，避免频繁编译）
    pub compile_on_save: bool,
    /// M1-18：实时预览（编辑停止后防抖自动编译；默认关，不改变存量行为）
    pub live_preview: bool,
    /// M1-18：实时预览防抖延迟（毫秒；归一化钳制 200–2000）
    pub live_preview_delay_ms: u32,
    /// M1-9b：编译成功完成后自动清理 LaTeX 辅助文件（.aux/.log/.out 等）
    pub clean_aux_after_compile: bool,
    /// M1-9c：清理辅助文件使用的后缀白名单（含点，如 ".aux"/".synctex.gz"）；
    /// 空=使用内置默认清单（见 fsdoc::DEFAULT_AUX_SUFFIXES）
    #[serde(default)]
    pub clean_aux_extensions: Vec<String>,
    /// 编译流程编排：用户自定义工具（Tool/Recipe 系统；见 docs/dev/compile-recipe-system.md）
    #[serde(default)]
    pub tools: Vec<ToolDef>,
    /// 编译流程：有序工具列表；元素可为工具名字符串或 { tool, when? }
    #[serde(default)]
    pub recipes: Vec<RecipeDef>,
    /// 默认编译流程名（None = 内置 latexmk）；须匹配 recipes 中某 name 或内置 Recipe
    #[serde(default)]
    pub default_recipe: Option<String>,
}

impl Default for BuildConfig {
    fn default() -> Self {
        BuildConfig {
            save_before_compile: true,
            engine: "auto".to_string(),
            steps: Vec::new(),
            compile_on_save: false,
            live_preview: false,
            live_preview_delay_ms: LIVE_PREVIEW_DELAY_DEFAULT,
            clean_aux_after_compile: false,
            clean_aux_extensions: Vec::new(),
            tools: Vec::new(),
            recipes: Vec::new(),
            default_recipe: None,
        }
    }
}

/// M1-3：编译引擎白名单（与 src/types/settings.ts CompileEngine 一致）
pub const BUILD_ENGINES: [&str; 4] = ["auto", "xelatex", "pdflatex", "lualatex"];
/// M1-3：编译流程步骤白名单（与 src/types/settings.ts CompileStep 一致）
pub const BUILD_STEPS: [&str; 3] = ["latex", "bibtex", "biber"];
/// M1-2b：主题白名单（与 src/types/settings.ts AppTheme 一致；"auto"=跟随系统明暗）
pub const THEMES: [&str; 3] = ["light", "dark", "auto"];
/// M1-3：固定流程步骤数上限（防呆；空序列 = 自动）
pub const MAX_STEPS: usize = 8;

/// M1-18：实时预览防抖延迟范围（毫秒；与前端 LIVE_PREVIEW_DELAY_PRESETS / SettingsDialog 一致）
pub const LIVE_PREVIEW_DELAY_MIN: u32 = 200;
pub const LIVE_PREVIEW_DELAY_MAX: u32 = 2000;
pub const LIVE_PREVIEW_DELAY_DEFAULT: u32 = 600;

fn default_build_engine() -> String {
    "auto".to_string()
}

fn default_build_steps() -> Vec<String> {
    Vec::new()
}

/// M1-3：流程归一化——只保留白名单步骤、超上限截断；空序列 = 自动（latexmk）
pub fn normalize_build_steps(steps: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in steps {
        if BUILD_STEPS.contains(&s.as_str()) && out.len() < MAX_STEPS {
            out.push(s);
        }
    }
    out
}

// ─────────────────────────────────────────────────────────────
// 编译流程编排系统（Tool / Recipe）——见 docs/dev/compile-recipe-system.md
// ─────────────────────────────────────────────────────────────

/// 编排系统上限（防呆）
pub const MAX_TOOLS: usize = 32;
pub const MAX_RECIPES: usize = 32;
pub const MAX_RECIPE_STEPS: usize = 32;
fn default_repeat_max() -> u32 {
    10
}

/// 工具（Tool）：单个可执行编译步骤（命令 + 参数 + 工作目录 + 环境变量）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ToolDef {
    /// 唯一名称（Recipe 通过此名引用；内置工具不可删）
    pub name: String,
    /// 可执行命令（或内置 token："latex" 表示用 build.engine 解析的引擎）
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub ignore_errors: bool,
}

impl Default for ToolDef {
    fn default() -> Self {
        ToolDef {
            name: String::new(),
            command: String::new(),
            args: Vec::new(),
            cwd: None,
            env: std::collections::BTreeMap::new(),
            ignore_errors: false,
        }
    }
}

/// 条件触发（when）：每步执行前即时求值
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BuildCondition {
    /// 文件存在（path 先展开占位符，如 %OUTDIR%/%DOCFILE%.bcf）
    FileExists { path: String },
    /// 主引擎 .log 含子串（pattern 简化匹配；覆盖常见 Rerun 警告）
    LogRegex { pattern: String },
    /// 环境变量存在（可选 value 精确匹配）
    Env { name: String, value: Option<String> },
}

/// Recipe 单步：工具名字符串，或带条件的细化对象
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecipeStep {
    Named(String),
    Detailed(RecipeStepDetailed),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecipeStepDetailed {
    pub tool: String,
    pub when: Option<BuildCondition>,
}

impl Default for RecipeStepDetailed {
    fn default() -> Self {
        RecipeStepDetailed {
            tool: String::new(),
            when: None,
        }
    }
}

/// 自动重跑配置（解析主引擎 .log 的 Rerun 警告，仅重跑引擎步）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepeatConfig {
    #[serde(default)]
    pub until_stable: bool,
    #[serde(default = "default_repeat_max")]
    pub max: u32,
}

impl Default for RepeatConfig {
    fn default() -> Self {
        RepeatConfig {
            until_stable: false,
            max: default_repeat_max(),
        }
    }
}

/// 流程（Recipe）：有序工具列表 + 可选 repeat/fallback
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecipeDef {
    pub name: String,
    #[serde(default)]
    pub tools: Vec<RecipeStep>,
    #[serde(default)]
    pub repeat: Option<RepeatConfig>,
    pub fallback: Option<String>,
}

impl Default for RecipeDef {
    fn default() -> Self {
        RecipeDef {
            name: String::new(),
            tools: Vec::new(),
            repeat: None,
            fallback: None,
        }
    }
}

/// 编译流程编排归一化：剔非法工具/步骤、去重、截断上限。
/// fallback / defaultRecipe 的交叉校验与防环在运行时（resolve_recipe）完成，
/// 因为内置 Recipe 名不存于配置、只在运行时补充。
pub fn normalize_build_recipes(mut build: BuildConfig) -> BuildConfig {
    // 工具：去空（无 name/无 command）、按 name 去重（保留首个）、截断上限
    let mut seen_tools = std::collections::HashSet::new();
    let mut tools: Vec<ToolDef> = Vec::new();
    for t in build.tools {
        if t.name.trim().is_empty() || t.command.trim().is_empty() {
            continue;
        }
        if seen_tools.contains(&t.name) {
            continue;
        }
        seen_tools.insert(t.name.clone());
        tools.push(t);
    }
    if tools.len() > MAX_TOOLS {
        tools.truncate(MAX_TOOLS);
    }
    build.tools = tools;

    // 流程：去空（无 name）、按 name 去重；步骤剔空 tool 名、截断步数
    let mut seen_recipes = std::collections::HashSet::new();
    let mut recipes: Vec<RecipeDef> = Vec::new();
    for mut r in build.recipes {
        if r.name.trim().is_empty() {
            continue;
        }
        if seen_recipes.contains(&r.name) {
            continue;
        }
        seen_recipes.insert(r.name.clone());
        let mut steps: Vec<RecipeStep> = Vec::new();
        for s in r.tools {
            match &s {
                RecipeStep::Named(n) => {
                    if !n.trim().is_empty() {
                        steps.push(s);
                    }
                }
                RecipeStep::Detailed(d) => {
                    if !d.tool.trim().is_empty() {
                        steps.push(s);
                    }
                }
            }
            if steps.len() >= MAX_RECIPE_STEPS {
                break;
            }
        }
        r.tools = steps;
        recipes.push(r);
    }
    if recipes.len() > MAX_RECIPES {
        recipes.truncate(MAX_RECIPES);
    }
    build.recipes = recipes;
    build
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PdfConfig {
    pub default_zoom: String,
}

impl Default for PdfConfig {
    fn default() -> Self {
        PdfConfig {
            default_zoom: "fit-width".to_string(),
        }
    }
}

/// M1-8 · 表格模块配置（与前端 AppSettings.table 一一对应）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TableConfig {
    /// 线型：booktabs（三线表）/ grid（全框线）/ plain（无线）
    pub style: String,
    /// 是否带编号（false → table*，不进入表格目录）
    pub numbered: bool,
    /// 浮动位置参数（默认 htbp）
    pub placement: String,
    /// label 前缀（默认 "tab:"）
    pub label_prefix: String,
    /// 单元格转义：smart（保留 $..$ 与命令）/ full / off
    pub escape: String,
    /// 新表默认带表头
    pub header_row: bool,
    /// 面板「＋行」上限（模型硬上限仍为 100）
    pub max_rows: u32,
    /// 面板「＋列」上限（模型硬上限仍为 20）
    pub max_cols: u32,
}

impl Default for TableConfig {
    fn default() -> Self {
        TableConfig {
            style: "booktabs".to_string(),
            numbered: true,
            placement: "htbp".to_string(),
            label_prefix: "tab:".to_string(),
            escape: "smart".to_string(),
            header_row: true,
            max_rows: 100,
            max_cols: 20,
        }
    }
}

/// 表格配置归一化：白名单 + 位置上界 + 行列上限钳制
pub fn normalize_table(mut t: TableConfig) -> TableConfig {
    const STYLES: [&str; 3] = ["booktabs", "grid", "plain"];
    const ESCAPES: [&str; 3] = ["smart", "full", "off"];
    if !STYLES.contains(&t.style.as_str()) {
        t.style = "booktabs".to_string();
    }
    if !ESCAPES.contains(&t.escape.as_str()) {
        t.escape = "smart".to_string();
    }
    // placement 仅允许字母与 '!'（如 htbp / H / !htbp）；空或含非法字符回退默认
    t.placement = t.placement.trim().to_string();
    if t.placement.is_empty()
        || !t
            .placement
            .chars()
            .all(|c| c.is_ascii_alphabetic() || c == '!')
    {
        t.placement = "htbp".to_string();
    }
    if t.label_prefix.chars().count() > 24 {
        t.label_prefix = "tab:".to_string();
    }
    t.max_rows = t.max_rows.clamp(1, 100);
    t.max_cols = t.max_cols.clamp(1, 20);
    t
}

/// M1-17：LaTeX 语法高亮配色（数据驱动，与前端 settings.highlight.latex 对应；camelCase）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HighlightConfig {
    /// 高亮分组（有序；顺序决定优先级：靠后更高）
    pub latex: Vec<HighlightGroupConfig>,
}

impl Default for HighlightConfig {
    /// 默认值即「默认 12 组」，与 normalize（空列表兜底默认组）及前端
    /// DEFAULT_SETTINGS.highlight.latex 保持一致——
    /// 避免 AppConfig::default() 与「写盘→读盘」归一化结果不等（往返测试即因此失败）。
    fn default() -> Self {
        HighlightConfig {
            latex: default_highlight(),
        }
    }
}

/// M1-17：单个高亮分组（可扩展：数量不限，tags 为 lezer 标签名；camelCase）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HighlightGroupConfig {
    pub id: String,
    pub label: String,
    /// 该组着色的 lezer 标签名（如 "keyword"、"variableName"）；缺省时由默认同名组补齐
    #[serde(default)]
    pub tags: Vec<String>,
    pub light: String,
    pub dark: String,
}

/// M1-17：LaTeX 语法高亮默认配色（与前端 DEFAULT_LATEX_HIGHLIGHT 一致；id 顺序即优先级）
fn default_highlight() -> Vec<HighlightGroupConfig> {
    vec![
        HighlightGroupConfig { id: "meta".into(), label: "verbatim 内容 / 正文".into(), tags: vec!["meta".into(), "content".into()], light: "#7a828c".into(), dark: "#7e8794".into() },
        HighlightGroupConfig { id: "comment".into(), label: "注释".into(), tags: vec!["comment".into()], light: "#8d959e".into(), dark: "#6b7480".into() },
        HighlightGroupConfig { id: "string".into(), label: "字面参数 / 数字".into(), tags: vec!["string".into(), "number".into()], light: "#9a5b0d".into(), dark: "#e0b169".into() },
        HighlightGroupConfig { id: "keyword".into(), label: "控制序列（\\cmd / \\begin / \\end）".into(), tags: vec!["keyword".into(), "definitionKeyword".into()], light: "#2b62cf".into(), dark: "#7fb0ff".into() },
        HighlightGroupConfig { id: "heading".into(), label: "章节命令".into(), tags: vec!["heading".into()], light: "#1e4fae".into(), dark: "#7fb0ff".into() },
        HighlightGroupConfig { id: "operator".into(), label: "数学符号 / $".into(), tags: vec!["operator".into(), "variableName".into(), "processingInstruction".into()], light: "#9a5b0d".into(), dark: "#e0b169".into() },
        HighlightGroupConfig { id: "bracket".into(), label: "括号".into(), tags: vec!["bracket".into()], light: "#7a828c".into(), dark: "#7e8794".into() },
        HighlightGroupConfig { id: "class".into(), label: "环境名 / \\label / \\ref / \\cite".into(), tags: vec!["className".into(), "labelName".into(), "quote".into()], light: "#0d7a6e".into(), dark: "#6fd3c4".into() },
        HighlightGroupConfig { id: "strong".into(), label: "加粗文本".into(), tags: vec!["strong".into()], light: "#1b1f24".into(), dark: "#e8eaed".into() },
        HighlightGroupConfig { id: "emphasis".into(), label: "斜体文本".into(), tags: vec!["emphasis".into()], light: "#1b1f24".into(), dark: "#e8eaed".into() },
        HighlightGroupConfig { id: "monospace".into(), label: "等宽文本".into(), tags: vec!["monospace".into()], light: "#1b1f24".into(), dark: "#e8eaed".into() },
        HighlightGroupConfig { id: "invalid".into(), label: "非法字符".into(), tags: vec!["invalid".into()], light: "#c2382f".into(), dark: "#f26a60".into() },
    ]
}

/// M1-17：高亮配色归一化（可扩展分组版）。
/// - 已保存列表为空 → 用默认 12 组。
/// - 否则保留已保存分组（覆盖默认），并补齐默认里「已保存缺失」的组（前向兼容，保证默认组不丢失）；
/// - 已保存分组若 tags 为空，用默认同名组的 tags 兜底。
/// 这样主题预设（可含 >12 组）能完整保留，同时未来新增的默认组会自动补入。
pub fn normalize_highlight(h: HighlightConfig) -> HighlightConfig {
    if h.latex.is_empty() {
        return HighlightConfig { latex: default_highlight() };
    }
    let defaults = default_highlight();
    // 以已保存分组建索引（按 id）；tags 为空时用默认同名组的 tags 兜底
    let saved: std::collections::HashMap<String, HighlightGroupConfig> =
        h.latex.into_iter().map(|g| (g.id.clone(), g)).collect();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut latex: Vec<HighlightGroupConfig> = Vec::new();
    // 1) 先按默认 12 组顺序输出（用已保存颜色/tags 覆盖），保证稳定优先级与索引
    for d in defaults {
        let g = match saved.get(&d.id) {
            Some(s) => HighlightGroupConfig {
                id: d.id.clone(),
                label: d.label.clone(),
                tags: if s.tags.is_empty() {
                    d.tags.clone()
                } else {
                    s.tags.clone()
                },
                light: s.light.clone(),
                dark: s.dark.clone(),
            },
            None => d,
        };
        seen.insert(g.id.clone());
        latex.push(g);
    }
    // 2) 再追加默认里没有的「额外分组」（来自主题预设，如更多 lezer 标签）
    for s in saved.values() {
        if seen.contains(&s.id) {
            continue;
        }
        latex.push(HighlightGroupConfig {
            id: s.id.clone(),
            label: s.label.clone(),
            tags: s.tags.clone(),
            light: s.light.clone(),
            dark: s.dark.clone(),
        });
    }
    HighlightConfig { latex }
}

/// M1-22：终端配置归一化（字体任意：去空白、空=跟随编辑器；数值钳制；枚举白名单）
fn normalize_terminal(mut t: TerminalConfig) -> TerminalConfig {
    t.font_family = t.font_family.trim().to_string();
    if !(TERM_FONT_SIZE_MIN..=TERM_FONT_SIZE_MAX).contains(&t.font_size) {
        t.font_size = TERM_FONT_SIZE_DEFAULT;
    }
    if !TERM_CURSOR_STYLES.contains(&t.cursor_style.as_str()) {
        t.cursor_style = "block".to_string();
    }
    t.scrollback = t.scrollback.clamp(TERM_SCROLLBACK_MIN, TERM_SCROLLBACK_MAX);
    if !TERM_CWD_MODES.contains(&t.default_cwd.as_str()) {
        t.default_cwd = "project".to_string();
    }
    t
}

/// 越界/非法值归一化（读盘与写盘统一走此入口）
pub fn normalize(mut cfg: AppConfig) -> AppConfig {
    // M1-22：字体族取消白名单——任意字体往返保留；仅去空白，空回退默认
    cfg.editor.font_family = cfg.editor.font_family.trim().to_string();
    if cfg.editor.font_family.is_empty() {
        cfg.editor.font_family = DEFAULT_FONT_FAMILY.to_string();
    }
    // M0-14a 用户追加：字号改为 8–32 连续范围（Ctrl+滚轮缩放），越界回退默认
    if cfg.editor.font_size < FONT_SIZE_MIN || cfg.editor.font_size > FONT_SIZE_MAX {
        cfg.editor.font_size = 13;
    }
    if !AUTOSAVE_INTERVALS.contains(&cfg.autosave.interval_seconds) {
        cfg.autosave.interval_seconds = 30;
    }
    if !PDF_ZOOMS.contains(&cfg.pdf.default_zoom.as_str()) {
        cfg.pdf.default_zoom = "fit-width".to_string();
    }
    // M1-2b：亮暗模式白名单（"auto"=跟随系统；非法值回退 light，避免前端 data-mode 落空）
    if !THEMES.contains(&cfg.general.theme.as_str()) {
        cfg.general.theme = "light".to_string();
    }
    // N1：风格 ID 只做格式校验，不做白名单——合法性由前端 ThemeRegistry 判定，
    // 这样导入第三方主题无需改 Rust。id 正则：^[a-z0-9][a-z0-9-]{1,31}$
    let sid = cfg.general.style_theme.trim();
    let valid_style_id = sid.len() >= 2
        && sid.len() <= 32
        && sid.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || (i > 0 && b == b'-')
        });
    cfg.general.style_theme = if valid_style_id {
        sid.to_string()
    } else {
        DEFAULT_STYLE_THEME.to_string()
    };
    // M0-13c：会话标签页归一化（去空白/去重/截断；active_file 必须在列表内）
    cfg.session = normalize_session(cfg.session);
    // M1-10：公式配置归一化（收藏去重/截断；自定义校验/去重/截断）
    cfg.formula = normalize_formula(cfg.formula);
    // M1-8：表格配置归一化（线型/转义白名单；位置字符集；行列上限）
    cfg.table = normalize_table(cfg.table);
    // M1-15a：最近项目注册表归一化（去重/截断/排序）
    cfg.recent_projects = normalize_recent(cfg.recent_projects);
    // M1-3：编译引擎白名单 + 流程步骤归一化（非法引擎回退 auto，保持「跟随项目」行为）
    if !BUILD_ENGINES.contains(&cfg.build.engine.as_str()) {
        cfg.build.engine = "auto".to_string();
    }
    cfg.build.steps = normalize_build_steps(cfg.build.steps);
    // 编译流程编排（Tool/Recipe）归一化
    cfg.build = normalize_build_recipes(cfg.build);
    // M1-18：实时预览防抖延迟钳制（手改配置/旧值越界兜底）
    cfg.build.live_preview_delay_ms = cfg
        .build
        .live_preview_delay_ms
        .clamp(LIVE_PREVIEW_DELAY_MIN, LIVE_PREVIEW_DELAY_MAX);
    // M0-13：布局钳制（与前端拖拽范围一致）
    if cfg.layout.sidebar_width < SIDEBAR_MIN {
        cfg.layout.sidebar_width = SIDEBAR_MIN;
    }
    if cfg.layout.sidebar_width > SIDEBAR_MAX {
        cfg.layout.sidebar_width = SIDEBAR_MAX;
    }
    if !(PREVIEW_RATIO_MIN..=PREVIEW_RATIO_MAX).contains(&cfg.layout.preview_ratio) {
        cfg.layout.preview_ratio = 0.5;
    }
    if cfg.layout.pv_side_width < PV_SIDE_MIN || cfg.layout.pv_side_width > PV_SIDE_MAX {
        cfg.layout.pv_side_width = PV_SIDE_DEFAULT;
    }
    // M1-16：日志面板高度钳制（拖拽已限幅，此处兜底手改配置）
    cfg.layout.log_height = cfg.layout.log_height.clamp(LOG_H_MIN, LOG_H_MAX);
    // M1-28/M1-40：大纲区与构建文件面板高度钳制（与前端 outlineLayout.ts 的 clamp 口径一致）
    cfg.layout.outline_height = cfg.layout.outline_height.clamp(OUTLINE_H_MIN, OUTLINE_H_MAX);
    cfg.layout.build_files_height = cfg
        .layout
        .build_files_height
        .clamp(BUILD_FILES_H_MIN, BUILD_FILES_H_MAX);
    // M1-17：LaTeX 语法高亮配色归一化（以默认 12 组为蓝本，覆盖已保存颜色）
    cfg.highlight = normalize_highlight(cfg.highlight);
    // M1-22：终端配置归一化（字号/回滚钳制；光标样式与工作目录白名单）
    cfg.terminal = normalize_terminal(cfg.terminal);
    // Zotero 联动 · P0：端口/枚举/样式 id/轮询间隔归一化
    cfg.zotero = normalize_zotero(cfg.zotero);
    // M0-15a：tex 代装记录归一化（先去空白再校验 distro 白名单）
    // distro 非法 → 清空；distro 为 null 允许保留目录（「手动指定引擎目录」场景）
    cfg.tex.distro = clean_opt_str(cfg.tex.distro);
    cfg.tex.install_dir = clean_opt_str(cfg.tex.install_dir);
    cfg.tex.engine_bin_dir = clean_opt_str(cfg.tex.engine_bin_dir);
    cfg.perl.install_dir = clean_opt_str(cfg.perl.install_dir);
    if cfg
        .tex
        .distro
        .as_deref()
        .map_or(false, |d| !TEX_DISTROS.contains(&d))
    {
        cfg.tex.distro = None;
        cfg.tex.install_dir = None;
        cfg.tex.engine_bin_dir = None;
    }
    cfg.schema_version = 1;
    cfg
}

/// Option<String> 去空白：空/全空白 → None
fn clean_opt_str(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
}

/// 配置文件绝对路径（config_dir/Zetla/config.json）
pub fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .config_dir()
        .map_err(|e| format!("解析配置目录失败: {}", e))?
        .join(CONFIG_DIR_NAME);
    Ok(dir.join(CONFIG_FILE_NAME))
}

/// 返回当前平台实际使用的应用配置文件路径，供设置界面展示。
#[tauri::command]
pub fn get_app_config_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(config_path(&app)?.to_string_lossy().into_owned())
}

/// 读配置：文件缺失 / 读取失败 / JSON 损坏 → 默认值（不自动回写，避免误覆盖用户手工编辑）
pub fn read_config(path: &std::path::Path) -> AppConfig {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return normalize(AppConfig::default()),
    };
    match serde_json::from_str::<AppConfig>(&text) {
        Ok(cfg) => normalize(cfg),
        Err(_) => normalize(AppConfig::default()),
    }
}

/// 写配置：建目录 + 先写临时文件再替换（Windows 下 rename 目标存在需先移除）
pub fn write_config(path: &std::path::Path, cfg: &AppConfig) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败: {}", e))?;
    }
    let json = serde_json::to_string_pretty(&normalize(cfg.clone()))
        .map_err(|e| format!("序列化配置失败: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &json).map_err(|e| format!("写入配置失败: {}", e))?;
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| format!("替换配置失败: {}", e))?;
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("替换配置失败: {}", e))?;
    Ok(())
}

/// 读应用配置（前端启动时调用；缺失/损坏回退默认）
#[tauri::command]
pub fn load_app_config(app: tauri::AppHandle) -> Result<AppConfig, String> {
    let path = config_path(&app)?;
    Ok(read_config(&path))
}

/// 保存应用配置（设置页「保存设置」调用；整对象写入）
#[tauri::command]
pub fn save_app_config(app: tauri::AppHandle, config: AppConfig) -> Result<(), String> {
    let path = config_path(&app)?;
    write_config(&path, &config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join("zetla-config-tests")
            .join(format!("{}-{}-{}", tag, std::process::id(), uuid_like()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 毫秒级时间戳 + 计数器，避免并行测试目录冲突
    fn uuid_like() -> String {
        use std::sync::atomic::{AtomicU32, Ordering};
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst);
        format!(
            "{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
            n
        )
    }

    #[test]
    fn read_missing_file_returns_defaults() {
        let p = tmp_dir("missing").join(CONFIG_FILE_NAME);
        let cfg = read_config(&p);
        assert_eq!(cfg, normalize(AppConfig::default()));
    }

    #[test]
    fn read_corrupt_json_returns_defaults() {
        let p = tmp_dir("corrupt").join(CONFIG_FILE_NAME);
        std::fs::write(&p, "{ not valid json ]").unwrap();
        let cfg = read_config(&p);
        assert_eq!(cfg, normalize(AppConfig::default()));
    }

    #[test]
    fn write_then_read_roundtrip() {
        let p = tmp_dir("roundtrip").join(CONFIG_FILE_NAME);
        let mut cfg = AppConfig::default();
        cfg.editor.font_size = 16;
        cfg.editor.font_size = 15; // 滚轮产生的非预设值也应往返保留
        cfg.editor.font_family = "Cascadia Mono".to_string();
        cfg.editor.line_wrapping = false;
        cfg.editor.mouse_wheel_zoom = false;
        cfg.editor.minimap = false;
        cfg.editor.bracket_matching = false;
        cfg.editor.fold_gutter = false;
        cfg.autosave.enabled = false;
        cfg.autosave.interval_seconds = 60;
        cfg.build.save_before_compile = false;
        cfg.build.compile_on_save = true;
        cfg.build.clean_aux_after_compile = true;
        cfg.pdf.default_zoom = "125".to_string();
        cfg.window = WindowConfig {
            width: Some(1440),
            height: Some(1080),
            x: Some(-1920),
            y: Some(24),
            maximized: true,
        };
        cfg.session.last_project = Some("E:\\Project\\ZetlaDocs".to_string());
        cfg.layout.sidebar_visible = false;
        cfg.layout.sidebar_width = 320;
        cfg.layout.preview_visible = false;
        cfg.layout.preview_ratio = 0.42;
        cfg.layout.pv_side_width = 200;
        cfg.layout.log_height = 320;
        cfg.general.restore_last_project = false;
        cfg.general.remember_window = false;
        cfg.general.restore_layout = false;
        cfg.general.theme = "dark".to_string();
        cfg.tex.distro = Some("texlive".to_string());
        cfg.tex.install_dir = Some("C:\\Users\\u\\AppData\\Local\\Zetla\\tex\\texlive".to_string());
        cfg.tex.engine_bin_dir =
            Some("C:\\Users\\u\\AppData\\Local\\Zetla\\tex\\texlive\\bin\\windows".to_string());
        cfg.perl.install_dir = Some("D:\\Zetla\\perl\\strawberry".to_string());
        // M1-1：模块开关往返保留（含 false 显式停用）
        cfg.modules.insert("symbol".to_string(), true);
        cfg.modules.insert("demo".to_string(), false);
        write_config(&p, &cfg).unwrap();
        assert_eq!(read_config(&p), cfg);
        // 不留临时文件
        assert!(!p.with_extension("json.tmp").exists());
    }

    #[test]
    fn camel_case_keys() {
        let text = serde_json::to_string(&AppConfig::default()).unwrap();
        assert!(text.contains("schemaVersion"));
        assert!(text.contains("fontFamily"));
        assert!(text.contains("fontSize"));
        assert!(text.contains("lineWrapping"));
        assert!(text.contains("mouseWheelZoom"));
        assert!(text.contains("minimap"));
        assert!(text.contains("bracketMatching"));
        assert!(text.contains("foldGutter"));
        assert!(text.contains("intervalSeconds"));
        assert!(text.contains("pauseWhileCompiling"));
        assert!(text.contains("saveBeforeCompile"));
        assert!(text.contains("compileOnSave"));
        // M1-18 字段
        assert!(text.contains("livePreview"));
        assert!(text.contains("livePreviewDelayMs"));
        assert!(text.contains("defaultZoom"));
        // M0-13 字段
        assert!(text.contains("lastProject"));
        assert!(text.contains("sidebarWidth"));
        assert!(text.contains("previewRatio"));
        assert!(text.contains("pvSideWidth"));
        // M1-16 字段
        assert!(text.contains("logHeight"));
        assert!(text.contains("restoreLastProject"));
        assert!(text.contains("rememberWindow"));
        assert!(text.contains("restoreLayout"));
        // M0-15a 字段
        assert!(text.contains("installDir"));
        assert!(text.contains("engineBinDir"));
        // M0-15b 字段
        assert!(text.contains("perl"));
        // M1-1 字段
        assert!(text.contains("modules"));
        // M1-2 字段
        assert!(text.contains("theme"));
        // M1-3 字段（精确到值，避免与 tex.engineBinDir 混淆）
        assert!(text.contains("\"engine\":\"auto\""));
        assert!(text.contains("\"steps\":[]"));
        // M1-8 字段（表格模块）
        assert!(text.contains("\"table\""));
        assert!(text.contains("\"labelPrefix\":\"tab:\""));
        assert!(text.contains("\"headerRow\":true"));
        assert!(text.contains("\"maxRows\":100"));
        assert!(text.contains("\"style\":\"booktabs\""));
        // snake_case 不应出现
        assert!(!text.contains("font_family"));
        assert!(!text.contains("interval_seconds"));
        assert!(!text.contains("last_project"));
        assert!(!text.contains("label_prefix"));
        assert!(!text.contains("header_row"));
    }

    #[test]
    fn normalize_table_clamps_invalid_values() {
        let mut t = TableConfig {
            style: "fancy".to_string(),
            numbered: false,
            placement: " htbp ".to_string(),
            label_prefix: "tab:".to_string(),
            escape: "raw".to_string(),
            header_row: false,
            max_rows: 9999,
            max_cols: 0,
        };
        t = normalize_table(t);
        assert_eq!(t.style, "booktabs");
        assert_eq!(t.escape, "smart");
        assert_eq!(t.placement, "htbp"); // 去空白后合法
        assert_eq!(t.max_rows, 100);
        assert_eq!(t.max_cols, 1);

        let mut bad = TableConfig::default();
        bad.placement = "htbp; rm -rf".to_string();
        assert_eq!(normalize_table(bad).placement, "htbp");
        assert_eq!(normalize_table(TableConfig::default()).placement, "htbp");
    }

    #[test]
    fn build_engine_steps_default_and_roundtrip() {
        // M1-3：旧配置缺 engine/steps → auto/[]（保持「跟随项目 + latexmk 自动」行为）
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "general": { "restoreLastProject": true }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.build.engine, "auto");
        assert!(parsed.build.steps.is_empty());

        // 显式值往返保留（传统参考文献四步流程）
        let mut cfg = AppConfig::default();
        cfg.build.engine = "pdflatex".to_string();
        cfg.build.steps = vec![
            "latex".to_string(),
            "bibtex".to_string(),
            "latex".to_string(),
            "latex".to_string(),
        ];
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(text.contains("\"engine\":\"pdflatex\""));
        assert!(text.contains("\"steps\":[\"latex\",\"bibtex\",\"latex\",\"latex\"]"));
        let back = serde_json::from_str::<AppConfig>(&text).unwrap();
        assert_eq!(back.build.engine, "pdflatex");
        assert_eq!(back.build.steps, cfg.build.steps);

        // 归一化：非法引擎 → auto；非法/超限步骤被剔除
        let mut bad = AppConfig::default();
        bad.build.engine = "tectonic".to_string();
        bad.build.steps = vec![
            "latex".to_string(),
            "makeindex".to_string(),
            "latex".to_string(),
        ];
        let norm = normalize(bad);
        assert_eq!(norm.build.engine, "auto");
        assert_eq!(norm.build.steps, vec!["latex".to_string(), "latex".to_string()]);
    }

    #[test]
    fn normalize_build_steps_filters_and_caps() {
        // 白名单过滤
        assert_eq!(
            normalize_build_steps(vec!["latex".into(), "bibtex".into(), "biber".into()]),
            vec!["latex", "bibtex", "biber"]
        );
        // 空序列 = 自动
        assert!(normalize_build_steps(Vec::new()).is_empty());
        // 超上限截断（10 个 latex → 8 个）
        let many: Vec<String> = (0..10).map(|_| "latex".to_string()).collect();
        assert_eq!(normalize_build_steps(many).len(), MAX_STEPS);
    }

    #[test]
    fn normalize_build_recipes_cleans_and_dedupes() {
        // 工具：去空 name/command、按 name 去重（保留首个）
        let mut b = BuildConfig::default();
        b.tools = vec![
            ToolDef { name: "x".into(), command: "xelatex".into(), ..Default::default() },
            ToolDef { name: "".into(), command: "bad".into(), ..Default::default() },
            ToolDef { name: "x".into(), command: "dup".into(), ..Default::default() },
        ];
        // 流程：去空 name；步骤剔空 tool 名与空字符串步
        b.recipes = vec![
            RecipeDef {
                name: "r1".into(),
                tools: vec![
                    RecipeStep::Named("x".into()),
                    RecipeStep::Named("".into()),
                    RecipeStep::Detailed(RecipeStepDetailed { tool: "".into(), when: None }),
                    RecipeStep::Named("y".into()),
                ],
                repeat: None,
                fallback: None,
            },
            RecipeDef { name: "".into(), tools: vec![], repeat: None, fallback: None },
        ];
        let n = normalize_build_recipes(b);
        assert_eq!(n.tools.len(), 1);
        assert_eq!(n.tools[0].name, "x");
        assert_eq!(n.recipes.len(), 1);
        assert_eq!(n.recipes[0].name, "r1");
        // 空 tool 名与空字符串步被剔；仅 "x" 与 "y" 保留
        assert_eq!(n.recipes[0].tools.len(), 2);
    }

    #[test]
    fn theme_default_light_and_roundtrip() {
        // M1-2：缺 theme 字段 → light；显式 dark 往返保留
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "general": { "restoreLastProject": true }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.general.theme, "light");

        let mut cfg = AppConfig::default();
        cfg.general.theme = "dark".to_string();
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(text.contains("\"theme\":\"dark\""));
        assert_eq!(
            serde_json::from_str::<AppConfig>(&text).unwrap().general.theme,
            "dark"
        );
    }

    #[test]
    fn theme_auto_roundtrip_and_invalid_falls_back_light() {
        // M1-2b："auto"（跟随系统）往返保留；非法值归一化为 light
        let mut cfg = AppConfig::default();
        cfg.general.theme = "auto".to_string();
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(text.contains("\"theme\":\"auto\""));
        assert_eq!(
            serde_json::from_str::<AppConfig>(&text).unwrap().general.theme,
            "auto"
        );

        let mut bad = AppConfig::default();
        bad.general.theme = "blue".to_string();
        assert_eq!(normalize(bad).general.theme, "light");
    }

    #[test]
    fn style_theme_default_validate_and_no_whitelist() {
        // N1：旧配置缺 styleTheme → zetla；camelCase 往返；非法/空 id 回退；
        // THEMES 只管亮暗模式，不含风格 ID（新增主题不改 Rust）
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "general": { "restoreLastProject": true }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.general.style_theme, DEFAULT_STYLE_THEME);

        let mut cfg = AppConfig::default();
        cfg.general.style_theme = "editorial".to_string();
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(text.contains("\"styleTheme\":\"editorial\""));
        assert_eq!(
            serde_json::from_str::<AppConfig>(&text).unwrap().general.style_theme,
            "editorial"
        );
        // 合法自定义 id 不被 Rust 白名单拒绝
        assert_eq!(normalize(cfg).general.style_theme, "editorial");
        let long_id = "x".repeat(33);
        for bad in ["", " ", "Z", "a", "bad_id", "-lead", "../x", long_id.as_str()] {
            let mut b = AppConfig::default();
            b.general.style_theme = bad.to_string();
            assert_eq!(normalize(b).general.style_theme, DEFAULT_STYLE_THEME);
        }
        assert!(!THEMES.contains(&"zetla"));
        assert!(!THEMES.contains(&"editorial"));
    }

    #[test]
    fn session_open_files_roundtrip_and_normalize() {
        // M0-13c：open_files/active_file 往返保留；旧配置缺字段 → 空
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "session": {
                "lastProject": "D:/proj",
                "openFiles": ["D:/proj/main.tex", "D:/proj/chap/intro.tex"],
                "activeFile": "D:/proj/chap/intro.tex"
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.session.open_files.len(), 2);
        assert_eq!(
            parsed.session.active_file.as_deref(),
            Some("D:/proj/chap/intro.tex")
        );
        // camelCase 键名往返
        let text = serde_json::to_string(&parsed).unwrap();
        assert!(text.contains("\"openFiles\""));
        assert!(text.contains("\"activeFile\""));

        // 归一化：去空白项/去重/截断；active_file 不在列表内 → None
        let mut cfg = AppConfig::default();
        cfg.session.open_files = vec![
            "  ".into(),
            "D:/a.tex".into(),
            "D:/a.tex".into(),
            "D:/b.tex".into(),
        ];
        cfg.session.active_file = Some("D:/ghost.tex".into());
        let got = normalize(cfg);
        assert_eq!(got.session.open_files, vec!["D:/a.tex", "D:/b.tex"]);
        assert_eq!(got.session.active_file, None);

        let mut many = AppConfig::default();
        many.session.open_files = (0..60).map(|i| format!("D:/f{i}.tex")).collect();
        many.session.active_file = Some("D:/f59.tex".into());
        let got = normalize(many);
        assert_eq!(got.session.open_files.len(), MAX_OPEN_FILES);
        assert_eq!(got.session.active_file, None); // 被截断掉
    }

    #[test]
    fn project_sessions_normalize_dedup_and_cap() {
        // M1-15i：旧配置缺 projectSessions → serde default 空；camelCase 往返
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "session": {
                "lastProject": "D:/proj",
                "openFiles": [],
                "activeFile": null,
                "projectSessions": [
                    {
                        "project": "D:/proj",
                        "openFiles": ["D:/proj/main.tex", "D:/proj/intro.tex"],
                        "activeFile": "D:/proj/intro.tex"
                    }
                ]
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.session.project_sessions.len(), 1);
        assert_eq!(parsed.session.project_sessions[0].project, "D:/proj");
        let text = serde_json::to_string(&parsed).unwrap();
        assert!(text.contains("\"projectSessions\""));

        // 归一化：空 project 丢弃；open_files 去空白去重截断；active_file 不在列表内 → None
        let mut cfg = AppConfig::default();
        cfg.session.project_sessions = vec![
            ProjectSession {
                project: "  ".into(),
                open_files: vec!["D:/x.tex".into()],
                active_file: None,
            },
            ProjectSession {
                project: "D:/p1".into(),
                open_files: vec![" ".into(), "D:/a.tex".into(), "D:/a.tex".into()],
                active_file: Some("D:/ghost.tex".into()),
            },
            ProjectSession {
                project: "D:/p2".into(),
                open_files: vec!["D:/b.tex".into()],
                active_file: Some("D:/b.tex".into()),
            },
        ];
        let got = normalize(cfg);
        assert_eq!(got.session.project_sessions.len(), 2);
        assert_eq!(got.session.project_sessions[0].project, "D:/p1");
        assert_eq!(got.session.project_sessions[0].open_files, vec!["D:/a.tex"]);
        assert_eq!(got.session.project_sessions[0].active_file, None);
        assert_eq!(got.session.project_sessions[1].active_file.as_deref(), Some("D:/b.tex"));

        // upsert：同 project 再写 → 旧条目被替换（顺序 = 最近使用）
        let mut cfg = AppConfig::default();
        cfg.session.project_sessions = vec![
            ProjectSession { project: "D:/p1".into(), open_files: vec!["D:/old.tex".into()], active_file: None },
            ProjectSession { project: "D:/p1".into(), open_files: vec!["D:/new.tex".into()], active_file: None },
            ProjectSession { project: "D:/p2".into(), open_files: vec!["D:/b.tex".into()], active_file: None },
        ];
        let got = normalize(cfg);
        assert_eq!(got.session.project_sessions.len(), 2);
        // upsert 语义：p1 的旧条目被新条目替换（原地保序），p2 最后写入排在尾部
        assert_eq!(got.session.project_sessions[0].project, "D:/p1");
        assert_eq!(got.session.project_sessions[0].open_files, vec!["D:/new.tex"]);
        assert_eq!(got.session.project_sessions[1].project, "D:/p2");

        // 超上限：保留最近的 MAX_PROJECT_SESSIONS 条
        let mut cfg = AppConfig::default();
        cfg.session.project_sessions = (0..30)
            .map(|i| ProjectSession {
                project: format!("D:/p{i}"),
                open_files: vec![],
                active_file: None,
            })
            .collect();
        let got = normalize(cfg);
        assert_eq!(got.session.project_sessions.len(), MAX_PROJECT_SESSIONS);
        assert_eq!(got.session.project_sessions[0].project, format!("D:/p{}", 30 - MAX_PROJECT_SESSIONS));
        assert_eq!(got.session.project_sessions.last().unwrap().project, "D:/p29");
    }

    #[test]
    fn modules_default_empty_and_partial_ok() {
        // M1-1：旧配置缺 modules → serde default 空 map，不报错
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert!(parsed.modules.is_empty());

        // 部分覆盖只影响写入的键；归一化不清洗未知模块 id（前端注册表是权威）
        let raw = json!({ "modules": { "symbol": true } });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.modules.get("symbol"), Some(&true));
        assert_eq!(normalize(parsed).modules.get("symbol"), Some(&true));
    }

    #[test]
    fn font_size_range() {
        // M0-14a 用户追加：8–32 连续范围；边界保留，越界回退 13
        for n in [8u32, 10, 15, 24, 32] {
            let raw = json!({
                "schemaVersion": 1,
                "editor": { "fontFamily": "IBM Plex Mono", "fontSize": n, "lineWrapping": true, "mouseWheelZoom": true }
            });
            let parsed: AppConfig = serde_json::from_value(raw).unwrap();
            assert_eq!(normalize(parsed).editor.font_size, n);
        }
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 7, "lineWrapping": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(normalize(parsed).editor.font_size, 13);
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 33, "lineWrapping": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(normalize(parsed).editor.font_size, 13);
        // 旧配置缺 mouseWheelZoom → serde default = true
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert!(normalize(parsed).editor.mouse_wheel_zoom);
        // M1-31：旧配置缺 minimap / bracketMatching / foldGutter → serde default = true
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let editor = normalize(parsed).editor;
        assert!(editor.minimap);
        assert!(editor.bracket_matching);
        assert!(editor.fold_gutter);
    }

    #[test]
    fn tex_config_normalize() {
        // M0-15a：distro 白名单外 → 整条清空；空白 → None
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "tex": {
                "distro": "tinytex",
                "installDir": "C:\\tex\\mi",
                "engineBinDir": "C:\\tex\\mi\\bin"
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let got = normalize(parsed);
        assert_eq!(got.tex, crate::commands::config::TexConfig::default());

        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "tex": {
                "distro": "  texlive  ",
                "installDir": "  ",
                "engineBinDir": "C:\\tex\\tl\\bin\\windows"
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let got = normalize(parsed);
        assert_eq!(got.tex.distro.as_deref(), Some("texlive"));
        assert_eq!(got.tex.install_dir, None);
        assert_eq!(
            got.tex.engine_bin_dir.as_deref(),
            Some("C:\\tex\\tl\\bin\\windows")
        );

        // distro=null 但手动指定了引擎目录 → 目录保留（引导面板「手动指定引擎目录」）
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "tex": { "engineBinDir": "C:\\tex\\tl\\bin\\windows" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let got = normalize(parsed);
        assert_eq!(got.tex.distro, None);
        assert_eq!(got.tex.install_dir, None);
        assert_eq!(
            got.tex.engine_bin_dir.as_deref(),
            Some("C:\\tex\\tl\\bin\\windows")
        );
    }

    #[test]
    fn perl_config_normalize() {
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "perl": { "installDir": "  D:\\Zetla\\perl  " }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(
            normalize(parsed).perl.install_dir.as_deref(),
            Some("D:\\Zetla\\perl")
        );

        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" },
            "perl": { "installDir": "  " }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(normalize(parsed).perl.install_dir, None);
    }

    #[test]
    fn normalizes_out_of_range_values() {
        let raw = json!({
            "schemaVersion": 9,
            "editor": { "fontFamily": "Comic Sans", "fontSize": 99, "lineWrapping": true },
            "autosave": { "enabled": true, "intervalSeconds": 42, "pauseWhileCompiling": false },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "999" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let got = normalize(parsed);
        // M1-22：字体族取消白名单，任意字体名往返保留（仅去空白）
        assert_eq!(got.editor.font_family, "Comic Sans");
        assert_eq!(got.editor.font_size, 13);
        assert_eq!(got.autosave.interval_seconds, 30);
        assert_eq!(got.pdf.default_zoom, "fit-width");
        assert_eq!(got.schema_version, 1);
    }

    #[test]
    fn normalizes_terminal_config() {
        // M1-22：终端配置——字号/回滚钳制、光标样式与工作目录白名单、字体去空白
        let raw = json!({
            "schemaVersion": 1,
            "terminal": {
                "fontFamily": "  Fira Code  ",
                "fontSize": 99,
                "cursorStyle": "wavy",
                "cursorBlink": false,
                "scrollback": 1,
                "copyOnSelect": true,
                "rightClickPaste": false,
                "defaultCwd": "nowhere"
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let t = normalize(parsed).terminal;
        assert_eq!(t.font_family, "Fira Code");
        assert_eq!(t.font_size, TERM_FONT_SIZE_DEFAULT);
        assert_eq!(t.cursor_style, "block");
        assert!(!t.cursor_blink);
        assert_eq!(t.scrollback, TERM_SCROLLBACK_MIN);
        assert!(t.copy_on_select);
        assert!(!t.right_click_paste);
        assert_eq!(t.default_cwd, "project");

        // 空字体 = 跟随编辑器（保留空串语义）；非法回滚上限钳到 50000
        let raw2 = json!({ "schemaVersion": 1, "terminal": { "fontFamily": "  ", "scrollback": 999999 } });
        let t2 = normalize(serde_json::from_value::<AppConfig>(raw2).unwrap()).terminal;
        assert_eq!(t2.font_family, "");
        assert_eq!(t2.scrollback, TERM_SCROLLBACK_MAX);
    }

    #[test]
    fn pv_side_width_default_and_clamp() {
        // 旧配置缺字段 → 用 Default（132），不报错
        let raw = json!({
            "layout": {
                "sidebarVisible": true,
                "sidebarWidth": 258,
                "previewVisible": true,
                "previewRatio": 0.5
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.layout.pv_side_width, PV_SIDE_DEFAULT);

        // 越界 → 回退默认；合法值保留
        for (input, expect) in [
            (PV_SIDE_MIN - 1, PV_SIDE_DEFAULT),
            (PV_SIDE_MIN, PV_SIDE_MIN),
            (200, 200),
            (PV_SIDE_MAX, PV_SIDE_MAX),
            (PV_SIDE_MAX + 1, PV_SIDE_DEFAULT),
        ] {
            let mut cfg = AppConfig::default();
            cfg.layout.pv_side_width = input;
            assert_eq!(normalize(cfg).layout.pv_side_width, expect, "input={input}");
        }
    }

    #[test]
    fn outline_layout_default_and_clamp() {
        // 旧配置缺字段 → serde default（展开 / 180），不报错
        let raw = json!({
            "layout": {
                "sidebarVisible": true,
                "sidebarWidth": 258,
                "previewVisible": true,
                "previewRatio": 0.5
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert!(parsed.layout.outline_expanded);
        assert_eq!(parsed.layout.outline_height, OUTLINE_H_DEFAULT);
        assert!(!parsed.layout.show_hidden_files, "隐藏文件默认关");
        assert!(!parsed.layout.build_files_expanded, "构建文件面板默认折叠");
        assert_eq!(parsed.layout.build_files_height, BUILD_FILES_H_DEFAULT, "构建面板高度默认 152");

        // camelCase 键名往返：整对象回写时前端新字段必须保留（否则重启丢失）
        let text = serde_json::to_string(&parsed).unwrap();
        assert!(text.contains("\"outlineExpanded\""));
        assert!(text.contains("\"outlineHeight\""));
        assert!(text.contains("\"showHiddenFiles\""));
        assert!(text.contains("\"buildFilesExpanded\""));
        assert!(text.contains("\"buildFilesHeight\""));

        // 越界 → 钳制；合法值保留
        for (input, expect) in [
            (OUTLINE_H_MIN - 1, OUTLINE_H_MIN),
            (OUTLINE_H_MIN, OUTLINE_H_MIN),
            (250, 250),
            (OUTLINE_H_MAX, OUTLINE_H_MAX),
            (OUTLINE_H_MAX + 1, OUTLINE_H_MAX),
        ] {
            let mut cfg = AppConfig::default();
            cfg.layout.outline_height = input;
            cfg.layout.build_files_height = input;
            let out = normalize(cfg);
            assert_eq!(out.layout.outline_height, expect, "input={input}");
            assert_eq!(out.layout.build_files_height, expect, "input={input}");
            assert!(out.layout.outline_expanded, "折叠态未被 normalize 改动");
            assert!(!out.layout.show_hidden_files, "显示隐藏文件开关未被 normalize 改动");
            assert!(!out.layout.build_files_expanded, "构建文件折叠态未被 normalize 改动");
        }

        let mut on = AppConfig::default();
        on.layout.show_hidden_files = true;
        on.layout.build_files_expanded = true;
        on.layout.build_files_height = 250;
        let kept = normalize(on);
        assert!(kept.layout.show_hidden_files, "开启态整对象回写不丢");
        assert!(kept.layout.build_files_expanded, "构建文件展开态整对象回写不丢");
        assert_eq!(kept.layout.build_files_height, 250, "高度整对象回写不丢");
    }

    #[test]
    fn formula_default_and_normalize() {
        // 缺 formula 字段 → serde default（空收藏/空自定义/编号关/行内关）
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert!(parsed.formula.favorites.is_empty());
        assert!(parsed.formula.custom.is_empty());
        assert!(!parsed.formula.numbered);
        assert!(!parsed.formula.inline);

        // camelCase 键名往返
        let text = serde_json::to_string(&parsed).unwrap();
        assert!(text.contains("\"formula\""));
        assert!(text.contains("\"favorites\""));
        assert!(text.contains("\"custom\""));
        assert!(text.contains("\"numbered\""));
        assert!(text.contains("\"inline\""));

        // 归一化：favorites 去空白/去重/截断；custom 必填校验 + 按 id 去重/截断
        let mut cfg = AppConfig::default();
        cfg.formula.favorites = vec![
            "fr-a".into(),
            "  ".into(),
            "fr-a".into(),
            "fr-b".into(),
        ];
        cfg.formula.custom = vec![
            // 必填缺失应被丢弃
            FormulaDef {
                id: "".into(),
                name: "坏".into(),
                latex: "x".into(),
                category: "c".into(),
                ..Default::default()
            },
            // 正常条目：空白应被 trim
            FormulaDef {
                id: "c1".into(),
                name: "  A  ".into(),
                latex: " \\alpha ".into(),
                category: "  trig  ".into(),
                glyph: Some("  α  ".into()),
                ..Default::default()
            },
            // 同 id 后者覆盖前者
            FormulaDef {
                id: "c1".into(),
                name: "B".into(),
                latex: "y".into(),
                category: "c".into(),
                ..Default::default()
            },
            // 另一条目：单独验证 trim
            FormulaDef {
                id: "c2".into(),
                name: "  D  ".into(),
                latex: " z ".into(),
                category: "  k  ".into(),
                ..Default::default()
            },
        ];
        let got = normalize_formula(cfg.formula);
        assert_eq!(got.favorites, vec!["fr-a".to_string(), "fr-b".to_string()]);
        // c1 出现两次 → 去重保留后者（B）；c2 正常；空 id 条目被丢弃
        assert_eq!(got.custom.len(), 2);
        let by_id: std::collections::HashMap<&str, &FormulaDef> =
            got.custom.iter().map(|d| (d.id.as_str(), d)).collect();
        let c1 = by_id.get("c1").unwrap();
        assert_eq!(c1.name, "B"); // 后者覆盖前者
        assert_eq!(c1.latex, "y");
        assert_eq!(c1.category, "c");
        assert_eq!(c1.glyph, None); // 后者无 glyph
        let c2 = by_id.get("c2").unwrap();
        assert_eq!(c2.name, "D"); // 空白被 trim
        assert_eq!(c2.latex, "z");
        assert_eq!(c2.category, "k");
    }

    #[test]
    fn recent_projects_normalize_dedup_sort_cap() {
        // 空 → 空
        assert!(normalize_recent(Vec::new()).is_empty());

        // 清洗：name 空白回退目录名；空 path 丢弃；去重保留最后出现者
        let raw = vec![
            ProjectEntry {
                path: "  D:/a  ".into(),
                name: "  ".into(),
                template_id: Some("  t1  ".into()),
                pinned: false,
                archived: false,
                last_opened: Some(" 2026-01-01T00:00:00Z  ".into()),
            },
            ProjectEntry {
                path: "D:/a".into(), // 与上面去重（path 去空白后相同）
                name: "A2".into(),
                template_id: None,
                pinned: true,
                archived: false,
                last_opened: Some("2026-03-01T00:00:00Z".into()),
            },
            ProjectEntry {
                path: "D:/b".into(),
                name: "B".into(),
                template_id: None,
                pinned: false,
                archived: true, // 归档应在后
                last_opened: None,
            },
            ProjectEntry {
                path: "".into(), // 空 path → 丢弃
                name: "ghost".into(),
                template_id: None,
                pinned: true,
                archived: false,
                last_opened: None,
            },
        ];
        let got = normalize_recent(raw);
        // 去重后 D:/a 仅一条（保留「最后出现者」→ A2；template_id 随后者为 None）
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].path, "D:/a");
        assert_eq!(got[0].name, "A2");
        assert_eq!(got[0].template_id, None);
        assert!(got[0].pinned);
        assert_eq!(got[0].last_opened.as_deref(), Some("2026-03-01T00:00:00Z"));
        // 归档项在后
        assert_eq!(got[1].path, "D:/b");
        assert!(got[1].archived);
        // 空 path 被丢弃

        // 排序：未归档 + 置顶 + 最近在前
        let raw = vec![
            ProjectEntry {
                path: "D:/old".into(),
                name: "old".into(),
                template_id: None,
                pinned: false,
                archived: false,
                last_opened: Some("2026-01-01T00:00:00Z".into()),
            },
            ProjectEntry {
                path: "D:/pinned".into(),
                name: "pinned".into(),
                template_id: None,
                pinned: true,
                archived: false,
                last_opened: Some("2026-01-01T00:00:00Z".into()),
            },
            ProjectEntry {
                path: "D:/new".into(),
                name: "new".into(),
                template_id: None,
                pinned: false,
                archived: false,
                last_opened: Some("2026-05-01T00:00:00Z".into()),
            },
            ProjectEntry {
                path: "D:/arch".into(),
                name: "arch".into(),
                template_id: None,
                pinned: false,
                archived: true,
                last_opened: Some("2026-09-01T00:00:00Z".into()),
            },
        ];
        let got = normalize_recent(raw);
        let order: Vec<&str> = got.iter().map(|e| e.path.as_str()).collect();
        // 期望：pinned（置顶）→ new（最近）→ old（较旧）→ arch（归档最后）
        assert_eq!(order, vec!["D:/pinned", "D:/new", "D:/old", "D:/arch"]);

        // 截断至上限：造 25 条，期望保留 20 条
        let many: Vec<ProjectEntry> = (0..25)
            .map(|i| ProjectEntry {
                path: format!("D:/p{i}"),
                name: format!("p{i}"),
                template_id: None,
                pinned: false,
                archived: false,
                last_opened: Some(format!("2026-12-{:02}T00:00:00Z", (i % 28) + 1)),
            })
            .collect();
        assert_eq!(normalize_recent(many).len(), MAX_RECENT);
    }

    #[test]
    fn recent_projects_camel_case_keys() {
        let mut cfg = AppConfig::default();
        cfg.recent_projects = vec![ProjectEntry {
            path: "D:/x".into(),
            name: "x".into(),
            template_id: Some("t".into()),
            pinned: true,
            archived: false,
            last_opened: Some("2026-01-01T00:00:00Z".into()),
        }];
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(text.contains("\"recentProjects\""));
        assert!(text.contains("\"templateId\""));
        assert!(text.contains("\"pinned\""));
        assert!(text.contains("\"archived\""));
        assert!(text.contains("\"lastOpened\""));
        // snake_case 不应出现
        assert!(!text.contains("recent_projects"));
        assert!(!text.contains("template_id"));
        assert!(!text.contains("last_opened"));
    }

    #[test]
    fn highlight_default_camel_case_and_roundtrip() {
        // M1-17：缺 highlight 字段 → serde default（空 latex）→ normalize 补全 12 组默认配色
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let norm = normalize(parsed);
        assert_eq!(norm.highlight.latex.len(), 12);
        assert_eq!(norm.highlight.latex[3].id, "keyword");
        // 默认 keyword 亮色 = 前端 DEFAULT_LATEX_HIGHLIGHT 一致
        assert_eq!(norm.highlight.latex[3].light, "#2b62cf");

        // camelCase 键名
        let text = serde_json::to_string(&norm).unwrap();
        assert!(text.contains("\"highlight\""));
        assert!(text.contains("\"latex\""));
        assert!(text.contains("\"light\""));
        assert!(text.contains("\"dark\""));

        // 自定义颜色往返保留（只改 keyword 的亮色）
        // 注意：AppConfig::default() 的 highlight.latex 为空，须经 normalize 补全 12 组后再改
        let mut cfg = normalize(AppConfig::default());
        cfg.highlight.latex[3].light = "#ff0000".to_string();
        let text = serde_json::to_string(&cfg).unwrap();
        let back = serde_json::from_str::<AppConfig>(&text).unwrap();
        assert_eq!(normalize(back).highlight.latex[3].light, "#ff0000");
    }

    #[test]
    fn highlight_normalize_fills_missing_groups() {
        // 仅提供 1 个分组 → normalize 以默认 12 组为蓝本，补齐全部分组
        let raw = json!({
            "highlight": {
                "latex": [ { "id": "keyword", "label": "K", "light": "#123456", "dark": "#654321" } ]
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let norm = normalize(parsed);
        assert_eq!(norm.highlight.latex.len(), 12);
        // 已提供分组用其颜色
        assert_eq!(norm.highlight.latex[3].light, "#123456");
        assert_eq!(norm.highlight.latex[3].dark, "#654321");
        // 缺失分组回落默认
        assert_eq!(norm.highlight.latex[0].id, "meta");
        assert_eq!(norm.highlight.latex[0].light, "#7a828c");
        // 缺省 label 被默认 label 补齐
        assert_eq!(norm.highlight.latex[3].label, "控制序列（\\cmd / \\begin / \\end）");
        // 缺省 tags 被默认同名组的 tags 补齐（keyword 应有 ["keyword","definitionKeyword"]）
        assert!(norm.highlight.latex[3].tags.contains(&"keyword".to_string()));
        assert!(norm.highlight.latex[3].tags.contains(&"definitionKeyword".to_string()));
    }

    #[test]
    fn highlight_normalize_preserves_extra_preset_groups() {
        // M1-17 扩展：主题预设可含默认之外的分组（如 propertyName），归一化后应保留
        let raw = json!({
            "highlight": {
                "latex": [
                    { "id": "keyword", "label": "K", "tags": ["keyword"], "light": "#111111", "dark": "#222222" },
                    { "id": "propertyName", "label": "属性名", "tags": ["propertyName"], "light": "#333333", "dark": "#444444" }
                ]
            }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        let norm = normalize(parsed);
        // 默认 12 组 + 1 个额外分组（propertyName）
        assert_eq!(norm.highlight.latex.len(), 13);
        let extra = norm.highlight.latex.iter().find(|g| g.id == "propertyName").unwrap();
        assert_eq!(extra.light, "#333333");
    }

    #[test]
    fn live_preview_default_and_normalize() {
        // M1-18：旧配置缺字段 → 默认关 + 600ms（不改变存量「按需编译」行为）
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true, "mouseWheelZoom": true },
            "autosave": { "enabled": true, "intervalSeconds": 30, "pauseWhileCompiling": true },
            "build": { "saveBeforeCompile": true },
            "pdf": { "defaultZoom": "fit-width" }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert!(!parsed.build.live_preview);
        assert_eq!(parsed.build.live_preview_delay_ms, LIVE_PREVIEW_DELAY_DEFAULT);

        // 显式值往返保留 + camelCase 键名
        let mut cfg = AppConfig::default();
        cfg.build.live_preview = true;
        cfg.build.live_preview_delay_ms = 800;
        let text = serde_json::to_string(&cfg).unwrap();
        assert!(text.contains("\"livePreview\":true"));
        assert!(text.contains("\"livePreviewDelayMs\":800"));
        let back = serde_json::from_str::<AppConfig>(&text).unwrap();
        assert!(back.build.live_preview);
        assert_eq!(back.build.live_preview_delay_ms, 800);

        // 归一化：越界延迟被钳制到 [200, 2000]
        let mut low = AppConfig::default();
        low.build.live_preview_delay_ms = 10;
        assert_eq!(
            normalize(low).build.live_preview_delay_ms,
            LIVE_PREVIEW_DELAY_MIN
        );
        let mut high = AppConfig::default();
        high.build.live_preview_delay_ms = 99999;
        assert_eq!(
            normalize(high).build.live_preview_delay_ms,
            LIVE_PREVIEW_DELAY_MAX
        );
    }

    #[test]
    fn zotero_default_is_disabled_and_roundtrip() {
        let d = ZoteroConfig::default();
        assert!(!d.enabled);
        assert_eq!(d.port, ZOTERO_DEFAULT_PORT);
        assert_eq!(d.poll_interval_seconds, ZOTERO_POLL_DEFAULT);
        // normalize(default) 恒等：保证 write/read 往返断言不被归一化改写
        assert_eq!(normalize_zotero(d.clone()), d);

        let p = tmp_dir("zotero-roundtrip").join(CONFIG_FILE_NAME);
        let mut cfg = AppConfig::default();
        cfg.zotero.enabled = true;
        cfg.zotero.port = 24119;
        cfg.zotero.default_command = "parencite".to_string();
        cfg.zotero.metadata_poll_enabled = true;
        write_config(&p, &cfg).unwrap();
        let back = read_config(&p);
        assert!(back.zotero.enabled);
        assert_eq!(back.zotero.port, 24119);
        assert_eq!(back.zotero.default_command, "parencite");
        assert!(back.zotero.metadata_poll_enabled);
        // 默认关闭：新字段不影响存量配置行为
        assert!(!ZoteroConfig::default().metadata_poll_enabled);
    }

    #[test]
    fn zotero_normalize_clamps_port_enums_and_poll() {
        let z = ZoteroConfig {
            enabled: true,
            port: 0,
            auto_sync: false,
            sync_on_compile: false,
            metadata_poll_enabled: true,
            default_command: "rm -rf".to_string(),
            csl_style: "  apa; DROP TABLE  ".to_string(),
            key_strategy: "random".to_string(),
            poll_interval_seconds: 1,
            picker_columns: vec!["citeKey".to_string(), "nope".to_string(), "citeKey".to_string()],
            picker_column_widths: BTreeMap::from([
                ("citeKey".to_string(), 9999),
                ("nope".to_string(), 200),
            ]),
        };
        let n = normalize_zotero(z);
        assert_eq!(n.port, ZOTERO_DEFAULT_PORT);
        assert_eq!(n.default_command, "cite");
        assert_eq!(n.key_strategy, "bbt-first");
        assert_eq!(n.csl_style, ZOTERO_DEFAULT_CSL_STYLE);
        assert_eq!(n.poll_interval_seconds, ZOTERO_POLL_MIN);
        // M1-34：显示列白名单过滤 + 去重保序
        assert_eq!(n.picker_columns, vec!["citeKey".to_string()]);
        // M1-35：列宽白名单过滤 + 钳制
        assert_eq!(n.picker_column_widths.len(), 1);
        assert_eq!(n.picker_column_widths.get("citeKey"), Some(&600));

        let empty_cols = ZoteroConfig {
            picker_columns: Vec::new(),
            ..ZoteroConfig::default()
        };
        assert_eq!(
            normalize_zotero(empty_cols).picker_columns,
            ZOTERO_PICKER_COLUMNS_DEFAULT
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
        );

        let high = ZoteroConfig {
            poll_interval_seconds: 9999,
            ..ZoteroConfig::default()
        };
        assert_eq!(normalize_zotero(high).poll_interval_seconds, ZOTERO_POLL_MAX);
    }

    #[test]
    fn zotero_missing_field_falls_back_to_defaults_and_camel_case() {
        // 旧 config.json 没有 zotero 段 → serde default，不报错
        let raw = json!({
            "schemaVersion": 1,
            "editor": { "fontFamily": "IBM Plex Mono", "fontSize": 13, "lineWrapping": true },
            "build": { "saveBeforeCompile": true }
        });
        let parsed: AppConfig = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.zotero, ZoteroConfig::default());

        let text = serde_json::to_string(&normalize(AppConfig::default())).unwrap();
        assert!(text.contains("\"zotero\""));
        assert!(text.contains("\"pollIntervalSeconds\""));
        assert!(text.contains("\"defaultCommand\":\"cite\""));
        assert!(text.contains("\"keyStrategy\":\"bbt-first\""));
        assert!(!text.contains("poll_interval_seconds"));
    }
}
