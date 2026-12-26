// 编译引擎管理（开发文档 §3.3 / docs/开发计划.md M0-3/9/10/11）
// M0-3a：发行版检测（PATH + 常见安装目录探测、版本解析）
// M0-9：多遍编译（latexmk 优先 / 手写兜底管线、进度事件、取消）
// M1-3：自定义编译流程（steps 非空时绕过 latexmk，按步骤序列直跑：
// latex=引擎一遍、bibtex/biber=参考文献工具，如 LaTeX → BibTeX → LaTeX → LaTeX）
use serde::Serialize;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;
use tokio::sync::mpsc;
use which::which;

use crate::commands::logparse::{parse_log_text, parse_run_number};

use crate::commands::config::{
    BuildConfig, BuildCondition, RecipeDef, RecipeStep, RecipeStepDetailed, ToolDef,
};
use crate::commands::placeholders::{self, Ctx};
use std::collections::{BTreeMap, HashSet};

/// 发行版检测结果（与 src/types/compile.ts TexDistInfo 对齐）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexDistInfo {
    /// 是否检测到可用发行版（任一引擎存在即 true）
    pub found: bool,
    /// 发行版名称："MiKTeX" / "TeX Live" / "None" / "Unknown"
    pub distribution: String,
    /// 版本号（取主引擎 --version 首行解析）
    pub version: Option<String>,
    /// 检测到的可执行引擎（含完整路径）
    pub engines: Vec<String>,
    /// 推荐引擎（默认 xelatex）
    pub recommended: String,
    /// M0-15b/c：Perl 运行时（TeX Live 自带）
    pub perl: crate::commands::perl::PerlInfo,
}

/// 需探测的引擎（按优先级）
const ENGINE_CANDIDATES: [&str; 4] = ["xelatex", "pdflatex", "lualatex", "latexmk"];

/// 引擎可执行文件名（Windows 带 .exe）
fn engine_exe_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// 在给定目录列表中找引擎；全部落空才回退进程 PATH（which）
///
/// 目录优先级由调用方保证：受管目录（config.tex）→ 注册表 PATH → 进程 PATH。
/// 这样「Zetla 代装完成 / 用户手动装而进程 PATH 未刷新」时，无需重启就能检测到。
pub(crate) fn find_engine(name: &str, search_dirs: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    let exe = engine_exe_name(name);
    for dir in search_dirs {
        let candidate = dir.join(&exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Ok(p) = which(name) {
        return Some(p);
    }
    None
}

/// 分隔 PATH 文本（Windows `;`）为目录列表（去引号/空白/重复）
/// 仅 Windows 运行时（registry_path_dirs）与单测使用；非 Windows 正式构建不编译，
/// 避免 dead_code 警告。
#[cfg(any(windows, test))]
pub(crate) fn split_path_list(s: &str) -> Vec<std::path::PathBuf> {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    for raw in s.split(sep) {
        let trimmed = raw.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = std::path::PathBuf::from(trimmed);
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Windows：读注册表里的用户 / 系统 PATH（只读不改；进程 PATH 未刷新时用）
#[cfg(windows)]
pub(crate) fn registry_path_dirs() -> Vec<std::path::PathBuf> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    let mut out = Vec::new();
    let read = |root: &RegKey, sub: &str| -> Option<String> {
        root.open_subkey(sub)
            .ok()?
            .get_value::<String, _>("Path")
            .ok()
    };
    if let Some(v) = read(&RegKey::predef(HKEY_CURRENT_USER), "Environment") {
        out.extend(split_path_list(&v));
    }
    if let Some(v) = read(
        &RegKey::predef(HKEY_LOCAL_MACHINE),
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
    ) {
        out.extend(split_path_list(&v));
    }
    out
}

#[cfg(not(windows))]
pub(crate) fn registry_path_dirs() -> Vec<std::path::PathBuf> {
    Vec::new()
}

/// 引擎搜索目录（优先级序）：受管目录（config.tex）→ 注册表 PATH → 进程 PATH
/// （内置终端 terminal.rs 注入子进程 PATH 时复用）
pub(crate) fn engine_search_dirs(app: Option<&tauri::AppHandle>) -> Vec<std::path::PathBuf> {
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(app) = app {
        let path = crate::commands::config::config_path(app).unwrap_or_default();
        let cfg = crate::commands::config::read_config(&path);
        if let Some(bin) = &cfg.tex.engine_bin_dir {
            let base = std::path::PathBuf::from(bin);
            dirs.push(base.clone());
            // 兼容用户手动选择 TeX 安装根目录（而不是 bin\windows）的情况
            for sub in [r"bin\windows", r"bin\x64", r"bin"] {
                dirs.push(base.join(sub));
            }
        }
        if let Some(install) = &cfg.tex.install_dir {
            // engineBinDir 缺省时扫 install_dir 的常见 bin 布局（TeX Live 优先）
            for sub in [r"bin\windows", r"bin\x64", r"bin", ""] {
                let candidate = std::path::PathBuf::from(install).join(sub);
                dirs.push(candidate);
            }
            // TeX Live 自带 Perl（latexmk 需要，同时注入子进程 PATH）
            dirs.push(
                std::path::PathBuf::from(install)
                    .join("tlpkg")
                    .join("tlperl")
                    .join("bin"),
            );
        }
    }
    dirs.extend(registry_path_dirs());
    dirs.dedup();
    dirs.into_iter().filter(|d| d.is_dir()).collect()
}

/// 探测 TeX 发行版与引擎（Tauri command）
#[tauri::command]
pub fn detect_tex_distribution(app: tauri::AppHandle) -> TexDistInfo {
    // 冒烟逃生口（仅 debug 构建生效）：ZETLA_FORCE_NO_TEX=1 模拟未安装
    if cfg!(debug_assertions) && std::env::var("ZETLA_FORCE_NO_TEX").ok().as_deref() == Some("1") {
        return TexDistInfo {
            found: false,
            distribution: "None".to_string(),
            version: None,
            engines: Vec::new(),
            recommended: "xelatex".to_string(),
            perl: crate::commands::perl::PerlInfo::missing(),
        };
    }
    let search_dirs = engine_search_dirs(Some(&app));
    let mut info = detect_tex_distribution_in(&search_dirs);
    info.perl = crate::commands::perl::detect_perl(Some(&app));
    info
}

/// 检测核心（纯函数；app 相关的搜索目录由调用方传入）
/// 执行 `<exe> --version` 并取首行（超时 5s 兜底为 None）
fn probe_version(exe: &std::path::Path) -> Option<String> {
    let output = std::process::Command::new(exe)
        .arg("--version")
        // 不弹黑框（Windows）
        .hide_console()
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().next().map(|s| s.trim().to_string())
}

/// 从 `--version` 首行解析用户可读的版本串（M0-15a 冒烟反馈：
/// 此前展示引擎版本号 `3.141592653-…`，改为优先取括号里的发行版标记；
/// 只留版本号本身（发行版名由 UI 拼接，避免「TeX Live · TeX Live 2025」重复））
/// `XeTeX 3.141592653-2.6-0.999996 (TeX Live 2025)` → "2025"
/// `XeTeX 3.141592653-2.6-0.999996 (MiKTeX 25.1)` → "25.1"
pub(crate) fn parse_version_line(line: &str) -> Option<String> {
    for (mark, prefix) in [("(TeX Live ", "TeX Live "), ("(MiKTeX ", "MiKTeX ")] {
        if let Some(i) = line.find(mark) {
            let t = &line[i + 1..];
            let end = t.find(')').unwrap_or(t.len());
            let v = t[..end]
                .trim()
                .strip_prefix(prefix)
                .unwrap_or(t[..end].trim());
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    // 兜底：取首个连续数字段到第一个括号前（旧逻辑，"MiKTeX-mt 25.1" 等）
    let start = line.find(char::is_numeric)?;
    let tail = &line[start..];
    let end = tail
        .find("(TeX")
        .or_else(|| tail.find('('))
        .unwrap_or(tail.len());
    Some(tail[..end].trim().to_string())
}

/// Windows：子进程不弹控制台窗口；其他平台恒等返回
#[cfg(windows)]
pub(crate) trait HideConsole {
    fn hide_console(&mut self) -> &mut Self;
}

#[cfg(windows)]
impl HideConsole for std::process::Command {
    fn hide_console(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW
        self.creation_flags(0x0800_0000);
        self
    }
}

#[cfg(not(windows))]
pub(crate) trait HideConsole {
    fn hide_console(&mut self) -> &mut Self;
}

#[cfg(not(windows))]
impl HideConsole for std::process::Command {
    fn hide_console(&mut self) -> &mut Self {
        self
    }
}

fn detect_tex_distribution_in(search_dirs: &[std::path::PathBuf]) -> TexDistInfo {
    let mut engines: Vec<String> = Vec::new();
    let mut found_paths: Vec<(&str, std::path::PathBuf)> = Vec::new();

    for name in ENGINE_CANDIDATES {
        if let Some(p) = find_engine(name, search_dirs) {
            engines.push(name.to_string());
            found_paths.push((name, p));
        }
    }

    let found = !engines.is_empty();

    // 版本：优先 xelatex，其次 pdflatex，再次 lualatex
    let version = ["xelatex", "pdflatex", "lualatex"]
        .iter()
        .find_map(|want| found_paths.iter().find(|(n, _)| n == want).map(|(_, p)| p))
        .and_then(|p| probe_version(p))
        .and_then(|line| parse_version_line(&line));

    // 发行版判定：安装目录含 MiKTeX → MiKTeX；含 texlive → TeX Live；有引擎但无法判定 → Unknown
    let distribution = if !found {
        "None".to_string()
    } else {
        let all_paths = found_paths
            .iter()
            .map(|(_, p)| p.to_string_lossy().to_lowercase())
            .collect::<String>();
        if all_paths.contains("miktex") {
            "MiKTeX".to_string()
        } else if all_paths.contains("texlive") {
            "TeX Live".to_string()
        } else {
            "Unknown".to_string()
        }
    };

    TexDistInfo {
        found,
        distribution,
        version,
        engines,
        recommended: "xelatex".to_string(),
        perl: crate::commands::perl::PerlInfo::missing(),
    }
}

// ─────────────────────────────────────────────────────────────
// M0-9 多遍编译
// ─────────────────────────────────────────────────────────────

/// 结构化编译错误（与 src/types/compile.ts TexError 对齐；M0-11 开始填充）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexError {
    pub file: String,
    pub line: u32,
    /// "error" | "warning"（交叉引用未定义等算 warning）
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub col: Option<u32>,
    pub raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log_excerpt: Option<String>,
    pub readable: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

/// 编译结果（与 src/types/compile.ts CompileResult 对齐）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileResult {
    /// "ok" | "error" | "cancelled"
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_path: Option<String>,
    pub errors: Vec<TexError>,
    /// 本次编译日志路径（存在才返回；前端「查看日志文件」用）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log_path: Option<String>,
    /// 实际调用编译器的次数
    pub passes: u32,
    pub duration_ms: u64,
}

/// 编译进度事件负载（与 src/types/compile.ts CompileProgress 对齐）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileProgress {
    /// prepare / running / done
    pub stage: String,
    /// 0–100（P0 不做百分比，固定 0）
    pub pct: u32,
    /// 当前动作描述；running 阶段为编译器输出的原始行
    pub current: String,
}

/// 编译流程步骤事件负载（与 src/types/compile.ts CompileStepProgress 对齐）
/// 每个 Tool 真正开跑前推一条，供状态栏显示「XeLaTeX（1/4）」这类流程进度。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileStep {
    /// 任务代号：latest-wins 下前端只接受代号更大的事件，避免旧任务覆盖新任务
    pub seq: u64,
    /// 当前执行的 Recipe 名（fallback 后会变）
    pub recipe: String,
    /// 工具 / 引擎名（前端 toolLabel 转成 XeLaTeX 等规范大小写）
    pub tool: String,
    /// 1-based 步骤位置（按 Recipe 原始步骤列表；条件跳过时序号会跳号）
    pub index: u32,
    /// Recipe 步骤总数
    pub total: u32,
    /// repeat.untilStable 收敛重跑
    pub rerun: bool,
    /// 本流程中此前被跳过（when 不满足 / 工具 Skip）的步数，供 tooltip 解释跳号
    pub skipped: u32,
}

/// 事件名（必须与 src/ipc/events.ts RustEvents 一致）
pub const EV_PROGRESS: &str = "compile_progress";
pub const EV_FINISHED: &str = "compile_finished";
pub const EV_STEP: &str = "compile_step";
/// D2：diff 精算独立通道（事件带 sessionId/side，绝不与上面三个串台）
pub const EV_DIFF_PROGRESS: &str = "diff_compile_progress";
pub const EV_DIFF_FINISHED: &str = "diff_compile_finished";

/// 事件通道：主编译走 `compile_*`；diff 精算走 `diff_compile_*` 并带 (sessionId, side)。
/// 两条通道各有独立的 `CompileState` 任务位 → 双侧精算互不取消，也顶不掉编辑器里的正式编译。
#[derive(Clone, Debug)]
pub(crate) enum Lane {
    Main,
    Diff { session_id: String, side: String },
}

/// diff 精算进度负载（`diff_compile_progress`）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffProgress {
    pub session_id: String,
    /// "before" | "after"
    pub side: String,
    /// prepare / running / done
    pub stage: String,
    pub pct: u32,
    pub current: String,
}

/// diff 精算完成负载（`diff_compile_finished`）：CompileResult 摊平 + 会话标记
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFinished {
    pub session_id: String,
    pub side: String,
    /// true = 内容命中缓存（本片不会走到这里，命中直接由命令回执返回）
    pub cached: bool,
    #[serde(flatten)]
    pub result: CompileResult,
}

/// 槽位里的子进程：记录它属于哪个任务（代号）。
/// 只有「代号匹配」的任务才允许对它 try_wait / kill，
/// 避免旧任务收尾时误杀新任务的 latexmk（latest-wins 的核心安全线）。
struct SlotChild {
    seq: u64,
    child: Child,
}

/// 全局编译状态（M1-18b：latest-wins —— 同一时刻仍只有一个活任务，但新任务会顶掉旧任务）
#[derive(Default)]
pub struct CompileState {
    /// 任务代号自增器（每次 compile_project +1；0 保留给「空闲」，故从 1 起）
    next_seq: AtomicU64,
    /// 当前有效任务代号（0 = 空闲）；被顶替 = 与自己的代号不再相等
    running: AtomicU64,
    /// 被用户显式取消的任务代号（0 = 无）
    cancel_seq: AtomicU64,
    /// 当前子进程句柄（取消 / 被顶替时取走并 kill）
    child: Mutex<Option<SlotChild>>,
}

impl CompileState {
    /// 该任务是否已被更新的编译顶替
    pub(crate) fn is_stale(&self, seq: u64) -> bool {
        self.running.load(Ordering::SeqCst) != seq
    }

    /// 该任务是否应停止：用户取消 或 已被顶替
    fn is_cancelled(&self, seq: u64) -> bool {
        self.cancel_seq.load(Ordering::SeqCst) == seq || self.is_stale(seq)
    }

    /// 取走槽内子进程；`only_seq=Some(s)` 时仅在代号匹配时取走
    fn take_child(&self, only_seq: Option<u64>) -> Option<SlotChild> {
        let mut guard = self.child.lock().ok()?;
        match guard.as_ref() {
            Some(c) if only_seq.map_or(true, |s| c.seq == s) => guard.take(),
            _ => None,
        }
    }

    /// D2：杀掉槽内子进程树；`only_seq` 匹配才杀（Cancelled 任务收尾用）
    pub(crate) fn kill_child(&self, only_seq: Option<u64>) {
        if let Some(mut c) = self.take_child(only_seq) {
            kill_tree(&mut c.child);
        }
    }

    /// D2：领一个任务代号并抢占当前任务位；返回 (新代号, 被顶掉的旧代号)。
    /// 与 compile_project 内联的领号逻辑同义，供 diff 精算通道复用。
    pub(crate) fn claim(&self) -> (u64, u64) {
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let prev = self.running.swap(seq, Ordering::SeqCst);
        self.cancel_seq.store(0, Ordering::SeqCst);
        (seq, prev)
    }

    /// D2：归还任务位（仅当仍是自己的代号）；返回是否真的归还了
    pub(crate) fn release(&self, seq: u64) -> bool {
        self.running
            .compare_exchange(seq, 0, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// D2：取消当前任务（打标记 + 杀掉在跑的子进程树）；无任务返回 false
    pub(crate) fn cancel_current(&self) -> bool {
        let seq = self.running.load(Ordering::SeqCst);
        if seq == 0 {
            return false;
        }
        self.cancel_seq.store(seq, Ordering::SeqCst);
        self.kill_child(Some(seq));
        true
    }
}

/// 单个任务的私有副作用（不进全局状态，避免并发任务互相污染）
struct JobSig {
    seq: u64,
    /// latexmk 输出的最大 `Run number N`（用于统计真实遍数）
    rule_runs: AtomicU32,
}

impl JobSig {
    fn new(seq: u64) -> Self {
        JobSig {
            seq,
            rule_runs: AtomicU32::new(0),
        }
    }
}

/// 单条命令的执行结果
enum CmdOutcome {
    Ok,
    Failed,
    Cancelled,
    SpawnError(String),
}

struct Job {
    root: PathBuf,
    main: PathBuf,
    /// M1-15f：输出目录（产物 PDF/log/synctex 落这里；None 语义 = 主文件同目录）
    /// 惰性解析为 `resolved_out`（main 不存在时 main.parent 不可靠，见 run_job）
    out: Option<PathBuf>,
    engine: String,
    /// M2：已解析的编译流程（内置或用户级）
    recipe: RecipeDef,
    /// 用户自定义工具（按名查找；内置引擎 token 优先）
    user_tools: Vec<ToolDef>,
    /// 用户自定义流程（fallback 引用可能指向用户级 Recipe）
    user_recipes: Vec<RecipeDef>,
    /// 引擎搜索目录（受管/注册表），find_engine 与子进程 PATH 注入共用
    search_dirs: Vec<PathBuf>,
}

/// 杀掉子进程树：latexmk 会再拉起 xelatex/perl，只 kill 父进程会留下孤儿进程
pub(crate) fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        if let Some(pid) = child.id() {
            // /T 连子进程一起结束；/F 强制
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .hide_console()
                .output();
        }
    }
    let _ = child.start_kill();
}

/// 引擎 → latexmk 驱动参数
fn latexmk_flag(engine: &str) -> &'static str {
    match engine {
        "pdflatex" => "-pdf",
        "lualatex" => "-lualatex",
        _ => "-xelatex",
    }
}

/// 推一条进度事件（失败不致命）；lane 决定通道与负载形状
fn emit_progress(
    app: &AppHandle,
    lane: &Lane,
    stage: &str,
    pct: u32,
    current: impl Into<String>,
) {
    let current = current.into();
    match lane {
        Lane::Main => {
            let _ = app.emit(
                EV_PROGRESS,
                CompileProgress {
                    stage: stage.to_string(),
                    pct,
                    current,
                },
            );
        }
        Lane::Diff { session_id, side } => {
            let _ = app.emit(
                EV_DIFF_PROGRESS,
                DiffProgress {
                    session_id: session_id.clone(),
                    side: side.clone(),
                    stage: stage.to_string(),
                    pct,
                    current,
                },
            );
        }
    }
}

/// 构造一条流程步骤事件负载（纯数据，便于单测守护前后端协议）
fn step_progress(
    seq: u64,
    recipe: &str,
    tool: &str,
    index: u32,
    total: u32,
    rerun: bool,
    skipped: u32,
) -> CompileStep {
    CompileStep {
        seq,
        recipe: recipe.to_string(),
        tool: tool.to_string(),
        index,
        total,
        rerun,
        skipped,
    }
}

/// 推一条「当前流程步骤」事件（失败不致命；被顶替的旧任务不再推送）
/// diff 通道不发 step 事件：精算没有状态栏 chip，进度只靠 progress 行。
fn emit_step(
    app: &AppHandle,
    lane: &Lane,
    st: &Arc<CompileState>,
    sig: &JobSig,
    recipe: &str,
    tool: &str,
    index: u32,
    total: u32,
    rerun: bool,
    skipped: u32,
) {
    if matches!(lane, Lane::Diff { .. }) || st.is_stale(sig.seq) {
        return;
    }
    let _ = app.emit(
        EV_STEP,
        step_progress(sig.seq, recipe, tool, index, total, rerun, skipped),
    );
}

/// 开始编译（立即返回；实际编译在后台任务里跑，事件回传前端）
/// M1-3：engine 缺省 xelatex；steps 空=自动（latexmk 判定），非空=按序直跑的固定流程
/// M1-18b：latest-wins —— 若已有任务在跑，不报错，而是直接顶掉（杀子进程树、旧任务静默退出），
///        保证实时预览「重叠触发总是落到最新内容」且不出现「已有编译任务在进行中」。
#[tauri::command]
pub async fn compile_project(
    app: AppHandle,
    state: State<'_, Arc<CompileState>>,
    root: String,
    main_file: String,
    engine: Option<String>,
    steps: Option<Vec<String>>,
    recipe: Option<String>,
    // M1-15f：输出目录（相对项目根；None/空 = 主文件同目录，行为与旧版一致）
    output_dir: Option<String>,
) -> Result<(), String> {
    let st = state.inner().clone();

    // M1-15f：输出目录校验（相对项目根、禁绝对路径 / .. 穿越；非法直接报错，
    // 与 update_project_config 的写入校验同口径——手改配置出错应显式可见）。
    // 放在抢占任务位之前：校验失败直接 Err，不会留下幽灵「运行中」任务。
    let out_rel = crate::commands::project::clean_rel("输出目录", output_dir)?;

    // 领新代号并抢占「当前任务」位：swap 之后旧任务立刻变成 stale（它会在下个检查点退出）
    let seq = st.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let prev = st.running.swap(seq, Ordering::SeqCst);
    // 新一轮的取消标记清零（否则上一轮"用户取消"会误伤新任务）
    st.cancel_seq.store(0, Ordering::SeqCst);

    if prev != 0 {
        // latest-wins：顶掉旧任务——杀它的子进程树（旧任务自身发现 stale 后静默收尾）
        // 只杀「上一个任务」的子进程：若槽里已是更新任务的（并发极窄窗口），留给它自己
        if let Some(mut c) = st.take_child(Some(prev)) {
            kill_tree(&mut c.child);
        }
    }

    let sig = JobSig::new(seq);
    // 读取应用配置（含用户级工具/流程，已归一化）；缺配置时回退默认（工具为空）
    let cfg = crate::commands::config::read_config(
        &crate::commands::config::config_path(&app).unwrap_or_default(),
    );
    // 引擎：前端已解析（effectiveEngine）；缺省回退 auto→xelatex
    let resolved_engine = match engine {
        Some(e) => e,
        None => cfg.build.engine.clone(),
    };
    let resolved_engine = if resolved_engine == "auto" {
        "xelatex".to_string()
    } else {
        resolved_engine
    };
    // 解析编译流程：按名查用户级/内置；否则由旧 steps 合成或回退内置 latexmk
    let recipe_def = resolve_recipe(
        recipe.as_deref(),
        &cfg.build,
        &resolved_engine,
        &steps.unwrap_or_default(),
    );
    let job = Job {
        root: PathBuf::from(&root),
        main: PathBuf::from(main_file),
        // M1-15f：输出目录已在校验处解析（Some = 相对项目根的合法路径）
        out: out_rel.map(|rel| PathBuf::from(&root).join(rel.replace('\\', "/"))),
        engine: resolved_engine,
        recipe: recipe_def,
        user_tools: cfg.build.tools.clone(),
        user_recipes: cfg.build.recipes.clone(),
        search_dirs: engine_search_dirs(Some(&app)),
    };

    if !job.main.is_file() {
        // 只有仍是当前任务时才归还 slot（可能已被更快的一次调用顶替）
        let _ = st
            .running
            .compare_exchange(seq, 0, Ordering::SeqCst, Ordering::SeqCst);
        return Err(format!("主文件不存在：{}", job.main.display()));
    }

    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let result = run_job(&app, &Lane::Main, &st, &job, started, &sig).await;

        // 收尾：只有「仍是当前任务」才清场并回传结果。
        // 被顶替的任务一律静默退出——既不 emit finished（否则会覆盖新任务的状态），
        // 也不动全局 slot（里面的子进程已属于新任务）。
        if st
            .running
            .compare_exchange(seq, 0, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            if let Some(mut c) = st.take_child(Some(seq)) {
                kill_tree(&mut c.child);
            }
            let _ = app.emit(EV_FINISHED, result);
        }
    });

    Ok(())
}

/// 取消当前编译（杀掉子进程；没有任务时报错）
#[tauri::command]
pub fn cancel_compile(state: State<'_, Arc<CompileState>>) -> Result<(), String> {
    let st = state.inner();
    let seq = st.running.load(Ordering::SeqCst);
    if seq == 0 {
        return Err("当前没有编译任务".to_string());
    }
    st.cancel_seq.store(seq, Ordering::SeqCst);
    if let Some(mut c) = st.take_child(Some(seq)) {
        kill_tree(&mut c.child);
    }
    Ok(())
}

/// 流程信息（前端设置页展示：名称 / 是否内置 / 是否可删 / 步骤）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecipeInfo {
    pub name: String,
    pub builtin: bool,
    pub deletable: bool,
    pub tools: Vec<String>,
}

/// 取 Recipe 的步骤工具名列表（Named 直接取；Detailed 取 tool 字段）
fn recipe_step_names(r: &RecipeDef) -> Vec<String> {
    r.tools
        .iter()
        .map(|s| match s {
            RecipeStep::Named(n) => n.clone(),
            RecipeStep::Detailed(d) => d.tool.clone(),
        })
        .collect()
}

/// 列出可用编译流程（内置 + 用户级；内置不可删）
#[tauri::command]
pub fn list_recipes(app: AppHandle, engine: String) -> Vec<RecipeInfo> {
    let cfg = crate::commands::config::read_config(
        &crate::commands::config::config_path(&app).unwrap_or_default(),
    );
    let resolved_engine = if engine == "auto" { "xelatex" } else { engine.as_str() };
    let builtins = builtin_recipes(resolved_engine);
    let mut out: Vec<RecipeInfo> = Vec::new();
    for r in &builtins {
        out.push(RecipeInfo {
            name: r.name.clone(),
            builtin: true,
            deletable: false,
            tools: recipe_step_names(r),
        });
    }
    for r in &cfg.build.recipes {
        out.push(RecipeInfo {
            name: r.name.clone(),
            builtin: false,
            deletable: true,
            tools: recipe_step_names(r),
        });
    }
    out
}

// ─────────────────────────────────────────────────────────────
// M2：Recipe / Tool 通用化编排
// ─────────────────────────────────────────────────────────────

/// 内置 Recipe（不可删）：latexmk（默认）+ engine-direct（latexmk 不可用时的兜底管线）。
/// 名固定、不存于配置，仅运行时合成；engine-direct 的引擎步写成**真实引擎名**
/// （跟随当前生效引擎），由 resolve_command 的引擎 token 分支解析。
/// latexmk 的引擎 flag 与 Perl 检测在 resolve_command 运行时完成。
fn builtin_recipes(engine: &str) -> Vec<RecipeDef> {
    // compile_project / list_recipes 已把 auto 解析成具体引擎；这里再兜一层防误传
    let engine = if engine == "auto" { "xelatex" } else { engine };
    let engine_step = || RecipeStep::Named(engine.to_string());
    vec![
        RecipeDef {
            name: "latexmk".to_string(),
            tools: vec![RecipeStep::Named("latexmk".to_string())],
            repeat: None,
            fallback: Some("engine-direct".to_string()),
        },
        RecipeDef {
            name: "engine-direct".to_string(),
            tools: vec![
                engine_step(),
                RecipeStep::Detailed(RecipeStepDetailed {
                    tool: "biber".to_string(),
                    when: Some(BuildCondition::FileExists {
                        path: "%OUTDIR%/%DOCFILE%.bcf".to_string(),
                    }),
                }),
                engine_step(),
                engine_step(),
            ],
            repeat: None,
            fallback: None,
        },
    ]
}

/// repeat.untilStable 只重跑引擎步（latexmk 自行循环，不算引擎步；辅助工具也不重跑）。
/// 用工具名判断而非 exe 路径比较：流程里显式指定了与全局引擎不同的引擎时仍能识别。
fn is_engine_tool(name: &str) -> bool {
    matches!(
        name.trim(),
        "latex" | "xelatex" | "pdflatex" | "lualatex"
    )
}

/// 解析编译流程：按名查用户级/内置；否则由旧 steps 合成或回退内置 latexmk。
/// 仅合成数据，不执行；fallback 防环在 run_job 运行时处理。
fn resolve_recipe(
    recipe: Option<&str>,
    build: &BuildConfig,
    engine: &str,
    legacy_steps: &[String],
) -> RecipeDef {
    let builtins = builtin_recipes(engine);
    let find = |name: &str| -> Option<RecipeDef> {
        build
            .recipes
            .iter()
            .find(|r| r.name == name)
            .cloned()
            .or_else(|| builtins.iter().find(|r| r.name == name).cloned())
    };
    if let Some(name) = recipe {
        if let Some(r) = find(name) {
            return r;
        }
    }
    if let Some(def) = &build.default_recipe {
        if let Some(r) = find(def) {
            return r;
        }
    }
    if !legacy_steps.is_empty() {
        return RecipeDef {
            name: "(legacy steps)".to_string(),
            tools: legacy_steps
                .iter()
                .map(|s| RecipeStep::Named(s.clone()))
                .collect(),
            repeat: None,
            fallback: None,
        };
    }
    find("latexmk").expect("内置 latexmk 流程始终存在")
}

/// 工具解析结果
enum ToolResolution {
    /// 正常可执行：命令路径 + 展开后参数 + 工具自带 env + 是否忽略错误
    Run {
        exe: PathBuf,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        ignore_errors: bool,
    },
    /// 工具不可用（找不到 exe / latexmk 缺 Perl）：触发当前 Recipe 的 fallback
    Unavailable(String),
    /// 工具可选缺失（biber/bibtex 未装）：直接跳过该步
    Skip(String),
}

/// M1-15f：引擎 / latexmk 的输出目录附加参数——输出目录与主文件目录不同时
/// 追加 `-output-directory=<相对 cwd 的 ASCII 路径>`（TeX Live 2024+ 会把该值
/// putenv 成 TEXMF_OUTPUT_DIRECTORY，Windows CRT 的 putenv 拒绝非 ASCII，
/// 故必须相对主文件目录并用 / 分隔，避免中文绝对路径）；
/// 相同（默认行为）时不加任何参数，与旧版完全一致。
fn output_dir_flags(ctx: &Ctx) -> Vec<String> {
    if ctx.out == ctx.dir {
        Vec::new()
    } else {
        vec![format!(
            "-output-directory={}",
            path_relative(ctx.dir, ctx.out)
                .to_string_lossy()
                .replace('\\', "/")
        )]
    }
}

/// 词法求 `from` 到 `to` 的相对路径（纯字符串分量运算，不访问文件系统）。
/// 跳过共同前缀后，对 `from` 剩余的每个分量补 `..`，再接上 `to` 剩余分量；
/// 两者相同（无剩余）时返回 `.`。
fn path_relative(from: &Path, to: &Path) -> PathBuf {
    let from_comps: Vec<Component<'_>> = from.components().collect();
    let to_comps: Vec<Component<'_>> = to.components().collect();
    let mut common = 0;
    while common < from_comps.len()
        && common < to_comps.len()
        && from_comps[common] == to_comps[common]
    {
        common += 1;
    }
    let mut result = PathBuf::new();
    for c in &from_comps[common..] {
        if !matches!(c, Component::CurDir) {
            result.push("..");
        }
    }
    for c in &to_comps[common..] {
        if !matches!(c, Component::CurDir) {
            result.push(c.as_os_str());
        }
    }
    if result.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        result
    }
}

/// M1-15f：biber/bibtex 的基础参数。子进程 cwd 固定为主文件目录（bcf 里的
/// datasource 是相对路径，必须保持该 cwd）；输出目录不同时 .bcf/.aux 在输出
/// 目录里，故基础参数用「相对 cwd」的 `rel/stem`（如 `build/main`）。
/// 不能用绝对 %OUTDIR%/%DOCFILE%：中文路径在 Windows 下传给 Perl 写的 biber
/// 会编码错乱（曾报 Cannot find 'E:/.../宇宙学笔记/.../build/main.bcf'）。
fn aux_tool_base_arg(ctx: &Ctx) -> String {
    let stem = placeholders::expand_str("%DOCFILE%", ctx);
    if ctx.out == ctx.dir {
        stem
    } else {
        let rel = path_relative(ctx.dir, ctx.out)
            .to_string_lossy()
            .replace('\\', "/");
        if rel == "." {
            stem
        } else {
            format!("{}/{}", rel, stem)
        }
    }
}

/// 引擎步解析：真实引擎名（xelatex / pdflatex / lualatex）或兼容别名 latex（跟随 job.engine）。
/// 统一补 `-synctex=1 -interaction=nonstopmode -file-line-error <主文件>`，再追加 Tool.args。
fn engine_resolution(
    engine: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    ignore_errors: bool,
    job: &Job,
    ctx: &Ctx<'_>,
) -> ToolResolution {
    match find_engine(engine, &job.search_dirs) {
        Some(exe) => {
            let mut a = vec![
                "-synctex=1".to_string(),
                "-interaction=nonstopmode".to_string(),
                "-file-line-error".to_string(),
            ];
            // M1-15f：显式输出目录时补 -output-directory。必须放在主文件名之前——
            // TeX/latexmk 只解析第一个非选项参数之前的开关，主文件名之后的
            // -output-directory 会被忽略（真机 main.log 曾出现此问题）。
            a.extend(output_dir_flags(ctx));
            a.push(placeholders::expand_str("%DOCFILE_EXT%", ctx));
            a.extend(placeholders::expand_args(args, ctx));
            ToolResolution::Run {
                exe,
                args: a,
                env: env.clone(),
                ignore_errors,
            }
        }
        None => ToolResolution::Unavailable(format!(
            "未找到编译引擎 {}，请检查 TeX 发行版安装",
            engine
        )),
    }
}

/// 解析一个命令字符串为可执行命令。command 可为内置 token
/// （xelatex/pdflatex/lualatex/latex/latexmk/biber/bibtex）或字面命令
/// （先按程序名在搜索目录找，否则当文件路径处理）。
fn resolve_command(
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    ignore_errors: bool,
    job: &Job,
    ctx: &Ctx<'_>,
) -> ToolResolution {
    match command.trim() {
        // 兼容别名：跟随当前生效引擎（老配置 / 旧 JSON 里可能仍有 "latex"）
        "latex" => engine_resolution(&job.engine, args, env, ignore_errors, job, ctx),
        // 真实引擎名：固定用该引擎，不受全局引擎设置影响
        e @ ("xelatex" | "pdflatex" | "lualatex") => {
            engine_resolution(e, args, env, ignore_errors, job, ctx)
        }
        "latexmk" => match find_engine("latexmk", &job.search_dirs) {
            Some(exe) => {
                // latexmk 是 Perl 脚本，必须有可用 Perl 才能跑；否则交给 fallback（engine-direct）
                if crate::commands::perl::find_working_perl_in(&job.search_dirs).is_none() {
                    return ToolResolution::Unavailable(
                        "未检测到可用 Perl，latexmk 无法运行，改用引擎直接管线".to_string(),
                    );
                }
                let mut a = vec![
                    latexmk_flag(&job.engine).to_string(),
                    "-synctex=1".to_string(),
                    "-interaction=nonstopmode".to_string(),
                    "-file-line-error".to_string(),
                ];
                // M1-15f：与引擎直跑一致，显式输出目录时补 -output-directory（latexmk 会把它
                // 传给引擎，并自己在输出目录里跑 bibtex/biber、找 .bcf/.aux）。
                // 必须在主文件名之前，否则 latexmk 不再解析该开关。
                a.extend(output_dir_flags(ctx));
                a.push(placeholders::expand_str("%DOCFILE_EXT%", ctx));
                a.extend(placeholders::expand_args(args, ctx));
                ToolResolution::Run {
                    exe,
                    args: a,
                    env: env.clone(),
                    ignore_errors,
                }
            }
            None => ToolResolution::Unavailable("未找到 latexmk，改用引擎直接管线".to_string()),
        },
        "biber" | "bibtex" => match find_engine(command.trim(), &job.search_dirs) {
            Some(exe) => {
                let mut a = vec![aux_tool_base_arg(ctx)];
                a.extend(placeholders::expand_args(args, ctx));
                ToolResolution::Run {
                    exe,
                    args: a,
                    env: env.clone(),
                    ignore_errors,
                }
            }
            None => ToolResolution::Skip(format!("未找到 {}，跳过该步骤", command.trim())),
        },
        other => {
            if let Some(exe) = find_engine(other, &job.search_dirs) {
                ToolResolution::Run {
                    exe,
                    args: placeholders::expand_args(args, ctx),
                    env: env.clone(),
                    ignore_errors,
                }
            } else {
                let p = PathBuf::from(other);
                if p.is_file() {
                    ToolResolution::Run {
                        exe: p,
                        args: placeholders::expand_args(args, ctx),
                        env: env.clone(),
                        ignore_errors,
                    }
                } else {
                    ToolResolution::Unavailable(format!("未找到命令：{other}"))
                }
            }
        }
    }
}

/// 按工具名解析工具（先查用户级，再查内置 token）
fn resolve_tool(tool_name: &str, job: &Job, ctx: &Ctx<'_>) -> ToolResolution {
    if let Some(t) = job.user_tools.iter().find(|t| t.name == tool_name) {
        return resolve_command(&t.command, &t.args, &t.env, t.ignore_errors, job, ctx);
    }
    resolve_command(tool_name, &[], &BTreeMap::new(), false, job, ctx)
}

/// 条件触发即时求值；LogRegex 读主引擎 .log（含子串即匹配）
fn evaluate_condition(cond: &BuildCondition, ctx: &Ctx<'_>, log: &Path) -> bool {
    match cond {
        BuildCondition::FileExists { path } => {
            let p = placeholders::expand_str(path, ctx);
            Path::new(&p).is_file()
        }
        BuildCondition::LogRegex { pattern } => std::fs::read_to_string(log)
            .map(|t| t.contains(pattern.as_str()))
            .unwrap_or(false),
        BuildCondition::Env { name, value } => match std::env::var(name) {
            Ok(v) => value.as_ref().map_or(true, |w| v == *w),
            Err(_) => false,
        },
    }
}

/// 主引擎 .log 是否提示需要再编一遍（交叉引用 / 参考文献 / 页码未收敛）
fn log_needs_rerun(log: &Path) -> bool {
    let text = match std::fs::read_to_string(log) {
        Ok(t) => t,
        Err(_) => return false,
    };
    [
        "Rerun to get cross-references right",
        "Rerun to get citations correct",
        "Rerun to get bibliographical references",
        "LaTeX Warning: Label(s) may have changed",
        "Package natbib Warning",
        "Package biblatex Warning",
        "Warning: There were undefined references",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

/// 进度展示用的简短参数摘要（避免把超长路径铺满面板）
fn short_args(args: &[String]) -> String {
    args.last().cloned().unwrap_or_default()
}

/// Recipe 执行结果
enum RecipeOutcome {
    Ok,
    StepFailed,
    Cancelled,
    /// 工具无法启动（找不到 exe / latexmk 缺 Perl / spawn 失败）→ 调用方据 fallback 决策
    Unavailable(String),
}

/// 执行单个 Recipe：逐步求值 when → 解析工具 → run_cmd；并处理 repeat.untilStable。
/// 返回执行结果；passes / cancelled 由调用方持有并在失败时透传。
async fn run_recipe(
    app: &AppHandle,
    lane: &Lane,
    st: &Arc<CompileState>,
    sig: &JobSig,
    job: &Job,
    ctx: &Ctx<'_>,
    recipe: &RecipeDef,
    dir: &Path,
    log: &Path,
    passes: &mut u32,
    cancelled: &mut bool,
) -> RecipeOutcome {
    // 记录引擎步（用于 repeat.untilStable 仅重跑引擎），同时记住它在流程中的原始序号
    let mut engine_steps: Vec<(u32, RecipeStep)> = Vec::new();
    let total = recipe.tools.len() as u32;
    let mut skipped = 0u32;

    for (idx, step) in recipe.tools.iter().enumerate() {
        if *cancelled || st.is_cancelled(sig.seq) {
            return RecipeOutcome::Cancelled;
        }
        let (tool_name, when) = match step {
            RecipeStep::Named(n) => (n.clone(), None),
            RecipeStep::Detailed(d) => (d.tool.clone(), d.when.clone()),
        };
        if let Some(when) = &when {
            if !evaluate_condition(when, ctx, log) {
                skipped += 1;
                continue;
            }
        }
        let res = resolve_tool(&tool_name, job, ctx);
        match res {
            ToolResolution::Skip(msg) => {
                skipped += 1;
                emit_progress(app, lane, "running", 0, msg);
                continue;
            }
            ToolResolution::Unavailable(msg) => return RecipeOutcome::Unavailable(msg),
            ToolResolution::Run {
                exe,
                args,
                env,
                ignore_errors,
            } => {
                let index = idx as u32 + 1;
                if is_engine_tool(&tool_name) {
                    engine_steps.push((index, step.clone()));
                }
                *passes += 1;
                emit_step(
                    app, lane, st, sig, &recipe.name, &tool_name, index, total, false, skipped,
                );
                emit_progress(
                    app,
                    lane,
                    "running",
                    0,
                    format!("{} · {}", tool_name, short_args(&args)),
                );
                match run_cmd(app, lane, st, sig, &exe, &args, dir, &job.search_dirs, &env).await {
                    CmdOutcome::Ok => {}
                    CmdOutcome::Failed => {
                        if !ignore_errors {
                            return RecipeOutcome::StepFailed;
                        }
                    }
                    CmdOutcome::Cancelled => return RecipeOutcome::Cancelled,
                    CmdOutcome::SpawnError(msg) => return RecipeOutcome::Unavailable(msg),
                }
            }
        }
    }

    // repeat.untilStable：仅重跑引擎步，直到 .log 不再提示 Rerun 或达到 max
    if let Some(rep) = &recipe.repeat {
        if rep.until_stable {
            let mut reruns = 0u32;
            while reruns < rep.max
                && !*cancelled
                && !st.is_cancelled(sig.seq)
                && log_needs_rerun(log)
            {
                for (index, step) in &engine_steps {
                    if *cancelled || st.is_cancelled(sig.seq) {
                        return RecipeOutcome::Cancelled;
                    }
                    let (tool_name, when) = match step {
                        RecipeStep::Named(n) => (n.clone(), None),
                        RecipeStep::Detailed(d) => (d.tool.clone(), d.when.clone()),
                    };
                    if let Some(when) = &when {
                        if !evaluate_condition(when, ctx, log) {
                            continue;
                        }
                    }
                    let res = resolve_tool(&tool_name, job, ctx);
                    if let ToolResolution::Run {
                        exe,
                        args,
                        env,
                        ignore_errors,
                    } = res
                    {
                        *passes += 1;
                        emit_step(
                            app, lane, st, sig, &recipe.name, &tool_name, *index, total, true, skipped,
                        );
                        emit_progress(app, lane, "running", 0, format!("{} · 收敛重跑", tool_name));
                        match run_cmd(app, lane, st, sig, &exe, &args, dir, &job.search_dirs, &env).await {
                            CmdOutcome::Ok => {}
                            CmdOutcome::Failed => {
                                if !ignore_errors {
                                    return RecipeOutcome::StepFailed;
                                }
                            }
                            CmdOutcome::Cancelled => return RecipeOutcome::Cancelled,
                            CmdOutcome::SpawnError(msg) => return RecipeOutcome::Unavailable(msg),
                        }
                    }
                }
                reruns += 1;
            }
        }
    }

    RecipeOutcome::Ok
}

/// 构造一条错误结果（M1-15f：输出目录创建失败等编译尚未开始就失败的场景；
/// message 以一条 TexError 进 errors，让日志面板「错误」页直接可见）
fn error_result(started: Instant, msg: String) -> CompileResult {
    CompileResult {
        status: "error".to_string(),
        pdf_path: None,
        errors: vec![TexError {
            file: String::new(),
            line: 0,
            severity: "error".to_string(),
            col: None,
            raw: msg.clone(),
            log_excerpt: None,
            readable: msg,
            fix: None,
            hint: None,
        }],
        log_path: None,
        passes: 0,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

/// 执行完整编译流程（Recipe 驱动 + fallback 链），返回最终结果
async fn run_job(
    app: &AppHandle,
    lane: &Lane,
    st: &Arc<CompileState>,
    job: &Job,
    started: Instant,
    sig: &JobSig,
) -> CompileResult {
    // 工作目录恒为主文件所在目录（相对 \input / \include 都按它解析）
    let dir = job
        .main
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| job.root.clone());
    // M1-15f：输出目录 = 显式 outputDir（相对项目根）?? 主文件同目录（旧行为）
    let out_dir = match &job.out {
        Some(p) => p.clone(),
        None => dir.clone(),
    };
    if job.out.is_some() {
        if let Err(e) = std::fs::create_dir_all(&out_dir) {
            return error_result(
                started,
                format!("无法创建输出目录 {}: {}", out_dir.display(), e),
            );
        }
    }
    let main_name = job
        .main
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let stem = job
        .main
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    // 产物（PDF / log）随输出目录走：显式 outputDir 时落 out_dir，否则与旧行为一致
    let pdf = out_dir.join(format!("{stem}.pdf"));
    let log = out_dir.join(format!("{stem}.log"));
    // 编译前记录产物 / 日志 mtime：失败时目录里可能残留上一次的结果
    let pdf_mtime_before = std::fs::metadata(&pdf).and_then(|m| m.modified()).ok();
    let log_mtime_before = std::fs::metadata(&log).and_then(|m| m.modified()).ok();

    emit_progress(app, lane, "prepare", 0, format!("准备编译 · {main_name}"));

    // 占位符上下文（M1-15f：%OUTDIR%/%AUXDIR% 随输出目录走；%DIR% 仍是主文件目录）
    let ctx = Ctx {
        doc: &job.main,
        dir: &dir,
        out: &out_dir,
        aux: &out_dir,
        ws: &job.root,
    };

    let mut passes: u32 = 0;
    let mut failed = false;
    let mut cancelled = false;

    // fallback 链：tried 防环；当前 Recipe 不可用（Unavailable）时切到 fallback
    let mut tried: HashSet<String> = HashSet::new();
    let mut current: RecipeDef = job.recipe.clone();
    loop {
        tried.insert(current.name.clone());
        match run_recipe(
            app,
            lane,
            st,
            sig,
            job,
            &ctx,
            &current,
            &dir,
            &log,
            &mut passes,
            &mut cancelled,
        )
        .await
        {
            RecipeOutcome::Ok => {
                failed = false;
                break;
            }
            RecipeOutcome::StepFailed => {
                failed = true;
                break;
            }
            RecipeOutcome::Cancelled => {
                cancelled = true;
                break;
            }
            RecipeOutcome::Unavailable(msg) => {
                emit_progress(app, lane, "running", 0, msg.clone());
                match &current.fallback {
                    Some(fb) if !tried.contains(fb) => {
                        // 解析 fallback Recipe（用户级优先，再内置）
                        let next = job
                            .user_recipes
                            .iter()
                            .find(|r| &r.name == fb)
                            .cloned()
                            .or_else(|| {
                                builtin_recipes(&job.engine)
                                    .into_iter()
                                    .find(|r| &r.name == fb)
                            });
                        match next {
                            Some(r) => current = r,
                            None => {
                                failed = true;
                                break;
                            }
                        }
                    }
                    _ => {
                        failed = true;
                        break;
                    }
                }
            }
        }
    }

    cancelled |= st.is_cancelled(sig.seq);
    let pdf_mtime_after = std::fs::metadata(&pdf).and_then(|m| m.modified()).ok();
    // 本轮是否真的重写了产物（mtime 变化 / 从无到有）；命令全成功时放宽，避免低精度文件系统误判
    let pdf_written = match (pdf_mtime_before, pdf_mtime_after) {
        (Some(b), Some(a)) => a != b,
        (None, Some(_)) => true,
        _ => false,
    };
    let pdf_ok = pdf.is_file() && (pdf_written || !failed);
    let status = if cancelled {
        "cancelled"
    } else if failed || !pdf_ok {
        "error"
    } else {
        "ok"
    };

    if !cancelled {
        if pdf_ok {
            emit_progress(
                app,
                lane,
                "done",
                100,
                format!(
                    "产出 {}",
                    pdf.file_name().unwrap_or_default().to_string_lossy()
                ),
            );
        } else {
            emit_progress(app, lane, "done", 100, "未生成 PDF，请查看日志");
        }
    }

    // M0-11：解析 .log（取消时日志可能写了一半；引擎都没调起来才认为是旧日志）
    // 注意 latexmk 可能因上一轮失败而「Nothing to do」不重写日志，此时日志仍是它报错的依据，照常解析
    let log_mtime_after = std::fs::metadata(&log).and_then(|m| m.modified()).ok();
    let log_written = match (log_mtime_before, log_mtime_after) {
        (Some(b), Some(a)) => a != b,
        (None, Some(_)) => true,
        _ => false,
    };
    let errors = if cancelled || (passes == 0 && !log_written) {
        Vec::new()
    } else {
        std::fs::read(&log)
            .map(|b| parse_log_text(&String::from_utf8_lossy(&b), &dir, &job.main))
            .unwrap_or_default()
    };
    let log_path = log.is_file().then(|| log.to_string_lossy().to_string());
    // latexmk 实际跑了几遍：取输出里的最大 Run number（直跑引擎按调用次数）
    let passes = passes.max(sig.rule_runs.load(Ordering::SeqCst));

    CompileResult {
        status: status.to_string(),
        pdf_path: (status == "ok" && pdf_ok).then(|| pdf.to_string_lossy().to_string()),
        errors,
        log_path,
        passes,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

// ── D2：diff 精算独立编译通道 ──────────────────────────────────────
// 与 compile_project 共用 Recipe / 工具 / 取消语义，但走独立的任务位与事件通道：
// 双侧精算互不取消，也顶不掉编辑器里正在跑的正式编译（事件不串台见 Lane）。

/// 精算一侧的编译请求（路径已由 git_diff.rs 校验并物化到临时目录）
pub(crate) struct DiffCompileSpec {
    pub session_id: String,
    /// "before" | "after"
    pub side: String,
    /// 任务代号（调用方 claim 得到，与本通道 CompileState 对齐）
    pub seq: u64,
    pub root: PathBuf,
    pub main: PathBuf,
    /// 输出目录（缓存目录：PDF / log / synctex 都落这里）
    pub out: PathBuf,
    pub engine: String,
    pub recipe: Option<String>,
}

/// 本次实际会用的 Recipe 名 —— 缓存 key 必须包含它：同一份内容换流程
/// （如 latexmk → 单遍 xelatex）产出的 PDF 不同，不能互相命中。
pub(crate) fn resolve_recipe_name(app: &AppHandle, engine: &str, recipe: Option<&str>) -> String {
    let cfg = crate::commands::config::read_config(
        &crate::commands::config::config_path(app).unwrap_or_default(),
    );
    let engine = if engine == "auto" { "xelatex" } else { engine };
    resolve_recipe(recipe, &cfg.build, engine, &[]).name
}

/// 跑一侧精算编译（调用方负责 claim/release 任务位与 finished 事件）
pub(crate) async fn run_diff_job(
    app: &AppHandle,
    st: &Arc<CompileState>,
    spec: &DiffCompileSpec,
) -> CompileResult {
    let started = Instant::now();
    let cfg = crate::commands::config::read_config(
        &crate::commands::config::config_path(app).unwrap_or_default(),
    );
    let engine = if spec.engine == "auto" {
        "xelatex".to_string()
    } else {
        spec.engine.clone()
    };
    let recipe = resolve_recipe(spec.recipe.as_deref(), &cfg.build, &engine, &[]);
    if !spec.main.is_file() {
        return error_result(started, format!("主文件不存在：{}", spec.main.display()));
    }
    let job = Job {
        root: spec.root.clone(),
        main: spec.main.clone(),
        out: Some(spec.out.clone()),
        engine,
        recipe,
        user_tools: cfg.build.tools.clone(),
        user_recipes: cfg.build.recipes.clone(),
        search_dirs: engine_search_dirs(Some(app)),
    };
    let lane = Lane::Diff {
        session_id: spec.session_id.clone(),
        side: spec.side.clone(),
    };
    run_job(app, &lane, st, &job, started, &JobSig::new(spec.seq)).await
}

/// 转发一行编译输出；顺便记录 latexmk 的 `Run number N`（passes 统计）
/// 已被顶替的任务不再转发（避免旧任务的输出污染新任务的日志面板）
fn forward_line(app: &AppHandle, lane: &Lane, st: &Arc<CompileState>, sig: &JobSig, line: &str) {
    if st.is_stale(sig.seq) {
        return;
    }
    if let Some(n) = parse_run_number(line) {
        sig.rule_runs.fetch_max(n, Ordering::SeqCst);
    }
    if !line.trim().is_empty() {
        emit_progress(app, lane, "running", 0, line);
    }
}

/// 跑一条外部命令：逐行转发输出，返回退出状态
/// `path_dirs` 非空时前置进子进程 PATH（受管 TeX 目录 / 注册表 PATH 目录）
async fn run_cmd(
    app: &AppHandle,
    lane: &Lane,
    st: &Arc<CompileState>,
    sig: &JobSig,
    exe: &Path,
    args: &[String],
    cwd: &Path,
    path_dirs: &[PathBuf],
    extra_env: &BTreeMap<String, String>,
) -> CmdOutcome {
    // 取消可能发生在两条命令之间（尚未 spawn）
    if st.is_cancelled(sig.seq) {
        return CmdOutcome::Cancelled;
    }

    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // M1-19：让 TeX 别把日志按 79 列硬折断。
    // kpathsea 的 max_print_line 默认 79，长路径/长报错会被 TeX 自己插换行写成多行，
    // 面板再宽也只显示半行（.log 文件同样受影响）。这三个值可按环境变量覆盖，
    // 放宽后一行完整输出，实际换行交给面板宽度（CSS soft wrap）决定。
    cmd.env("max_print_line", "10000")
        .env("error_line", "254")
        .env("half_error_line", "238");
    // M2：工具自定义环境变量（用户级 Tool.env 透传进子进程）
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    if !path_dirs.is_empty() {
        let mut joined: Vec<PathBuf> = path_dirs.to_vec();
        joined.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        if let Ok(paths) = std::env::join_paths(&joined) {
            cmd.env("PATH", paths);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：避免编译时闪控制台
        cmd.as_std_mut().creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return CmdOutcome::SpawnError(format!("无法启动 {}：{e}", exe.display()));
        }
    };

    // stdout / stderr 合并成一条行流（编译器两边都会写）
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    if let Some(out) = child.stdout.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    drop(tx);

    // 交给全局状态持有，cancel_compile / 顶替才能 kill。
    // spawn 与登记之间也可能被顶替：先复查一次，避免把过期子进程塞进槽位。
    if st.is_cancelled(sig.seq) {
        let _ = child.start_kill();
        return CmdOutcome::Cancelled;
    }
    match st.child.lock() {
        Ok(mut guard) => {
            if let Some(mut old) = guard.take() {
                // 槽里残留的旧子进程（上一任务被顶替时的极端窗口）：顺手清掉
                kill_tree(&mut old.child);
            }
            *guard = Some(SlotChild {
                seq: sig.seq,
                child,
            });
        }
        Err(_) => return CmdOutcome::Failed,
    }

    loop {
        // 先排空已到达的输出
        while let Ok(line) = rx.try_recv() {
            forward_line(app, lane, st, sig, &line);
        }

        // 每轮复查取消/顶替：可覆盖「spawn 后、登记前被顶替」的窗口，
        // 也保证被顶替后 30ms 内自杀子进程（不让旧编译白跑到底）
        if st.is_cancelled(sig.seq) {
            if let Some(mut c) = st.take_child(Some(sig.seq)) {
                kill_tree(&mut c.child);
            }
            return CmdOutcome::Cancelled;
        }

        let mut finished: Option<bool> = None;
        {
            let Ok(mut guard) = st.child.lock() else {
                return CmdOutcome::Failed;
            };
            match guard.as_mut() {
                // 槽里的子进程不属于本任务 → 已被顶替/取消
                Some(c) if c.seq != sig.seq => return CmdOutcome::Cancelled,
                Some(c) => match c.child.try_wait() {
                    Ok(Some(status)) => {
                        finished = Some(status.success());
                        guard.take();
                    }
                    Ok(None) => {}
                    Err(_) => {
                        finished = Some(false);
                        guard.take();
                    }
                },
                // 被 cancel_compile 取走
                None => return CmdOutcome::Cancelled,
            }
        }

        if let Some(ok) = finished {
            while let Ok(line) = rx.try_recv() {
                forward_line(app, lane, st, sig, &line);
            }
            return if ok {
                CmdOutcome::Ok
            } else {
                CmdOutcome::Failed
            };
        }

        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latexmk_flag_matches_engine() {
        assert_eq!(latexmk_flag("xelatex"), "-xelatex");
        assert_eq!(latexmk_flag("pdflatex"), "-pdf");
        assert_eq!(latexmk_flag("lualatex"), "-lualatex");
        // 未知引擎回退 xelatex
        assert_eq!(latexmk_flag("tectonic"), "-xelatex");
    }

    /// M1-15f：显式输出目录时引擎 / latexmk 步追加 -output-directory；
    /// 输出目录与主文件目录相同（默认）时不追加任何参数（与旧行为一致）。
    #[test]
    fn output_dir_flags_only_when_separate() {
        let doc = Path::new("/proj/sub/main.tex");
        let dir = Path::new("/proj/sub");
        // 输出目录 = 主文件目录 → 不加参数
        let same = Ctx { doc, dir, out: dir, aux: dir, ws: Path::new("/proj") };
        assert!(output_dir_flags(&same).is_empty());
        assert_eq!(aux_tool_base_arg(&same), "main");
        // 输出目录 = 项目根下 out → 引擎步加 -output-directory；biber 基础参数指向 OUTDIR
        let out = Path::new("/proj/out");
        let separate = Ctx { doc, dir, out, aux: out, ws: Path::new("/proj") };
        let flags = output_dir_flags(&separate);
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0], "-output-directory=../out");
        assert_eq!(aux_tool_base_arg(&separate), "../out/main");
    }

    /// M1-15f 真机回归：项目根含中文时，biber 基础参数必须保持为相对 cwd 的
    /// 纯 ASCII 路径（如 build/main），否则 Perl 版 biber 参数编码错乱，
    /// 报 Cannot find '.../宇宙学笔记/.../build/main.bcf'。
    #[test]
    fn aux_tool_base_arg_is_ascii_relative_with_chinese_root() {
        let doc = Path::new("E:/宇宙学笔记/proj/main.tex");
        let dir = Path::new("E:/宇宙学笔记/proj");
        let out = Path::new("E:/宇宙学笔记/proj/build");
        let ctx = Ctx { doc, dir, out, aux: out, ws: dir };
        let base = aux_tool_base_arg(&ctx);
        assert_eq!(base, "build/main");
        assert!(base.chars().all(|c| c.is_ascii()), "biber 参数应全为 ASCII，实际：{base}");
        let flags = output_dir_flags(&ctx);
        assert_eq!(flags[0], "-output-directory=build");
        assert!(flags[0].is_ascii());
    }

    /// M1-15f：主文件在子目录、输出目录需 `..` 回退时，相对路径分量应正确。
    #[test]
    fn aux_tool_base_arg_uses_parent_components() {
        let doc = Path::new("E:/proj/chap/main.tex");
        let dir = Path::new("E:/proj/chap");
        let out = Path::new("E:/proj/build");
        let ctx = Ctx { doc, dir, out, aux: out, ws: Path::new("E:/proj") };
        assert_eq!(aux_tool_base_arg(&ctx), "../build/main");
    }

    /// M1-15f：Windows 反斜杠路径下 -output-directory 产出相对 cwd 的纯 ASCII 路径
    /// （不再传含中文/绝对路径导致 CRT putenv 失败）
    #[test]
    fn output_dir_flags_use_forward_slashes_on_windows_paths() {
        let doc = Path::new("E:\\proj\\main.tex");
        let dir = Path::new("E:\\proj");
        let out = Path::new("E:\\proj\\build");
        let ctx = Ctx { doc, dir, out, aux: out, ws: dir };
        let flags = output_dir_flags(&ctx);
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0], "-output-directory=build");
        // 占位符必须全部展开，不允许 % 残留
        assert!(!flags[0].contains('%'));
    }

    /// M2：内置兜底流程的引擎步必须是真实引擎名（跟随当前生效引擎），
    /// 而不是抽象的 "latex"；auto 兜底到 xelatex。
    #[test]
    fn builtin_recipes_use_real_engine_names() {
        let direct_steps = |engine: &str| {
            let rs = builtin_recipes(engine);
            let r = rs.iter().find(|r| r.name == "engine-direct").unwrap();
            recipe_step_names(r).join(",")
        };
        assert_eq!(
            direct_steps("pdflatex"),
            "pdflatex,biber,pdflatex,pdflatex"
        );
        assert_eq!(
            direct_steps("lualatex"),
            "lualatex,biber,lualatex,lualatex"
        );
        assert_eq!(
            direct_steps("auto"),
            "xelatex,biber,xelatex,xelatex"
        );
        let rs = builtin_recipes("xelatex");
        let lmk = rs.iter().find(|r| r.name == "latexmk").unwrap();
        assert_eq!(recipe_step_names(lmk).join(","), "latexmk");
    }

    /// repeat.untilStable 只重跑引擎步；latexmk 自行循环、辅助工具不重跑。
    #[test]
    fn engine_tool_tokens_recognized() {
        for name in ["latex", "xelatex", "pdflatex", "lualatex"] {
            assert!(is_engine_tool(name), "{name} 应算引擎步");
        }
        for name in ["latexmk", "biber", "bibtex", "makeglossaries"] {
            assert!(!is_engine_tool(name), "{name} 不应算引擎步");
        }
    }

    /// M1-18b：latest-wins 状态机——新任务顶掉旧任务后，旧任务必须被判为「取消」，
    /// 且旧任务的取消标记不得误伤新任务。
    #[test]
    fn latest_wins_supersedes_previous_job() {
        let st = CompileState::default();

        // 第一个任务
        let first = st.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        assert_eq!(st.running.swap(first, Ordering::SeqCst), 0); // 之前空闲
        assert!(!st.is_stale(first));
        assert!(!st.is_cancelled(first));

        // 第二个任务顶替（模拟 compile_project 的 swap）
        let second = st.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        assert_ne!(first, second);
        assert_eq!(st.running.swap(second, Ordering::SeqCst), first);
        st.cancel_seq.store(0, Ordering::SeqCst); // 新一轮清取消标记

        assert!(st.is_stale(first), "旧任务应被判定为过期");
        assert!(st.is_cancelled(first), "过期任务等价于取消");
        assert!(!st.is_stale(second));
        assert!(!st.is_cancelled(second), "旧任务的取消不应误伤新任务");

        // 用户取消只作用于「当前」任务
        st.cancel_seq.store(second, Ordering::SeqCst);
        assert!(st.is_cancelled(second));
        st.cancel_seq.store(0, Ordering::SeqCst);

        // 收尾：只有当前任务能归还 slot（旧任务的 CAS 必须失败）
        assert!(st
            .running
            .compare_exchange(first, 0, Ordering::SeqCst, Ordering::SeqCst)
            .is_err());
        assert!(st
            .running
            .compare_exchange(second, 0, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok());
        assert_eq!(st.running.load(Ordering::SeqCst), 0);
    }

    /// 槽位按任务代号归属：非本任务的子进程不会被本任务取走/误杀
    #[test]
    fn child_slot_is_generation_scoped() {
        let st = CompileState::default();
        // 空槽：按代号取也取不到，且不 panic
        assert!(st.take_child(Some(7)).is_none());
        assert!(st.take_child(None).is_none());
    }

    #[test]
    fn detect_returns_consistent_result() {
        // 纯核心：不注入受管目录（which 仍可能命中本机 TeX，因此只验自洽性）
        let info = detect_tex_distribution_in(&[]);
        // 结果自洽：found 与 engines 一致
        assert_eq!(info.found, !info.engines.is_empty());
        if info.found {
            // 有引擎时必须给出发行版与推荐引擎
            assert_ne!(info.distribution, "None");
            assert_eq!(info.recommended, "xelatex");
            // 推荐引擎若可用，应出现在列表中；本机装了 TeX 时推荐引擎必须在列表里
            if info.engines.contains(&"xelatex".to_string()) {
                assert!(info.version.is_some(), "有 xelatex 时应解析出版本");
            }
        }
    }

    #[test]
    fn parses_latexmk_run_number() {
        assert_eq!(parse_run_number("Run number 2 of rule 'xelatex'"), Some(2));
        assert_eq!(parse_run_number("Run number 10 of rule 'biber'"), Some(10));
        assert_eq!(parse_run_number("Latexmk: Nothing to do"), None);
    }

    #[test]
    fn missing_engine_not_reported() {
        // 不存在的可执行文件不应被 find_engine 找到（含空目录列表与进程 PATH 回退）
        assert!(find_engine("definitely_not_a_tex_engine_xyz", &[]).is_none());
    }

    #[test]
    fn splits_path_list_and_dedups() {
        // M0-15a：注册表 PATH 合并用的解析（Windows 分号，去引号/空白/重复）
        let dirs = split_path_list(r#"C:\TeX\bin;"C:\Program Files\MiKTeX\bin";C:\TeX\bin"#);
        assert_eq!(dirs.len(), 2);
        assert_eq!(dirs[0], std::path::PathBuf::from(r"C:\TeX\bin"));
        assert!(split_path_list("   ;\t;a").len() == 1);
    }

    #[test]
    fn parse_version_line_favors_distro_mark() {
        // M0-15a 冒烟反馈：优先括号里的发行版标记，而不是引擎版本号（只留版本号本身）
        assert_eq!(
            parse_version_line("XeTeX 3.141592653-2.6-0.999996 (TeX Live 2025)"),
            Some("2025".to_string())
        );
        assert_eq!(
            parse_version_line("XeTeX 3.141592653-2.6-0.999996 (MiKTeX 25.1)"),
            Some("25.1".to_string())
        );
        // 无标记时回退旧逻辑
        assert_eq!(
            parse_version_line("MiKTeX-mt 25.1"),
            Some("25.1".to_string())
        );
    }

    #[test]
    fn compile_step_payload_matches_frontend_protocol() {
        let p = step_progress(7, "engine-direct", "xelatex", 1, 4, false, 0);
        let v = serde_json::to_value(p).unwrap();
        // 字段名/数量必须与 src/types/compile.ts CompileStepProgress 完全一致
        assert_eq!(v.as_object().unwrap().len(), 7);
        assert_eq!(v["seq"], 7);
        assert_eq!(v["recipe"], "engine-direct");
        assert_eq!(v["tool"], "xelatex");
        assert_eq!(v["index"], 1);
        assert_eq!(v["total"], 4);
        assert_eq!(v["rerun"], false);
        assert_eq!(v["skipped"], 0);
    }

    #[test]
    fn engine_direct_chip_counts_four_steps() {
        // 用户示例流程：XeLaTeX → biber（有 .bcf 才跑）→ XeLaTeX → XeLaTeX
        let r = builtin_recipes("xelatex")
            .into_iter()
            .find(|r| r.name == "engine-direct")
            .unwrap();
        assert_eq!(r.tools.len(), 4);
        assert!(matches!(&r.tools[1], RecipeStep::Detailed(d) if d.when.is_some()));
        let total = r.tools.len() as u32;
        let first = step_progress(1, &r.name, "xelatex", 1, total, false, 0);
        assert_eq!((first.index, first.total, first.skipped), (1, 4, 0));
        // biber 条件不满足时跳号到 3/4，skipped 记 1 供 tooltip 解释
        let third = step_progress(1, &r.name, "xelatex", 3, total, false, 1);
        assert_eq!((third.index, third.total, third.skipped), (3, 4, 1));
        let rerun = step_progress(2, &r.name, "xelatex", 1, total, true, 1);
        assert!(rerun.rerun);
    }
}
