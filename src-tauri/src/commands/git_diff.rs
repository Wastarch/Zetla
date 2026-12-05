// Git 客户端集成 · D2：diff 精算内容层（双向物化 + 内容寻址缓存 + 独立编译通道）
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §5 / §9。
// 硬约束：
//   ① before/after 两侧内容都从 Git 对象库导出（临时 index + checkout-index），
//      不复制工作区、不注册 worktree —— 不动用户索引、不留 .git/worktrees 垃圾；
//   ② 物化产物落 <git-dir>/zetla/review/<hash(sessionId)>/<side>/，git 永不索引 .git 内部；
//   ③ 编译走 compile::run_diff_job（独立任务位 + diff_compile_* 事件），主编译不受影响；
//   ④ 缓存 key = 引擎 + 实际流程名 + 主文件 + 文件树内容 hash，不含 commit/branch
//      —— 同内容（Git 或未来 AI 沙箱）必然命中同一份 PDF；
//   ⑤ git 一律参数数组、禁交互凭据、输出封顶；错误转成前端可直接展示的字符串。
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

use super::compile::{
    self, CompileResult, CompileState, DiffCompileSpec, DiffFinished, EV_DIFF_FINISHED,
};
use super::git::{find_git, run_captured, GitError, LOCAL_TIMEOUT};

/// 单侧内容 hash 的文件数 / 总字节上限：超限则本次不走缓存（照常编译，只是不落缓存）
const MAX_HASH_FILES: usize = 20_000;
const MAX_HASH_BYTES: u64 = 512 * 1024 * 1024;
/// 缓存 key 前缀：格式变更（如纳入 TeX 版本）时递增，旧目录自然失效
/// v2：修正「主文件传绝对路径导致两侧都编译真实工作区」的串侧 bug，并让 key 里的主文件
///     改为项目根相对（v1 存的是绝对路径，跨机器/改路径都不命中）。v1 落盘内容不可信，整体弃用。
const CACHE_SALT: &[u8] = b"zetla-diff-cache-v2\0";

/// 编译产物 / 辅助文件后缀：不进内容 hash（同内容不同遍数不该换 key）
const AUX_SUFFIXES: &[&str] = &[
    ".aux",
    ".log",
    ".out",
    ".toc",
    ".lof",
    ".lot",
    ".fls",
    ".fdb_latexmk",
    ".synctex.gz",
    ".synctex",
    ".bbl",
    ".blg",
    ".nav",
    ".snm",
    ".vrb",
    ".idx",
    ".ind",
    ".ilg",
    ".bcf",
    ".run.xml",
];

/// 精算的一侧
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Side {
    Before,
    After,
}

impl Side {
    fn parse(raw: &str) -> Result<Side, String> {
        match raw {
            "before" => Ok(Side::Before),
            "after" => Ok(Side::After),
            other => Err(format!("未知的 diff 侧：{other}（只接受 before / after）")),
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Side::Before => "before",
            Side::After => "after",
        }
    }
}

/// 端点：决定两侧取哪两份内容——必须与 git_diff_hunks 同口径，
/// 否则部分暂存时 PDF 对照的旧侧与源码 hunk 的旧侧不是同一份内容。
#[derive(Clone, PartialEq, Eq, Debug)]
enum Endpoint {
    /// 工作区 vs 暂存区（`git diff`）：before = 暂存区内容
    Worktree,
    /// 暂存区 vs HEAD（`git diff --cached`）：before = HEAD 内容
    Index,
    /// U2b：提交 vs 第一父提交。before = 父 tree（根提交为空树），after = 该提交 tree。
    /// 两侧都来自 Git 对象库，与工作区/暂存区的脏状态无关。
    Commit { base: Option<String>, target: String },
}

impl Endpoint {
    fn parse(raw: &str, base_oid: Option<&str>, target_oid: Option<&str>) -> Result<Endpoint, String> {
        match raw {
            "worktree-vs-head" => Ok(Endpoint::Worktree),
            "index-vs-head" => Ok(Endpoint::Index),
            "commit-vs-parent" => {
                let target = target_oid
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "提交 PDF 对照缺少 targetOid".to_string())?;
                super::git::validate_oid(target)
                    .map_err(|e| e.message)?;
                let base = match base_oid.filter(|s| !s.is_empty()) {
                    Some(oid) => {
                        super::git::validate_oid(oid).map_err(|e| e.message)?;
                        Some(oid.to_string())
                    }
                    // 根提交：没有父提交，before 侧为空树
                    None => None,
                };
                Ok(Endpoint::Commit {
                    base,
                    target: target.to_string(),
                })
            }
            other => Err(format!("未知的 diff 端点：{other}")),
        }
    }

    fn as_str(&self) -> &'static str {
        match self {
            Endpoint::Worktree => "worktree-vs-head",
            Endpoint::Index => "index-vs-head",
            Endpoint::Commit { .. } => "commit-vs-parent",
        }
    }

    /// 缓存别名：提交端点必须把 oid 纳入 key，避免不同提交的快照误命中同一份产物；
    /// 工作区/暂存区端点沿用纯内容 key（同内容必然同 PDF），返回 None 保持旧缓存有效。
    fn cache_scope(&self) -> Option<String> {
        match self {
            // 前缀直接用 as_str()：端点名只在 as_str 里写一份，避免缓存 key 与协议漂移
            Endpoint::Commit { base, target } => Some(format!(
                "{}:{}:{}",
                self.as_str(),
                base.as_deref().unwrap_or("root"),
                target
            )),
            _ => None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffMaterialize {
    pub side: String,
    /// 物化目录绝对路径（前端据此拼主文件绝对路径）
    pub dir: String,
    /// 该侧内容为空（空仓库 / 空暂存区）：前端提示而不是当编译错误
    pub empty: bool,
    pub files: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffCompileAck {
    /// true = 命中内容缓存，result 已带回（不必等事件）
    pub cached: bool,
    pub result: Option<CompileResult>,
}

/// 精算编译状态：每 (session, side) 一条独立任务位 + 一条全局串行队列。
/// 串行的理由：双侧同时 latexmk 会把 CPU 抢干，且结果并不更快；
/// 独立任务位的理由：before/after 是两条通道，任何一侧的取消/重触发都只能影响自己。
#[derive(Default)]
pub struct DiffCompileState {
    lanes: Mutex<HashMap<String, Arc<CompileState>>>,
    queue: Arc<tokio::sync::Mutex<()>>,
}

impl DiffCompileState {
    fn lane(&self, key: &str) -> Arc<CompileState> {
        let mut guard = match self.lanes.lock() {
            Ok(g) => g,
            Err(poison) => poison.into_inner(),
        };
        guard
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(CompileState::default()))
            .clone()
    }

    /// 会话清理时连同任务位一起丢掉（避免长期开着的应用里 session 表无限增长）
    fn drop_session(&self, session_id: &str) {
        let mut guard = match self.lanes.lock() {
            Ok(g) => g,
            Err(poison) => poison.into_inner(),
        };
        for side in ["before", "after"] {
            if let Some(st) = guard.remove(&lane_key(session_id, side)) {
                st.cancel_current();
            }
        }
    }
}

fn lane_key(session_id: &str, side: &str) -> String {
    format!("{session_id}:{side}")
}

// ── git 执行 ────────────────────────────────────────────────────

fn err_text(e: GitError) -> String {
    if e.stderr.is_empty() {
        e.message
    } else {
        format!("{}（{}）", e.message, e.stderr)
    }
}

fn io_err(what: &str, path: &Path, e: std::io::Error) -> String {
    format!("{what} {} 失败：{e}", path.display())
}

/// 跑一条 git：参数数组、禁交互、`core.autocrlf=false` 关闭行尾转换
/// （物化内容必须与平台配置无关，否则同一 commit 在不同机器上 hash 不同、缓存互相打不中）。
/// 带 `_at` 的版本显式收可执行文件路径 —— 纯函数化后 Rust 单测能直接跑真实 git。
fn run_git_at(
    exe: &Path,
    root: &Path,
    args: &[&str],
    index: Option<&Path>,
) -> Result<Vec<u8>, String> {
    if !root.is_dir() {
        return Err(format!("项目目录不存在或不是目录：{}", root.display()));
    }
    let mut cmd = Command::new(exe);
    cmd.current_dir(root)
        .args([
            "-c",
            "core.quotepath=false",
            "-c",
            "color.ui=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(idx) = index {
        cmd.env("GIT_INDEX_FILE", idx);
    }
    let label = format!("git {}", args.first().copied().unwrap_or(""));
    let out = run_captured(&mut cmd, None, LOCAL_TIMEOUT).map_err(|e| e.describe(&label))?;
    if !out.status.success() {
        let e = GitError {
            message: format!(
                "git {} 失败（退出码 {}）",
                args.first().copied().unwrap_or(""),
                out.status.code().unwrap_or(-1)
            ),
            command: args.join(" "),
            exit_code: out.status.code(),
            stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
            conflicts: Vec::new(),
            operation: None,
            timed_out: false,
            kind: None,
        };
        return Err(err_text(e));
    }
    Ok(out.stdout)
}

fn run_git(
    app: &AppHandle,
    root: &Path,
    args: &[&str],
    index: Option<&Path>,
) -> Result<Vec<u8>, String> {
    let exe = find_git(app).ok_or_else(|| "未检测到 git，请先安装 Git 并重启应用".to_string())?;
    run_git_at(&exe, root, args, index)
}

/// 只看成败的 git（如 `rev-parse --verify HEAD` 探测空仓库）
fn git_ok_at(exe: &Path, root: &Path, args: &[&str]) -> bool {
    run_git_at(exe, root, args, None).is_ok()
}

fn git_dir(app: &AppHandle, root: &Path) -> Result<PathBuf, String> {
    let raw = run_git(app, root, &["rev-parse", "--absolute-git-dir"], None)?;
    let text = String::from_utf8_lossy(&raw).trim().to_string();
    if text.is_empty() {
        return Err("无法解析 git 目录（可能不是 Git 仓库）".to_string());
    }
    // git 返回的是正斜杠路径；Windows 上 PathBuf 直接可用，但统一成分隔符便于比较
    Ok(PathBuf::from(text.replace('/', std::path::MAIN_SEPARATOR_STR)))
}

/// 会话目录名：sessionId 含 `:` 与 `/`，必须 hash 成安全目录名（同时避免大小写/长路径问题）
fn review_dir_name(session_id: &str) -> String {
    let mut h = Sha256::new();
    h.update(session_id.as_bytes());
    hex::encode(h.finalize())[..16].to_string()
}

fn review_root(app: &AppHandle, root: &Path, session_id: &str) -> Result<PathBuf, String> {
    Ok(git_dir(app, root)?
        .join("zetla")
        .join("review")
        .join(review_dir_name(session_id)))
}

/// 两侧内容物化：`base` = 会话目录（`<git-dir>/zetla/review/<hash>`）。
/// 返回 (物化目录, 文件数)；调用方负责把主文件拼进去。
fn materialize_at(
    exe: &Path,
    root: &Path,
    base: &Path,
    side: Side,
    endpoint: &Endpoint,
) -> Result<(PathBuf, u32), String> {
    let dir = base.join(side.as_str());
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| io_err("清理旧物化目录", &dir, e))?;
    }
    fs::create_dir_all(&dir).map_err(|e| io_err("创建物化目录", &dir, e))?;

    // 临时 index 放会话目录（不在 checkout 前缀里，git add -A 看不到它）
    let index = base.join(format!(".{}.index", side.as_str()));
    let _ = fs::remove_file(&index);
    let prefix = format!("--prefix={}/", dir.to_string_lossy().replace('\\', "/"));
    let head = git_ok_at(exe, root, &["rev-parse", "--verify", "HEAD"]);

    let done = match (side, endpoint, head) {
        // 暂存区内容：直接读真实 index（不传 GIT_INDEX_FILE），不写不删用户索引
        (Side::Before, Endpoint::Worktree, _) => {
            run_git_at(exe, root, &["checkout-index", "-a", "-f", &prefix], None)
        }
        // 空仓库没有 HEAD：before 侧就是「什么都没有」
        (Side::Before, Endpoint::Index, false) => Ok(Vec::new()),
        (Side::Before, Endpoint::Index, true) => {
            run_git_at(exe, root, &["read-tree", "HEAD"], Some(&index))
                .and_then(|_| run_git_at(exe, root, &["checkout-index", "-a", "-f", &prefix], Some(&index)))
        }
        // U2b：提交对照的两侧都从 Git 对象库导出。oid 已在 Endpoint::parse 里做过
        // 严格十六进制校验，不会出现 --foo 参数注入；根提交的父侧为空树。
        (side, Endpoint::Commit { base, target }, _) => {
            let tree = match side {
                Side::Before => base.as_deref(),
                Side::After => Some(target.as_str()),
            };
            match tree {
                None => Ok(Vec::new()),
                Some(oid) => {
                    let treeish = format!("{oid}^{{tree}}");
                    run_git_at(exe, root, &["read-tree", &treeish], Some(&index)).and_then(|_| {
                        run_git_at(exe, root, &["checkout-index", "-a", "-f", &prefix], Some(&index))
                    })
                }
            }
        }
        // 工作区快照：临时 index = HEAD 树（或空树）+ add -A，再 checkout-index
        (Side::After, _, has_head) => {
            let seeded = if has_head {
                run_git_at(exe, root, &["read-tree", "HEAD"], Some(&index))
            } else {
                run_git_at(exe, root, &["read-tree", "--empty"], Some(&index))
            };
            seeded
                .and_then(|_| run_git_at(exe, root, &["add", "-A"], Some(&index)))
                .and_then(|_| run_git_at(exe, root, &["checkout-index", "-a", "-f", &prefix], Some(&index)))
        }
    };
    let _ = fs::remove_file(&index);
    done?;
    let files = count_files(&dir);
    Ok((dir, files))
}

/// 命令侧入口：解析会话目录后交给 `materialize_at`
fn materialize(
    app: &AppHandle,
    root: &Path,
    session_id: &str,
    side: Side,
    endpoint: &Endpoint,
) -> Result<DiffMaterialize, String> {
    let exe = find_git(app).ok_or_else(|| "未检测到 git，请先安装 Git 并重启应用".to_string())?;
    let base = review_root(app, root, session_id)?;
    let (dir, files) = materialize_at(&exe, root, &base, side, endpoint)?;
    Ok(DiffMaterialize {
        side: side.as_str().to_string(),
        dir: dir.to_string_lossy().to_string(),
        empty: files == 0,
        files,
    })
}

fn count_files(dir: &Path) -> u32 {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .count() as u32
}

// ── 内容 hash / 缓存 ────────────────────────────────────────────

/// 辅助文件判定：与主内容无关的编译产物。`.pdf` 不在此列（插图可能是 pdf）。
fn is_aux_file(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    if lower.ends_with(".ds_store") || lower.ends_with("thumbs.db") {
        return true;
    }
    AUX_SUFFIXES.iter().any(|s| lower.ends_with(s))
}

/// 目录内容 hash：文件按相对路径排序后逐个喂入（路径 + 长度 + 字节），
/// 与遍历顺序、时间戳无关；辅助文件与 `.git` 不参与。
fn hash_tree(dir: &Path) -> Option<(String, u32)> {
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut total = 0u64;
    for entry in walkdir::WalkDir::new(dir).into_iter().filter_map(Result::ok) {
        if !entry.file_type().is_file() {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(dir)
            .ok()?
            .to_string_lossy()
            .replace('\\', "/");
        if rel.starts_with(".git/") || is_aux_file(&rel) {
            continue;
        }
        total += entry.metadata().ok()?.len();
        if files.len() >= MAX_HASH_FILES || total > MAX_HASH_BYTES {
            return None;
        }
        files.push((rel, entry.path().to_path_buf()));
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = Sha256::new();
    for (rel, path) in &files {
        let bytes = fs::read(path).ok()?;
        h.update(rel.as_bytes());
        h.update([0u8]);
        h.update((bytes.len() as u64).to_le_bytes());
        h.update(&bytes);
    }
    Some((hex::encode(h.finalize()), files.len() as u32))
}

/// 把主文件路径归一成「项目根相对 + 正斜杠」。
///
/// 为什么必须做：前端传的 `ProjectTree.mainFile` 是**绝对路径**（`project.rs::config_main_file`
/// 返回 `root.join(mf)`），而 `Path::join` 遇到绝对路径会**丢掉前面的物化目录** ——
/// 于是 before / after 两侧都去编译真实工作区里的同一个文件，PDF 一左一右看着一样、
/// 缓存还把「按物化内容算出的 key」配上「真实工作区的产物」（串侧 + 缓存污染）。
/// 这里统一剥掉项目根前缀，并拒绝任何逃出项目根的写法。
fn project_rel(root: &Path, main_file: &str) -> Result<String, String> {
    let raw = main_file.trim().replace('\\', "/");
    if raw.is_empty() {
        return Err("主文件不能为空".to_string());
    }
    let has_drive = raw.len() >= 3
        && raw.as_bytes()[1] == b':'
        && raw.as_bytes()[0].is_ascii_alphabetic()
        && raw.as_bytes()[2] == b'/';
    let rel = if raw.starts_with('/') || has_drive {
        let root_posix = root.to_string_lossy().replace('\\', "/");
        let root_posix = root_posix.trim_end_matches('/');
        let head = raw.get(..root_posix.len()).unwrap_or_default();
        let rest = raw.get(root_posix.len()..).unwrap_or_default();
        // rest 必须以分隔符开头：否则 E:\proj2\x 会被当成 E:\proj 的子路径
        if root_posix.is_empty() || !head.eq_ignore_ascii_case(root_posix) || !rest.starts_with('/') {
            return Err(format!("主文件必须位于项目根内：{main_file}"));
        }
        rest.trim_start_matches('/').to_string()
    } else {
        raw
    };
    if rel.is_empty() || rel.split('/').any(|s| s.is_empty() || s == "..") {
        return Err(format!("主文件路径不合法：{main_file}"));
    }
    Ok(rel)
}

/// 缓存 key：内容 hash 可用时才返回（不可用 = 本次不缓存，仍照常编译）
fn cache_key(
    engine: &str,
    recipe: &str,
    main_rel: &str,
    digest: Option<&str>,
    scope: Option<&str>,
) -> Option<String> {
    let digest = digest?;
    let mut h = Sha256::new();
    h.update(CACHE_SALT);
    h.update(engine.as_bytes());
    h.update([0u8]);
    h.update(recipe.as_bytes());
    h.update([0u8]);
    h.update(main_rel.replace('\\', "/").as_bytes());
    h.update([0u8]);
    h.update(digest.as_bytes());
    // 工作区/暂存区端点传 None：保持 v2 的纯内容 key（同内容跨端点可复用）。
    // 提交端点传 base/target oid：快照按提交隔离，绝不与工作区产物串台。
    if let Some(scope) = scope {
        h.update([0u8]);
        h.update(scope.as_bytes());
    }
    Some(hex::encode(h.finalize())[..24].to_string())
}

fn cache_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .or_else(|_| app.path().cache_dir().map(|d| d.join("Zetla")))
        .map_err(|e| format!("解析缓存目录失败：{e}"))?;
    Ok(base.join("diff-cache"))
}

/// 命中判定：标记文件 + 产物 PDF 都在才算命中（失败编译留下的半成品不会被当命中）
fn cache_hit(dir: &Path, stem: &str) -> Option<CompileResult> {
    if !dir.join("ok").is_file() {
        return None;
    }
    let pdf = dir.join("out").join(format!("{stem}.pdf"));
    if !pdf.is_file() {
        return None;
    }
    let log = dir.join("out").join(format!("{stem}.log"));
    Some(CompileResult {
        status: "ok".to_string(),
        pdf_path: Some(pdf.to_string_lossy().to_string()),
        errors: Vec::new(),
        log_path: log.is_file().then(|| log.to_string_lossy().to_string()),
        passes: 0,
        duration_ms: 0,
    })
}

fn write_cache_marker(dir: &Path, engine: &str, recipe: &str, files: u32) {
    let marker = serde_json::json!({
        "engine": engine,
        "recipe": recipe,
        "files": files,
    });
    if let Err(e) = fs::write(dir.join("ok"), marker.to_string()) {
        // 标记写不进去 = 下次不命中，只是白编译一次，不必打断用户
        eprintln!("[diff-cache] 写标记失败 {}: {e}", dir.display());
    }
}

// ── 命令 ────────────────────────────────────────────────────────

/// 物化一侧内容（before = 暂存区/HEAD，after = 工作区快照）
#[tauri::command]
pub async fn git_materialize(
    app: AppHandle,
    root: String,
    session_id: String,
    side: String,
    endpoint: String,
    base_oid: Option<String>,
    target_oid: Option<String>,
) -> Result<DiffMaterialize, String> {
    let side = Side::parse(&side)?;
    let endpoint = Endpoint::parse(&endpoint, base_oid.as_deref(), target_oid.as_deref())?;
    materialize(&app, Path::new(&root), &session_id, side, &endpoint)
}

/// 编译一侧内容：命中缓存直接回执（<1s），否则后台跑并走 `diff_compile_*` 事件
#[tauri::command]
pub async fn diff_compile(
    app: AppHandle,
    state: State<'_, Arc<DiffCompileState>>,
    root: String,
    session_id: String,
    side: String,
    main_file: String,
    engine: Option<String>,
    recipe: Option<String>,
    endpoint: Option<String>,
    base_oid: Option<String>,
    target_oid: Option<String>,
) -> Result<DiffCompileAck, String> {
    let side = Side::parse(&side)?;
    let endpoint = Endpoint::parse(
        endpoint.as_deref().unwrap_or(Endpoint::Worktree.as_str()),
        base_oid.as_deref(),
        target_oid.as_deref(),
    )?;
    let scope = endpoint.cache_scope();
    let root_path = PathBuf::from(&root);
    // 前端给的是绝对路径（见 project_rel 注释）：必须先归一，否则 src.join(绝对) 会丢掉物化目录
    let main_rel = project_rel(&root_path, &main_file)?;
    let main_abs = Path::new(&main_rel);

    let base = review_root(&app, &root_path, &session_id)?;
    let src = base.join(side.as_str());
    if !src.is_dir() {
        return Err("该侧内容尚未物化，请先调用 git_materialize".to_string());
    }
    let main_at = src.join(main_abs);
    if !main_at.starts_with(&src) || !main_at.is_file() {
        return Err(format!(
            "物化目录里没有主文件：{main_rel}（主文件可能未提交 / 被 .gitignore 排除）"
        ));
    }
    let stem = main_abs
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| format!("主文件名不合法：{main_rel}"))?;

    let engine = engine.unwrap_or_else(|| "xelatex".to_string());
    let recipe_name = compile::resolve_recipe_name(&app, &engine, recipe.as_deref());
    let digest = hash_tree(&src);
    let key_dir = cache_key(
        &engine,
        &recipe_name,
        &main_rel,
        digest.as_ref().map(|(h, _)| h.as_str()),
        scope.as_deref(),
    )
    .map(|key| cache_root(&app).map(|d| d.join(key)))
    .transpose()?;

    // 命中：直接回执，不占任务位、不发事件（前端拿 result 就走）
    if let Some(dir) = &key_dir {
        if let Some(result) = cache_hit(dir, &stem) {
            return Ok(DiffCompileAck {
                cached: true,
                result: Some(result),
            });
        }
    }

    let out_dir = match &key_dir {
        Some(dir) => dir.join("out"),
        // 超限内容不缓存：产物落会话目录，避免直接写进用户项目
        None => base.join("build").join(side.as_str()),
    };
    fs::create_dir_all(&out_dir).map_err(|e| io_err("创建输出目录", &out_dir, e))?;

    let st = state.inner().clone();
    let lane = st.lane(&lane_key(&session_id, side.as_str()));
    let (seq, prev) = lane.claim();
    if prev != 0 {
        lane.kill_child(Some(prev));
    }

    let spec = DiffCompileSpec {
        session_id: session_id.clone(),
        side: side.as_str().to_string(),
        seq,
        // 工作区根 = 该侧物化目录：Recipe 里的 %WS% 也只该看见这份快照，绝不回指真实项目
        root: src.clone(),
        main: main_at,
        out: out_dir,
        engine: engine.clone(),
        recipe,
    };
    let queue = st.queue.clone();
    let files = digest.as_ref().map(|(_, n)| *n).unwrap_or(0);
    let stem_for_hit = stem.clone();
    tauri::async_runtime::spawn(async move {
        // 全局串行：before/after 排队跑，互不取消也互不抢 CPU
        let _guard = queue.lock().await;
        // 排队期间被同侧更新请求顶掉 → 静默退出（不 emit，避免覆盖新任务状态）
        if lane.is_stale(seq) {
            return;
        }
        // 排队期间别人可能已经把同一份内容编完了（同内容不同会话）：再查一次缓存，
        // 省掉一整轮 latexmk。命中仍走 finished 事件并标 cached=true。
        if let Some(dir) = key_dir.as_ref() {
            if let Some(result) = cache_hit(dir, &stem_for_hit) {
                if lane.release(seq) {
                    let _ = app.emit(
                        EV_DIFF_FINISHED,
                        DiffFinished {
                            session_id: spec.session_id.clone(),
                            side: spec.side.clone(),
                            cached: true,
                            result,
                        },
                    );
                }
                return;
            }
        }
        let result = compile::run_diff_job(&app, &lane, &spec).await;
        // 只有成功才落标记：失败留下的半成品不会被下次当命中
        if result.status == "ok" {
            if let Some(dir) = key_dir.as_ref() {
                fs::create_dir_all(dir).ok();
                write_cache_marker(dir, &engine, &recipe_name, files);
            }
        }
        if lane.release(seq) {
            lane.kill_child(Some(seq));
            let _ = app.emit(
                EV_DIFF_FINISHED,
                DiffFinished {
                    session_id: spec.session_id.clone(),
                    side: spec.side.clone(),
                    cached: false,
                    result,
                },
            );
        }
    });

    Ok(DiffCompileAck {
        cached: false,
        result: None,
    })
}

/// 取消某一侧的精算编译（不影响另一侧，也不影响主编译）
#[tauri::command]
pub fn cancel_diff_compile(
    state: State<'_, Arc<DiffCompileState>>,
    session_id: String,
    side: String,
) -> Result<(), String> {
    let side = Side::parse(&side)?;
    let lane = state.inner().lane(&lane_key(&session_id, side.as_str()));
    if lane.cancel_current() {
        Ok(())
    } else {
        Err("当前没有正在跑的精算编译".to_string())
    }
}

/// 清掉一个会话的物化目录与任务位（关标签页时调；失败静默——用户占用文件很常见）
#[tauri::command]
pub async fn diff_review_cleanup(
    app: AppHandle,
    state: State<'_, Arc<DiffCompileState>>,
    root: String,
    session_id: String,
) -> Result<(), String> {
    state.inner().drop_session(&session_id);
    let dir = review_root(&app, Path::new(&root), &session_id)?;
    if dir.is_dir() {
        let _ = fs::remove_dir_all(&dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 前端 `ProjectTree.mainFile` 是绝对路径：不归一就会让两侧编译同一个真实工作区文件
    #[test]
    fn project_rel_strips_root_and_blocks_escape() {
        let root = Path::new(r"E:\测试\test");
        assert_eq!(project_rel(root, r"E:\测试\test\main.tex").unwrap(), "main.tex");
        assert_eq!(
            project_rel(root, r"e:\测试\test\chap\a.tex").unwrap(),
            "chap/a.tex",
            "盘符/根前缀大小写不敏感，且统一成正斜杠"
        );
        assert_eq!(
            project_rel(root, "E:/测试/test/main.tex").unwrap(),
            "main.tex",
            "已经是 POSIX 风格也要认"
        );
        assert_eq!(project_rel(root, "main.tex").unwrap(), "main.tex");
        assert_eq!(
            project_rel(root, r".\chap\a.tex").unwrap(),
            "./chap/a.tex",
            "显式 ./ 不在禁止列表（Path::join 会自行消解），保留原样"
        );
        // 逃出项目根的各种写法都必须拒绝，而不是「拼在物化目录后面凑巧能用」
        assert!(project_rel(root, r"D:\别处\main.tex").is_err(), "根外绝对路径");
        assert!(project_rel(root, r"E:\测试\test2\main.tex").is_err(), "同前缀兄弟目录");
        assert!(project_rel(root, r"..\main.tex").is_err());
        assert!(project_rel(root, r"chap\..\..\main.tex").is_err());
        assert!(project_rel(root, "  ").is_err());
        assert!(project_rel(root, "/main.tex").is_err(), "POSIX 绝对路径无从判定根");

        // 关键性质：归一后的相对路径拼回物化目录，cwd 必须仍在该侧目录内
        let src = Path::new(r"E:\p\.git\zetla\review\abc\before");
        let rel = project_rel(Path::new(r"E:\p"), r"E:\p\chap\main.tex").unwrap();
        let main_at = src.join(&rel);
        assert_eq!(main_at.parent().unwrap(), src.join("chap"));
        assert!(main_at.starts_with(src), "绝不能因为 join 丢掉物化目录");
    }

    #[test]
    fn side_and_endpoint_parse_reject_unknown() {
        assert_eq!(Side::parse("before").unwrap(), Side::Before);
        assert_eq!(Side::parse("after").unwrap(), Side::After);
        assert!(Side::parse("Before").is_err(), "大小写敏感：前端只传小写");
        assert!(Side::parse("").is_err());
        assert_eq!(
            Endpoint::parse("worktree-vs-head", None, None).unwrap(),
            Endpoint::Worktree
        );
        assert_eq!(
            Endpoint::parse("index-vs-head", None, None).unwrap(),
            Endpoint::Index
        );
        assert!(Endpoint::parse("worktree", None, None).is_err());

        let oid = "0123456789abcdef0123456789abcdef01234567";
        let commit = Endpoint::parse("commit-vs-parent", Some(oid), Some(oid)).unwrap();
        assert_eq!(
            commit,
            Endpoint::Commit {
                base: Some(oid.to_string()),
                target: oid.to_string()
            }
        );
        let root = Endpoint::parse("commit-vs-parent", Some(""), Some(oid)).unwrap();
        assert_eq!(
            root,
            Endpoint::Commit {
                base: None,
                target: oid.to_string()
            },
            "根提交用空 base 表示空树"
        );
        assert_eq!(commit.as_str(), "commit-vs-parent");
        assert!(Endpoint::parse("commit-vs-parent", Some(oid), None).is_err());
        assert!(Endpoint::parse("commit-vs-parent", Some(oid), Some("--all")).is_err());
        assert!(Endpoint::parse("commit-vs-parent", Some("HEAD"), Some(oid)).is_err());
    }

    #[test]
    fn review_dir_name_is_safe_and_stable() {
        let id = "git:worktree-vs-head:chap/子目录/a.tex";
        let a = review_dir_name(id);
        let b = review_dir_name(id);
        assert_eq!(a, b, "同一 sessionId 必须稳定到同一目录");
        assert_eq!(a.len(), 16);
        assert!(
            a.chars().all(|c| c.is_ascii_hexdigit()),
            "目录名只能是十六进制：{a}"
        );
        assert_ne!(a, review_dir_name("git:index-vs-head:chap/子目录/a.tex"));
    }

    #[test]
    fn aux_files_are_excluded_but_pdf_figures_kept() {
        for aux in [
            "main.aux",
            "main.log",
            "main.synctex.gz",
            "main.fdb_latexmk",
            "sub/chap.toc",
            "main.bbl",
            "main.run.xml",
            "MAIN.AUX",
            ".DS_Store",
        ] {
            assert!(is_aux_file(aux), "应视为辅助文件：{aux}");
        }
        for keep in ["main.tex", "fig/logo.pdf", "chap/a.bib", "refs.bib", "style.cls"] {
            assert!(!is_aux_file(keep), "不应视为辅助文件：{keep}");
        }
    }

    #[test]
    fn cache_key_depends_on_engine_recipe_and_content() {
        let base = cache_key("xelatex", "latexmk", "main.tex", Some("abc"), None);
        assert!(base.is_some());
        assert_eq!(
            base,
            cache_key("xelatex", "latexmk", "main.tex", Some("abc"), None),
            "同输入必须稳定"
        );
        assert_ne!(base, cache_key("pdflatex", "latexmk", "main.tex", Some("abc"), None));
        assert_ne!(base, cache_key("xelatex", "xelatex-only", "main.tex", Some("abc"), None));
        assert_ne!(base, cache_key("xelatex", "latexmk", "chap/main.tex", Some("abc"), None));
        assert_ne!(base, cache_key("xelatex", "latexmk", "main.tex", Some("abd"), None));
        assert!(cache_key("xelatex", "latexmk", "main.tex", None, None).is_none());
        assert_eq!(base.clone().unwrap().len(), 24);

        // U2b：提交端点把 base/target 纳入 key；同内容不同提交绝不互相命中
        let a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let c = "cccccccccccccccccccccccccccccccccccccccc";
        let scope = format!("commit-vs-parent:{a}:{b}");
        let scoped = cache_key("xelatex", "latexmk", "main.tex", Some("abc"), Some(&scope));
        assert_ne!(scoped, base, "提交端点不得命中工作区端点的产物");
        assert_eq!(
            scoped,
            cache_key("xelatex", "latexmk", "main.tex", Some("abc"), Some(&scope))
        );
        assert_ne!(
            scoped,
            cache_key(
                "xelatex",
                "latexmk",
                "main.tex",
                Some("abc"),
                Some(&format!("commit-vs-parent:{a}:{c}"))
            )
        );
        assert_eq!(
            Endpoint::parse("commit-vs-parent", Some(a), Some(b))
                .unwrap()
                .cache_scope(),
            Some(scope)
        );
        assert!(Endpoint::Worktree.cache_scope().is_none());
    }

    #[test]
    fn cache_key_normalizes_windows_separators() {
        assert_eq!(
            cache_key("xelatex", "latexmk", "chap\\main.tex", Some("abc"), None),
            cache_key("xelatex", "latexmk", "chap/main.tex", Some("abc"), None),
            "同一主文件的不同分隔符写法必须命中同一份缓存"
        );
    }

    #[test]
    fn hash_tree_is_order_independent_and_content_sensitive() {
        let dir = std::env::temp_dir().join(format!("zetla-d2-hash-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("chap")).unwrap();
        fs::write(dir.join("a.tex"), b"alpha").unwrap();
        fs::write(dir.join("chap/b.tex"), b"beta").unwrap();
        // 辅助文件：不参与内容 hash
        fs::write(dir.join("a.aux"), b"noise").unwrap();
        fs::write(dir.join("a.log"), b"noise").unwrap();

        let (h1, n1) = hash_tree(&dir).unwrap();
        assert_eq!(n1, 2, "只统计真实内容文件（a.tex / chap/b.tex）");
        // 改动辅助文件不换 key
        fs::write(dir.join("a.aux"), b"other noise").unwrap();
        assert_eq!(hash_tree(&dir).unwrap().0, h1);
        // 改内容换 key
        fs::write(dir.join("chap/b.tex"), b"beta2").unwrap();
        let (h2, _) = hash_tree(&dir).unwrap();
        assert_ne!(h1, h2);
        // 改名换 key（路径参与 hash）
        fs::rename(dir.join("chap/b.tex"), dir.join("chap/c.tex")).unwrap();
        assert_ne!(hash_tree(&dir).unwrap().0, h2);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 真实 git 冒烟用：仓库根 + 会话目录
    fn temp_repo(tag: &str) -> Option<(PathBuf, PathBuf)> {
        let exe = which::which("git").ok()?;
        let root = std::env::temp_dir().join(format!("zetla-d2-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        run_git_at(&exe, &root, &["init", "-q", "."], None).unwrap();
        run_git_at(&exe, &root, &["config", "user.email", "a@b.c"], None).unwrap();
        run_git_at(&exe, &root, &["config", "user.name", "t"], None).unwrap();
        let base = root.join(".git/zetla/review/test");
        fs::create_dir_all(&base).unwrap();
        Some((root, base))
    }

    fn read_text(path: &Path) -> String {
        // Windows 上 checkout 可能带 CRLF；断言只关心内容，不关心行尾
        fs::read_to_string(path).unwrap().replace("\r\n", "\n")
    }

    #[test]
    fn materialize_splits_staged_and_worktree_content() {
        let Some((root, base)) = temp_repo("split") else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let exe = which::which("git").unwrap();
        fs::write(root.join("main.tex"), "v1\n").unwrap();
        fs::create_dir_all(root.join("chap")).unwrap();
        fs::write(root.join("chap/part.tex"), "part\n").unwrap();
        run_git_at(&exe, &root, &["add", "."], None).unwrap();
        run_git_at(&exe, &root, &["commit", "-qm", "init"], None).unwrap();

        // 工作区改一行 + 新增未跟踪文件
        fs::write(root.join("main.tex"), "v2\n").unwrap();
        fs::write(root.join("新建.tex"), "new\n").unwrap();
        let status_before = run_git_at(&exe, &root, &["status", "--porcelain"], None).unwrap();

        // before（worktree 端点）= 暂存区内容 = 提交内容
        let (before_dir, n) =
            materialize_at(&exe, &root, &base, Side::Before, &Endpoint::Worktree).unwrap();
        assert_eq!(n, 2, "before 只有两个已跟踪文件");
        assert_eq!(read_text(&before_dir.join("main.tex")), "v1\n");
        assert!(!before_dir.join("新建.tex").exists(), "未跟踪文件不进 before");

        // after = 工作区快照：改动 + 未跟踪文件
        let (after_dir, n2) =
            materialize_at(&exe, &root, &base, Side::After, &Endpoint::Worktree).unwrap();
        assert_eq!(n2, 3, "after 含未跟踪文件");
        assert_eq!(read_text(&after_dir.join("main.tex")), "v2\n");
        assert!(after_dir.join("新建.tex").exists(), "未跟踪文件必须进 after 快照");

        // 用户索引与工作区不被污染，临时 index 已清理
        let status_after = run_git_at(&exe, &root, &["status", "--porcelain"], None).unwrap();
        assert_eq!(status_before, status_after, "物化不得改动用户索引/工作区");
        assert!(!base.join(".before.index").exists());
        assert!(!base.join(".after.index").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn materialize_index_endpoint_reads_head_and_keeps_gbk_bytes() {
        let Some((root, base)) = temp_repo("index") else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let exe = which::which("git").unwrap();
        // GBK「你」= C4 E3：不能让编码/行尾转换碰到字节
        let gbk: &[u8] = b"\xC4\xE3\n";
        fs::write(root.join("main.tex"), gbk).unwrap();
        run_git_at(&exe, &root, &["add", "."], None).unwrap();
        run_git_at(&exe, &root, &["commit", "-qm", "init"], None).unwrap();
        // 暂存区改成 c4 e3 c4 e3（两字），工作区再改成三个字
        fs::write(root.join("main.tex"), b"\xC4\xE3\xC4\xE3\n").unwrap();
        run_git_at(&exe, &root, &["add", "main.tex"], None).unwrap();
        fs::write(root.join("main.tex"), b"\xC4\xE3\xC4\xE3\xC4\xE3\n").unwrap();

        // index-vs-head 的 before = HEAD（一个字）
        let (before_dir, _) =
            materialize_at(&exe, &root, &base, Side::Before, &Endpoint::Index).unwrap();
        assert_eq!(
            fs::read(before_dir.join("main.tex")).unwrap(),
            gbk.to_vec(),
            "before 必须逐字节等于 HEAD 版本（GBK 不受编码转换影响）"
        );
        // after 恒为工作区（三个字）
        let (after_dir, _) =
            materialize_at(&exe, &root, &base, Side::After, &Endpoint::Index).unwrap();
        assert_eq!(
            fs::read(after_dir.join("main.tex")).unwrap(),
            b"\xC4\xE3\xC4\xE3\xC4\xE3\n".to_vec()
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn materialize_empty_repo_before_is_empty() {
        let Some((root, base)) = temp_repo("empty") else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let exe = which::which("git").unwrap();
        // 空仓库（无 commit）：before 侧什么都没有，不能报错
        let (dir, n) = materialize_at(&exe, &root, &base, Side::Before, &Endpoint::Index).unwrap();
        assert_eq!(n, 0);
        assert!(dir.is_dir(), "空侧也要给出目录（前端据此提示「该侧没有内容」）");

        // 空仓库 + 未跟踪文件：after 照样能出内容
        fs::write(root.join("main.tex"), "only\n").unwrap();
        let (dir2, n2) = materialize_at(&exe, &root, &base, Side::After, &Endpoint::Index).unwrap();
        assert_eq!(n2, 1, "空仓库的 after = 未跟踪文件");
        assert_eq!(read_text(&dir2.join("main.tex")), "only\n");
        let _ = fs::remove_dir_all(&root);
    }

    /// U2b：非 HEAD / HEAD / 根提交三种提交对照的真实 git 物化。
    /// 根提交的 before 侧必须为空且不报错；GBK 字节原样导出（不做编码转换）。
    #[test]
    fn materialize_commit_endpoint_head_nonhead_and_root() {
        let Some((root, base)) = temp_repo("commit") else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let exe = which::which("git").unwrap();
        let gbk: &[u8] = b"\xC4\xE3\n";
        fs::write(root.join("main.tex"), gbk).unwrap();
        run_git_at(&exe, &root, &["add", "."], None).unwrap();
        run_git_at(&exe, &root, &["commit", "-qm", "c1"], None).unwrap();
        let oid1 = String::from_utf8_lossy(
            &run_git_at(&exe, &root, &["rev-parse", "HEAD"], None).unwrap(),
        )
        .trim()
        .to_string();
        fs::write(root.join("main.tex"), "v2\n").unwrap();
        run_git_at(&exe, &root, &["add", "."], None).unwrap();
        run_git_at(&exe, &root, &["commit", "-qm", "c2"], None).unwrap();
        let oid2 = String::from_utf8_lossy(
            &run_git_at(&exe, &root, &["rev-parse", "HEAD"], None).unwrap(),
        )
        .trim()
        .to_string();

        // 非 HEAD：target=oid2、base=oid1 → before 是 c1 的 GBK 字节，after 是 c2 的 v2
        let ep = Endpoint::parse("commit-vs-parent", Some(&oid1), Some(&oid2)).unwrap();
        let (before, n1) = materialize_at(&exe, &root, &base, Side::Before, &ep).unwrap();
        assert_eq!(n1, 1);
        assert_eq!(
            fs::read(before.join("main.tex")).unwrap(),
            gbk.to_vec(),
            "父侧必须逐字节等于父提交内容"
        );
        let (after, _) = materialize_at(&exe, &root, &base, Side::After, &ep).unwrap();
        assert_eq!(read_text(&after.join("main.tex")), "v2\n");

        // HEAD：after 是工作区当前内容之外的 HEAD 提交内容（工作区再改也不参与）
        fs::write(root.join("main.tex"), "dirty\n").unwrap();
        let head_ep = Endpoint::parse("commit-vs-parent", Some(&oid2), Some(&oid2)).unwrap();
        let (head_after, _) = materialize_at(&exe, &root, &base, Side::After, &head_ep).unwrap();
        assert_eq!(read_text(&head_after.join("main.tex")), "v2\n", "提交对照不看工作区");

        // 根提交：base 为空 = 空树，before 目录存在但没有任何文件
        let root_ep = Endpoint::parse("commit-vs-parent", Some(""), Some(&oid1)).unwrap();
        let (empty_before, n0) = materialize_at(&exe, &root, &base, Side::Before, &root_ep).unwrap();
        assert_eq!(n0, 0, "根提交没有父提交，before 侧为空树");
        assert!(empty_before.is_dir());
        let (root_after, _) = materialize_at(&exe, &root, &base, Side::After, &root_ep).unwrap();
        assert_eq!(fs::read(root_after.join("main.tex")).unwrap(), gbk.to_vec());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cache_hit_requires_marker_and_pdf() {
        let dir = std::env::temp_dir().join(format!("zetla-d2-hit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("out")).unwrap();
        fs::write(dir.join("out/main.pdf"), b"%PDF").unwrap();
        assert!(cache_hit(&dir, "main").is_none(), "无标记不算命中");
        fs::write(dir.join("ok"), b"{}").unwrap();
        let hit = cache_hit(&dir, "main").expect("标记 + PDF 都在应命中");
        assert_eq!(hit.status, "ok");
        assert!(hit.pdf_path.unwrap().replace('\\', "/").ends_with("out/main.pdf"));
        fs::remove_file(dir.join("out/main.pdf")).unwrap();
        assert!(cache_hit(&dir, "main").is_none(), "产物缺失必须重编译");
        let _ = fs::remove_dir_all(&dir);
    }
}
