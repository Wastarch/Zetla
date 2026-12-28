// Git 客户端集成 · G0：Rust 命令层（git CLI 外部调用，不引 git2）
// 设计真源 docs/dev/Git客户端集成/Git客户端集成方案.md D1/D3。
// 硬约束：
//   ① 参数数组传参，绝不经 shell；路径参数相对项目根、拒绝 .. / 绝对路径 / NUL；
//   ② commit message 走 stdin（git commit -F -），杜绝引号转义问题；
//   ③ 全部命令 async 丢线程池（terminal.rs 0xCFFFFFFF 教训），GIT_TERMINAL_PROMPT=0 禁交互凭据；
//   ④ 输出上限保护，错误结构化（message / command / exitCode / stderr）；
//   ⑤ status 返回 porcelain v2 -z 原文，解析交给前端纯函数 statusModel.ts（可 Node 单测）；
//   ⑥ 子进程统一走 run_captured：Windows CREATE_NO_WINDOW + 超时 kill + 边读边封顶。
use super::compile::HideConsole;
use encoding_rs::Encoding;
use serde::Serialize;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::AppHandle;

/// 单条命令 stdout/stderr 收集上限（8 MiB）；超限直接报错，避免恶意/巨型仓库撑爆内存
pub(crate) const MAX_OUTPUT: usize = 8 * 1024 * 1024;

/// 本地 git 命令超时：pre-commit 钩子挂起 / 网络盘仓库 / 巨型仓库兜底，超时即 kill。
/// U3 的网络命令（fetch/pull/push）另走更长的 exec_net 超时，不共用此值。
pub(crate) const LOCAL_TIMEOUT: Duration = Duration::from_secs(120);

/// 等待子进程退出的轮询间隔
const WAIT_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// 子进程捕获结果
pub(crate) struct CaptureOutcome {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// 子进程捕获失败：启动 / 等待 / 超时 / 输出超限
#[derive(Debug)]
pub(crate) enum CaptureError {
    Spawn(std::io::Error),
    Wait(std::io::Error),
    TimedOut,
    TooLarge,
}

impl CaptureError {
    /// 转成可直接展示给用户的文案（label 形如 "git status"）
    pub(crate) fn describe(&self, label: &str) -> String {
        match self {
            Self::Spawn(e) => format!("无法启动 {label}：{e}"),
            Self::Wait(e) => format!("等待 {label} 结束失败：{e}"),
            Self::TimedOut => format!(
                "{label} 超时（{} 秒未结束，已终止；钩子或网络盘仓库可能阻塞）",
                LOCAL_TIMEOUT.as_secs()
            ),
            Self::TooLarge => format!(
                "{label} 输出超过 {} MiB 上限，请在内置终端处理该仓库",
                MAX_OUTPUT / 1024 / 1024
            ),
        }
    }
}

/// 读一条管道：最多保留 MAX_OUTPUT+1 字节（多 1 字节用于超限判定），
/// 超限后继续排空丢弃——停止读取会让子进程卡在写满的管道上，永远等不到退出。
fn read_capped<R: Read>(mut pipe: R) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match pipe.read(&mut buf) {
            Ok(0) => return out,
            Ok(n) => {
                let keep = (MAX_OUTPUT + 1).saturating_sub(out.len()).min(n);
                out.extend_from_slice(&buf[..keep]);
            }
            Err(_) => return out,
        }
    }
}

/// 等待子进程退出，超时 kill（读取线程由调用方管理）
pub(crate) fn wait_child(mut child: std::process::Child, timeout: Duration) -> Result<ExitStatus, CaptureError> {
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CaptureError::TimedOut);
                }
                thread::sleep(WAIT_POLL_INTERVAL);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CaptureError::Wait(e));
            }
        }
    }
}

/// 统一子进程捕获：隐藏 Windows 控制台、可写 stdin、超时 kill、输出边读边封顶。
/// 所有 git 调用（含 diff 物化）都必须走这里，禁止直接 `Command::output()`
/// ——后者无超时（钩子挂起会占死线程池）且 release 下会闪控制台黑框。
pub(crate) fn run_captured(
    cmd: &mut Command,
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<CaptureOutcome, CaptureError> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin.is_some() {
        cmd.stdin(Stdio::piped());
    }
    cmd.hide_console();
    let mut child = cmd.spawn().map_err(CaptureError::Spawn)?;
    // 先起读线程再写 stdin：子进程可能边读 stdin 边大量写 stdout，顺序反了会互相卡死
    let out_reader = child.stdout.take().map(|p| thread::spawn(move || read_capped(p)));
    let err_reader = child.stderr.take().map(|p| thread::spawn(move || read_capped(p)));
    if let Some(bytes) = stdin {
        if let Some(mut pipe) = child.stdin.take() {
            // 子进程提前退出时写 stdin 会失败；以退出码与 stderr 为准，不在此报错
            let _ = pipe.write_all(bytes);
        }
    }
    match wait_child(child, timeout) {
        Ok(status) => {
            let stdout = out_reader.and_then(|h| h.join().ok()).unwrap_or_default();
            let stderr = err_reader.and_then(|h| h.join().ok()).unwrap_or_default();
            if stdout.len() > MAX_OUTPUT || stderr.len() > MAX_OUTPUT {
                return Err(CaptureError::TooLarge);
            }
            Ok(CaptureOutcome { status, stdout, stderr })
        }
        Err(err) => {
            // 超时/等待失败不 join 读取线程：钩子等孙进程可能仍握着管道，join 会二次挂起；
            // kill 后管道最终关闭，线程自行退出。
            drop(out_reader);
            drop(err_reader);
            Err(err)
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDetect {
    pub available: bool,
    pub version: Option<String>,
    /// 实际使用的 git 可执行文件路径
    pub path: Option<String>,
    /// 未找到时的提示（available=false）
    pub error: Option<String>,
    /// E0：ok / missing / version-failed（显式原因，前端不靠文案猜）
    pub reason: String,
    /// E2：windows / macos / linux / other（Rust 判定，前端不靠 UA 猜）
    pub platform: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusRaw {
    pub root: String,
    /// `git status --porcelain=v2 --branch --untracked-files=all -z` 原文（NUL 分隔记录，JSON 中转义为 \u0000）
    pub porcelain: String,
}

/// U1：`git diff --numstat -z [--cached]` 原文（解析/合并交给前端 changesModel.ts）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitNumstatRaw {
    pub root: String,
    /// true = 暂存区（index vs HEAD），false = 工作区（worktree vs index）
    pub staged: bool,
    /// `added\tdeleted\tpath\0` 连续记录；二进制为 `-\t-\tpath\0`
    pub raw: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMutation {
    pub root: String,
    /// 实际处理的相对路径（commit 为空）
    pub paths: Vec<String>,
    /// 是否改盘（供前端发 git:mutated 走 externalReload 链路）
    pub mutating: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

/// G2：`git log --format=...%x1e` 原文（记录 RS 分隔、字段 NUL 分隔，解析在前端 logModel.ts）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLogRaw {
    pub root: String,
    pub raw: String,
    /// 是否还有更早的提交（按 skip 续拉）
    pub has_more: bool,
}

/// G2：`git show -s` 元信息 + `git show --numstat -z` 原文（解析在前端 logModel.ts）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitShowRaw {
    pub root: String,
    /// `<oid>\n<author>\n<email>\n<ts>\n<完整消息>`（消息可含多行）
    pub meta: String,
    /// `added\tdeleted\tpath\0` 连续记录；二进制为 `-\t-\tpath\0`
    pub numstat: String,
}

/// G3：`git branch --format='%(HEAD) %(refname:short)'` 原文（行分隔，前端 branchModel 解析）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchesRaw {
    pub root: String,
    pub raw: String,
}

/// G4：`git for-each-ref --format=%(refname)` 原文（每行一个完整 ref，前端 refModel 解析）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRefsRaw {
    pub root: String,
    pub raw: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitError {
    pub message: String,
    pub command: String,
    pub exit_code: Option<i32>,
    pub stderr: String,
    /// U2：冲突路径（未合并文件）。revert 失败时补 `git diff --name-only --diff-filter=U` 的结果。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<String>,
    /// U2：冲突发生时的操作名（revert / merge / rebase / cherry-pick），供 UI 选择中止入口。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    /// U3：网络命令是否超时被杀（前端据此给「检查网络/代理」文案，而不是当普通失败）
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub timed_out: bool,
    /// E0：结构化错误种类；`"not-repo"` 表示项目尚未初始化（中性状态，不是错误）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

impl std::fmt::Display for GitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

pub(crate) fn git_error(message: impl Into<String>, command: &str) -> GitError {
    GitError {
        message: message.into(),
        command: command.to_string(),
        exit_code: None,
        stderr: String::new(),
        conflicts: Vec::new(),
        operation: None,
        timed_out: false,
        kind: None,
    }
}

fn exe_name() -> &'static str {
    if cfg!(windows) { "git.exe" } else { "git" }
}

/// E2：平台标识（Rust 侧判定，前端与协议都只认这四个值）
pub(crate) fn platform_id() -> &'static str {
    match env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        "linux" => "linux",
        _ => "other",
    }
}

///  augmented PATH：受管 TeX 目录在前（与终端一致），原 PATH 在后
pub(crate) fn augmented_path(app: &AppHandle) -> OsString {
    let mut dirs: Vec<PathBuf> = crate::commands::compile::engine_search_dirs(Some(app));
    if let Some(path) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&path));
    }
    env::join_paths(dirs).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// 找 git：PATH → 受管目录 → Windows 常见安装位置（找到的是显式路径，后续命令直接用）
pub(crate) fn find_git(app: &AppHandle) -> Option<PathBuf> {
    let name = exe_name();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(path) = env::var_os("PATH") {
        candidates.extend(env::split_paths(&path).map(|dir| dir.join(name)));
    }
    candidates.extend(
        crate::commands::compile::engine_search_dirs(Some(app))
            .into_iter()
            .map(|dir| dir.join(name)),
    );
    #[cfg(windows)]
    {
        for key in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = env::var_os(key) {
                for sub in [r"Git\cmd", r"Git\bin", r"Git\mingw64\bin"] {
                    candidates.push(PathBuf::from(&root).join(sub).join(name));
                }
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 执行 git 子进程，返回 stdout 原始字节：cwd=项目根、参数数组、stdin 可选、
/// 禁交互凭据、输出封顶、错误结构化。注入全局 `-c` 关掉中文路径八进制转义与颜色。
/// 字节原样返回是关键：diff 正文是文件原始字节（可能 GBK），不能在此处 lossy 解码。
/// stdin 收字节而不是 `&str`：`git apply` 的补丁正文来自 `git diff` 的原始输出，
/// GBK 仓库的补丁同样不是 UTF-8（先解码再写回会把字节改坏、补丁对不上）。
pub(crate) fn exec_bytes(
    app: &AppHandle,
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> Result<Vec<u8>, GitError> {
    let exe = find_git(app)
        .ok_or_else(|| git_error("未检测到 git，请先安装 Git 并重启应用", "git"))?;
    exec_bytes_at(&exe, root, args, stdin, Some(augmented_path(app)))
}

/// `exec_bytes` 的实现主体：显式收可执行文件路径与 PATH。
/// 拆出来是为了让 Rust 单测能对真实 git 跑端到端流程（hunk 级暂存/还原必须有真仓库验证，
/// 光靠补丁切片的纯函数测不到 `git apply` 的接受度）。
fn exec_bytes_at(
    exe: &Path,
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    path_env: Option<OsString>,
) -> Result<Vec<u8>, GitError> {
    if !root.is_dir() {
        return Err(git_error(
            format!("项目目录不存在或不是目录：{}", root.display()),
            "git",
        ));
    }
    let mut cmd = Command::new(exe);
    cmd.current_dir(root)
        .args(["-c", "core.quotepath=false", "-c", "color.ui=false"])
        .args(args)
        // 绝不弹凭据输入框：Tauri UI 线程会被交互提示拖死，失败信息交给用户去内置终端处理
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(path) = path_env {
        cmd.env("PATH", path);
    }
    let label = format!("git {}", args.first().copied().unwrap_or(""));
    let out = run_captured(&mut cmd, stdin, LOCAL_TIMEOUT)
        .map_err(|e| git_error(e.describe(&label), &args.join(" ")))?;
    if !out.status.success() {
        return Err(GitError {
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
        });
    }
    Ok(out.stdout)
}

/// 文本类命令（status / version / config / commit 回执等）的便捷包装。
/// 注意：diff 正文禁止走这里——请用 exec_bytes + 按文件编码解码。
pub(crate) fn exec(
    app: &AppHandle,
    root: &Path,
    args: &[&str],
    stdin: Option<&str>,
) -> Result<String, GitError> {
    let bytes = exec_bytes(app, root, args, stdin.map(str::as_bytes))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// 路径白名单：相对项目根、无 .. / 绝对路径 / NUL；symlink 越界检查以最近存在祖先的规范路径为准
/// （git rm 后的路径已不存在，不能强制要求路径存在）。
pub(crate) fn validate_paths(root: &Path, paths: &[String]) -> Result<Vec<String>, GitError> {
    if paths.is_empty() {
        return Err(git_error("至少选择一个文件", "validate_paths"));
    }
    let root_canon = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    for p in paths {
        if p.contains('\0') || p.is_empty() {
            return Err(git_error("文件路径包含非法字符", "validate_paths"));
        }
        let rel = Path::new(p);
        if rel.is_absolute()
            || rel.components().any(|c| {
                matches!(c, Component::ParentDir | Component::RootDir)
            })
        {
            return Err(git_error(
                format!("拒绝越界路径：{p}（仅允许项目内相对路径）"),
                "validate_paths",
            ));
        }
        let joined = root.join(rel);
        let mut base = joined.as_path();
        while !base.exists() {
            match base.parent() {
                Some(parent) => base = parent,
                None => break,
            }
        }
        if let Ok(canon) = fs::canonicalize(base) {
            if !canon.starts_with(&root_canon) {
                return Err(git_error(
                    format!("拒绝越界路径（符号链接）：{p}"),
                    "validate_paths",
                ));
            }
        }
    }
    Ok(paths.to_vec())
}

#[tauri::command(async)]
pub async fn git_detect(app: AppHandle) -> GitDetect {
    let platform = platform_id().to_string();
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let unavailable = |reason: &str, error: Option<String>, path: Option<String>| GitDetect {
        available: false,
        version: None,
        path,
        error,
        reason: reason.to_string(),
        platform: platform.clone(),
    };
    match find_git(&app) {
        None => unavailable(
            "missing",
            Some("未检测到 git。请安装 Git 后重新检测。".into()),
            None,
        ),
        Some(path) => {
            // 显式用 find_git 命中的路径探测： exec 会再搜一次 PATH，可能让 version-failed 丢掉 path
            let path_text = path.to_string_lossy().into_owned();
            let mut cmd = Command::new(&path);
            cmd.current_dir(&cwd)
                .arg("--version")
                .env("PATH", augmented_path(&app))
                .hide_console();
            match run_captured(&mut cmd, None, LOCAL_TIMEOUT) {
                Ok(out) if out.status.success() => GitDetect {
                    available: true,
                    version: Some(String::from_utf8_lossy(&out.stdout).trim().to_string()),
                    path: Some(path_text),
                    error: None,
                    reason: "ok".into(),
                    platform,
                },
                Ok(out) => {
                    let text = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    unavailable(
                        "version-failed",
                        Some(if text.is_empty() { "git --version 执行失败".into() } else { text }),
                        Some(path_text),
                    )
                }
                Err(e) => unavailable(
                    "version-failed",
                    Some(e.describe("git --version")),
                    Some(path_text),
                ),
            }
        }
    }
}

#[tauri::command(async)]
pub async fn git_repository_root(app: AppHandle, root: String) -> Result<String, GitError> {
    let path = exec(&app, Path::new(&root), &["rev-parse", "--show-toplevel"], None)?;
    let path = path.strip_suffix('\n').unwrap_or(&path);
    Ok(path.strip_suffix('\r').unwrap_or(path).to_owned())
}

#[tauri::command(async)]
pub async fn git_status(app: AppHandle, root: String) -> Result<GitStatusRaw, GitError> {
    let raw = exec(
        &app,
        Path::new(&root),
        &["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
        None,
    )
    .map_err(|mut e| {
        // not-a-repo 是「尚未初始化」的中性状态，结构化打标给前端；其它错误保持普通错误态
        let text = format!("{}\n{}", e.message, e.stderr);
        if text.contains("not a git repository") || text.contains("不是 git 仓库") {
            e.kind = Some("not-repo".into());
        }
        e
    })?;
    Ok(GitStatusRaw {
        root,
        porcelain: raw,
    })
}

/// E1：初始化时自动创建的 .gitignore 内容。与 U1 的建议行白名单
/// （`valid_gitignore_suggestion`）保持一致，只写已知 LaTeX 构建产物。
const INIT_GITIGNORE: &str =
    "build/\n*.aux\n*.log\n*.out\n*.toc\n*.fls\n*.fdb_latexmk\n*.synctex.gz\n";

/// E1：只在项目根没有 .gitignore 时新建；已存在（含目录 / 符号链接）一律不碰。
/// create_new 防 TOCTOU：并发创建时后到者按「已存在」处理，不覆盖。返回是否真的创建了文件。
fn ensure_gitignore(root: &Path) -> Result<bool, GitError> {
    let path = root.join(".gitignore");
    if fs::symlink_metadata(&path).is_ok() {
        return Ok(false);
    }
    let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(git_error(format!("创建 .gitignore 失败：{e}"), "git init")),
    };
    file.write_all(INIT_GITIGNORE.as_bytes())
        .map_err(|e| git_error(format!("写入 .gitignore 失败：{e}"), "git init"))?;
    Ok(true)
}

/// E1：在项目根执行 `git init`，并自动创建默认 .gitignore。不建提交、不配身份；
/// 除新建 .gitignore 外不改工作区文件、已存在的 .gitignore 原样保留。
/// 对已有仓库 git 只回 "Reinitialized"，按成功处理（幂等）。
/// 实现主体显式收 exe，供单测用真实 git 验证（不依赖 AppHandle）；返回是否新建了 .gitignore。
fn git_init_at(exe: &Path, root: &Path) -> Result<bool, GitError> {
    let created = ensure_gitignore(root)?;
    if let Err(e) = exec_bytes_at(exe, root, &["init"], None, None) {
        // 只回滚本次新建的文件；已存在的 .gitignore 绝不动。
        if created {
            let _ = fs::remove_file(root.join(".gitignore"));
        }
        return Err(e);
    }
    Ok(created)
}

#[tauri::command(async)]
pub async fn git_init(app: AppHandle, root: String) -> Result<GitMutation, GitError> {
    let path = Path::new(&root);
    if !path.is_dir() {
        return Err(git_error(
            format!("项目目录不存在或不是目录：{root}"),
            "git init",
        ));
    }
    let exe = find_git(&app)
        .ok_or_else(|| git_error("未检测到 git，请先安装 Git 后重新检测", "git init"))?;
    let created = git_init_at(&exe, path)?;
    Ok(GitMutation {
        root,
        paths: if created {
            vec![".gitignore".to_string()]
        } else {
            Vec::new()
        },
        mutating: true,
    })
}

/// U1：增删统计只给原文。--no-renames 让路径与 porcelain v2 的 path 对齐
/// （重命名在 status 里已有 oldPath，numstat 不再二次猜测新/旧路径）。
#[tauri::command(async)]
pub async fn git_numstat(
    app: AppHandle,
    root: String,
    staged: bool,
) -> Result<GitNumstatRaw, GitError> {
    let mut args = vec!["diff", "--numstat", "-z", "--no-renames"];
    if staged {
        args.push("--cached");
    }
    let raw = exec(&app, Path::new(&root), &args, None)?;
    Ok(GitNumstatRaw { root, staged, raw })
}

/// U1：.gitignore 建议行白名单。只接受前端规则式生成的「build/」与「*.ext」，
/// 不接受任意 glob / 注释 / 转义序列，避免一次 UI 点击写进破坏性忽略规则。
fn valid_gitignore_suggestion(line: &str) -> bool {
    if line.is_empty() || line.len() > 64 || line.chars().any(|c| c.is_control()) {
        return false;
    }
    if line == "build/" {
        return true;
    }
    line.strip_prefix("*.").is_some_and(|ext| {
        matches!(
            ext,
            "aux" | "log" | "out" | "toc" | "fls" | "fdb_latexmk" | "synctex.gz"
        )
    })
}

/// U1：追加 .gitignore 建议行的实现主体（拆出来供 Rust 单测；不启 git 子进程）。
/// 只在用户确认后由 UI 调用；已存在的行跳过，mutating=false 表示没有实际写入。
fn append_gitignore_lines(root: &Path, lines: Vec<String>) -> Result<GitMutation, GitError> {
    if !root.is_dir() {
        return Err(git_error(
            format!("项目目录不存在或不是目录：{}", root.display()),
            "git_gitignore_append",
        ));
    }
    if lines.is_empty() {
        return Err(git_error("没有需要追加的忽略规则", "git_gitignore_append"));
    }
    for line in &lines {
        if !valid_gitignore_suggestion(line) {
            return Err(git_error(
                format!("拒绝非法 .gitignore 建议行：{line}"),
                "git_gitignore_append",
            ));
        }
    }
    let path = root.join(".gitignore");
    let existing = if path.exists() {
        fs::read_to_string(&path)
            .map_err(|e| git_error(format!("读取 .gitignore 失败：{e}"), "git_gitignore_append"))?
    } else {
        String::new()
    };
    let present: Vec<&str> = existing.lines().map(str::trim).collect();
    let additions: Vec<String> = lines
        .into_iter()
        .filter(|line| !present.iter().any(|p| *p == line))
        .collect();
    let mut mutating = false;
    if !additions.is_empty() {
        let mut content = existing;
        if !content.is_empty() && !content.ends_with('\n') {
            content.push('\n');
        }
        for line in additions {
            content.push_str(&line);
            content.push('\n');
        }
        fs::write(&path, content)
            .map_err(|e| git_error(format!("写入 .gitignore 失败：{e}"), "git_gitignore_append"))?;
        mutating = true;
    }
    Ok(GitMutation {
        root: root.to_string_lossy().into_owned(),
        paths: vec![".gitignore".to_string()],
        mutating,
    })
}

#[tauri::command(async)]
pub async fn git_gitignore_append(
    app: AppHandle,
    root: String,
    lines: Vec<String>,
) -> Result<GitMutation, GitError> {
    let _ = &app; // 与其余命令同签名；本命令只走 std::fs，不启 git 子进程
    append_gitignore_lines(Path::new(&root), lines)
}

#[tauri::command(async)]
pub async fn git_stage(
    app: AppHandle,
    root: String,
    paths: Vec<String>,
) -> Result<GitMutation, GitError> {
    let paths = validate_paths(Path::new(&root), &paths)?;
    let mut args: Vec<&str> = vec!["add", "--"];
    args.extend(paths.iter().map(String::as_str));
    exec(&app, Path::new(&root), &args, None)?;
    Ok(GitMutation {
        root,
        paths,
        mutating: false,
    })
}

/// 取消暂存的命令选择（纯函数，便于单测）：
/// - 有 HEAD：`git restore --staged`（对新增 A 与修改 M 都正确，A→?、M→未暂存）。
/// - unborn HEAD（仓库零提交）：`restore --staged` 会报 `fatal: could not resolve 'HEAD'`；
///   改用 `git rm --cached`（只移出 index、保留工作区文件，A→?），语义一致。
fn unstage_args(has_head: bool) -> Vec<&'static str> {
    if has_head {
        vec!["restore", "--staged", "--"]
    } else {
        vec!["rm", "--cached", "--"]
    }
}

#[tauri::command(async)]
pub async fn git_unstage(
    app: AppHandle,
    root: String,
    paths: Vec<String>,
) -> Result<GitMutation, GitError> {
    let paths = validate_paths(Path::new(&root), &paths)?;
    let root_path = Path::new(&root);
    let has_head = exec_bytes(&app, root_path, &["rev-parse", "--verify", "HEAD"], None).is_ok();
    let mut args = unstage_args(has_head);
    args.extend(paths.iter().map(String::as_str));
    exec(&app, root_path, &args, None)?;
    Ok(GitMutation {
        root,
        paths,
        mutating: false,
    })
}

/// 丢弃工作区改动：tracked 走 `git restore --worktree`，untracked 走 `git clean -f -d`
/// （untracked 标志由前端 statusModel 判定；路径仍受 validate_paths 白名单约束）。
#[tauri::command(async)]
pub async fn git_discard(
    app: AppHandle,
    root: String,
    paths: Vec<String>,
    untracked: bool,
) -> Result<GitMutation, GitError> {
    let paths = validate_paths(Path::new(&root), &paths)?;
    let mut args: Vec<&str> = if untracked {
        vec!["clean", "-f", "-d", "--"]
    } else {
        vec!["restore", "--worktree", "--"]
    };
    args.extend(paths.iter().map(String::as_str));
    exec(&app, Path::new(&root), &args, None)?;
    Ok(GitMutation {
        root,
        paths,
        mutating: true,
    })
}

#[tauri::command(async)]
pub async fn git_commit(
    app: AppHandle,
    root: String,
    message: String,
    amend: bool,
) -> Result<GitMutation, GitError> {
    if message.trim().is_empty() {
        return Err(git_error("提交消息不能为空", "git commit"));
    }
    let mut args: Vec<&str> = vec!["commit", "-F", "-"];
    if amend {
        args.push("--amend");
    }
    exec(&app, Path::new(&root), &args, Some(&message))?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: true,
    })
}

/// 把 git diff 原始字节解码为前端可渲染文本：元信息行（含 UTF-8 路径）按 UTF-8，
/// hunk 内正文按文件原始编码（GBK/UTF-8 由 fsdoc 的 chardetng 探测链决定）。
/// 状态机保证 hunk 内以 `+++`/`---` 开头的内容行不会被误判成元信息。
fn decode_diff_bytes(raw: &[u8], enc: &'static Encoding) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_hunk = false;
    for seg in raw.split_inclusive(|&b| b == b'\n') {
        let trimmed = seg
            .strip_suffix(b"\n")
            .and_then(|s| s.strip_suffix(b"\r"))
            .unwrap_or_else(|| seg.strip_suffix(b"\n").unwrap_or(seg));
        if trimmed.starts_with(b"diff --git")
            || trimmed.starts_with(b"index ")
            || trimmed.starts_with(b"new file")
            || trimmed.starts_with(b"deleted file")
            || trimmed.starts_with(b"rename ")
            || trimmed.starts_with(b"similarity ")
            || trimmed.starts_with(b"dissimilarity ")
            || trimmed.starts_with(b"old mode")
            || trimmed.starts_with(b"new mode")
            || trimmed.starts_with(b"Binary files")
        {
            in_hunk = false;
            out.push_str(&String::from_utf8_lossy(seg));
        } else if trimmed.starts_with(b"@@") {
            in_hunk = true;
            out.push_str(&String::from_utf8_lossy(seg));
        } else if in_hunk {
            // 正文：文件原始字节，绝不再走 lossy
            out.push_str(&enc.decode(seg).0);
        } else {
            // --- a/… / +++ b/… 头行：路径由 git 以 UTF-8 输出
            out.push_str(&String::from_utf8_lossy(seg));
        }
    }
    out
}

/// 取 diff 的「新侧」原始字节用于编码探测：工作区视角读磁盘文件，暂存视角读 index blob；
/// 文件已删除时回退 HEAD blob，都取不到则空（调用方按 UTF-8 处理）。
fn diff_target_bytes(app: &AppHandle, root: &Path, path: &str, staged: bool) -> Vec<u8> {
    let disk = if staged {
        exec_bytes(app, root, &["show", &format!(":{path}")], None).ok()
    } else {
        fs::read(root.join(path)).ok()
    };
    if let Some(bytes) = disk {
        if !bytes.is_empty() {
            return bytes;
        }
    }
    exec_bytes(app, root, &["show", &format!("HEAD:{path}")], None).unwrap_or_default()
}

/// 单文件统一 diff：`--cached` = 暂存区视角，否则工作区视角。
/// 未跟踪文件 git diff 为空，由前端按文件内容合成新增行（那条链路已用 read_file 的编码探测）。
#[tauri::command(async)]
pub async fn git_diff_file(
    app: AppHandle,
    root: String,
    path: String,
    staged: bool,
) -> Result<String, GitError> {
    let paths = validate_paths(Path::new(&root), &[path])?;
    let mut args: Vec<&str> = vec!["diff", "--no-ext-diff", "--no-color"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(paths[0].as_str());
    let raw = exec_bytes(&app, Path::new(&root), &args, None)?;
    let hint = diff_target_bytes(&app, Path::new(&root), &paths[0], staged);
    let enc = if hint.is_empty() {
        encoding_rs::UTF_8
    } else {
        crate::commands::fsdoc::detect_encoding(&hint)
    };
    Ok(decode_diff_bytes(&raw, enc))
}

/// 提交身份探测：git config --get 未配置时退出码为 1 且 stderr 为空 → 视作 None（非错误）。
#[tauri::command(async)]
pub async fn git_identity(app: AppHandle, root: String) -> Result<GitIdentity, GitError> {
    let read = |key: &str| -> Result<Option<String>, GitError> {
        match exec(&app, Path::new(&root), &["config", "--get", key], None) {
            Ok(v) => {
                let v = v.trim().to_string();
                Ok(if v.is_empty() { None } else { Some(v) })
            }
            Err(e) if e.exit_code == Some(1) && e.stderr.is_empty() => Ok(None),
            Err(e) => Err(e),
        }
    };
    Ok(GitIdentity {
        name: read("user.name")?,
        email: read("user.email")?,
    })
}

/// 中止进行中的合并（G1 冲突横幅按钮，二次确认由前端负责）。
#[tauri::command(async)]
pub async fn git_abort_merge(app: AppHandle, root: String) -> Result<GitMutation, GitError> {
    exec(&app, Path::new(&root), &["merge", "--abort"], None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: true,
    })
}

// ── G2：提交历史 / 详情 / 提交视角 diff ─────────────────────────────

/// 拒绝 ref 注入：只允许 4–64 位十六进制 oid（前端拿到的是 log 返回的完整哈希）
pub(crate) fn validate_oid(oid: &str) -> Result<(), GitError> {
    if oid.len() < 4
        || oid.len() > 64
        || !oid.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(git_error(
            "拒绝非法提交哈希（仅允许 4–64 位十六进制）",
            "validate_oid",
        ));
    }
    Ok(())
}

/// 日志分支过滤引用校验（纯函数）：拒绝空串、以 `-` 开头（防被当 git 选项）与控制字符。
/// 实际范围由 `rev-parse --verify <ref>^{commit}` 解析成 oid，不把用户输入直接交给 log。
fn validate_log_ref(refr: &str) -> Result<(), GitError> {
    if refr.is_empty()
        || refr.starts_with('-')
        || refr.contains('\0')
        || refr.contains('\n')
        || refr.contains('\r')
    {
        return Err(git_error(
            "非法的分支过滤引用（空、以 - 开头或含控制字符）",
            "validate_log_ref",
        ));
    }
    Ok(())
}

/// 解析过滤引用为合法 oid（4–64 位十六进制）；非法 ref / 非提交对象都在此被拒。
fn resolve_log_ref(app: &AppHandle, root: &Path, refr: &str) -> Result<String, GitError> {
    validate_log_ref(refr)?;
    let raw = exec(
        app,
        root,
        &["rev-parse", "--verify", &format!("{refr}^{{commit}}")],
        None,
    )?;
    let oid = raw.trim();
    if !oid_regex_ok(oid) {
        return Err(git_error(
            format!("引用「{refr}」未解析为合法提交"),
            "resolve_log_ref",
        ));
    }
    Ok(oid.to_string())
}

/// log 参数构造（纯函数）：`--topo-order --date-order --decorate=full` + 分页 + 分支范围。
/// G4：`ref_oid` 非空时直接以该提交为范围（忽略 scope/include_remote）；否则按原作用域。
/// 多取 1 条用于判定 hasMore，由 `trim_log_records` 裁掉。
fn log_args(
    scope: &str,
    include_remote: bool,
    skip: usize,
    limit: usize,
    has_head: bool,
    ref_oid: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "log".to_string(),
        "--topo-order".to_string(),
        "--date-order".to_string(),
        "--decorate=full".to_string(),
        "--format=%H%x00%P%x00%an%x00%at%x00%D%x00%s%x1e".to_string(),
        "--skip".to_string(),
        skip.to_string(),
        "--max-count".to_string(),
        (limit + 1).to_string(),
    ];
    if let Some(oid) = ref_oid {
        args.push(oid.to_string());
    } else {
        match scope {
            "all" if include_remote => args.push("--all".to_string()),
            "all" => {
                args.push("--branches".to_string());
                args.push("--tags".to_string());
                if has_head {
                    args.push("HEAD".to_string());
                }
            }
            _ => {
                // scope=head 且无 HEAD 由命令层提前返回空页，不会走到这里
                args.push("HEAD".to_string());
            }
        }
    }
    args
}

/// 裁掉多取的第 limit+1 条记录，返回（裁剪后原文, 是否还有更早提交）
pub(crate) fn trim_log_records(raw: &str, limit: usize) -> (String, bool) {
    let total = raw.matches('\u{1e}').count();
    if total <= limit {
        return (raw.to_string(), false);
    }
    let mut seen = 0usize;
    for (i, ch) in raw.char_indices() {
        if ch == '\u{1e}' {
            seen += 1;
            if seen == limit {
                return (raw[..i + ch.len_utf8()].to_string(), true);
            }
        }
    }
    (raw.to_string(), false)
}

/// 分页提交历史。skip = 已加载条数，limit = 页大小（钳到 1..=1000）。
/// unborn HEAD 下 scope=head 直接返回空页（git log HEAD 会 EXIT=128）；
/// scope=all 去掉 HEAD 参数，`--branches --tags` 在空仓库下返回空但成功。
#[tauri::command(async)]
pub async fn git_log_page(
    app: AppHandle,
    root: String,
    skip: usize,
    limit: usize,
    scope: String,
    include_remote: bool,
    refr: Option<String>,
) -> Result<GitLogRaw, GitError> {
    let limit = limit.clamp(1, 1000);
    let root_path = Path::new(&root);
    let ref_oid = match refr.as_deref() {
        Some(s) if !s.is_empty() => Some(resolve_log_ref(&app, root_path, s)?),
        _ => None,
    };
    let has_head = exec_bytes(&app, root_path, &["rev-parse", "--verify", "HEAD"], None).is_ok();
    if ref_oid.is_none() && !has_head && scope != "all" {
        return Ok(GitLogRaw {
            root,
            raw: String::new(),
            has_more: false,
        });
    }
    let args = log_args(&scope, include_remote, skip, limit, has_head, ref_oid.as_deref());
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let raw = exec(&app, root_path, &refs, None)?;
    let (raw, has_more) = trim_log_records(&raw, limit);
    Ok(GitLogRaw { root, raw, has_more })
}

/// commit 详情原文：元信息（多行消息）+ numstat。merge 提交按 `--first-parent` 取差异，避免空输出。
#[tauri::command(async)]
pub async fn git_show_commit(
    app: AppHandle,
    root: String,
    oid: String,
) -> Result<GitShowRaw, GitError> {
    validate_oid(&oid)?;
    let root_path = Path::new(&root);
    let meta = exec(
        &app,
        root_path,
        &["show", "-s", "--format=%H%n%an%n%ae%n%at%n%B", &oid],
        None,
    )?;
    let numstat = exec(
        &app,
        root_path,
        &[
            "show", "--format=", "--numstat", "-z", "--no-renames", "-m",
            "--first-parent", &oid,
        ],
        None,
    )?;
    Ok(GitShowRaw { root, meta, numstat })
}

/// 单文件「提交视角」diff：base = 第一父提交（根提交用空 tree），target = oid。
/// 正文仍走 decode_diff_bytes：新侧 blob 的字节用于编码探测，GBK 不乱码。
#[tauri::command(async)]
pub async fn git_diff_commit(
    app: AppHandle,
    root: String,
    oid: String,
    path: String,
) -> Result<String, GitError> {
    validate_oid(&oid)?;
    let paths = validate_paths(Path::new(&root), &[path])?;
    let root_path = Path::new(&root);
    let parents = exec(&app, root_path, &["show", "-s", "--format=%P", &oid], None)?;
    let parent = parents.split_whitespace().next().unwrap_or("").to_string();
    let base = if parent.is_empty() {
        let empty_tree = exec_bytes(
            &app,
            root_path,
            &["hash-object", "-t", "tree", "--stdin"],
            Some(b""),
        )?;
        String::from_utf8_lossy(&empty_tree).trim().to_string()
    } else {
        parent
    };
    let raw = exec_bytes(
        &app,
        root_path,
        &[
            "diff", &base, &oid, "--no-ext-diff", "--no-color", "--", &paths[0],
        ],
        None,
    )?;
    let hint = exec_bytes(&app, root_path, &["show", &format!("{oid}:{}", paths[0])], None)
        .ok()
        .filter(|b| !b.is_empty())
        .or_else(|| {
            exec_bytes(&app, root_path, &["show", &format!("{base}:{}", paths[0])], None).ok()
        })
        .unwrap_or_default();
    let enc = if hint.is_empty() {
        encoding_rs::UTF_8
    } else {
        crate::commands::fsdoc::detect_encoding(&hint)
    };
    Ok(decode_diff_bytes(&raw, enc))
}

// ── D0：Diff 审阅 · 结构化 hunk ────────────────────────────────

/// 单侧文本上限（解码后 4 MiB）：超限该侧返回 None，前端退化为「只有行号」，
/// 避免整文件经 IPC 把 WebView 卡死。
const MAX_SIDE_TEXT: usize = 4 * 1024 * 1024;

/// 结构化 hunk 原始回执：Rust 只挑 `@@` 头行 + 回读两侧全文（各按自身编码解码），
/// 行号/类型/id 由前端 `src/diff/hunkModel.ts` 组装（纯逻辑可 Node 单测）。
/// 设计真源 `Diff展示页面设计.md` §5 / D0。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffHunksRaw {
    pub root: String,
    pub path: String,
    /// "worktree-vs-head" | "index-vs-head"
    pub endpoint: String,
    /// `@@ -a,b +c,d @@` 头行（已截到第二个 `@@`，不含可能非 UTF-8 的函数上下文）
    pub headers: Vec<String>,
    /// 旧侧全文行；None = 该侧不可得（无 HEAD / 新文件）或超上限
    pub before: Option<Vec<String>>,
    /// 新侧全文行；同上
    pub after: Option<Vec<String>>,
    /// 二进制差异：git 不给 hunk，前端提示不可比对
    pub binary: bool,
}

/// diff 参数（纯函数，便于单测）：三个端点。
/// `worktree-vs-head` = `git diff`（工作区 vs 暂存区）、`index-vs-head` = `git diff --cached`、
/// `commit-vs-parent` = `git diff <base> <target>`（U2b，base 为父提交或空树 oid）。
/// `--unified=0` 让每个 hunk 只含改动行，不做正文解析。
fn hunk_diff_args(
    endpoint: &str,
    base: Option<&str>,
    target: Option<&str>,
    path: &str,
) -> Result<Vec<String>, GitError> {
    let mut args: Vec<String> = vec![
        "diff".into(),
        "--unified=0".into(),
        "--no-ext-diff".into(),
        "--no-color".into(),
    ];
    match endpoint {
        "worktree-vs-head" => {}
        "index-vs-head" => args.push("--cached".into()),
        "commit-vs-parent" => {
            let base = base.ok_or_else(|| git_error("提交 PDF 对照缺少父提交 oid", "git_diff_hunks"))?;
            let target = target.ok_or_else(|| git_error("提交 PDF 对照缺少目标提交 oid", "git_diff_hunks"))?;
            validate_oid(base)?;
            validate_oid(target)?;
            args.push(base.to_string());
            args.push(target.to_string());
        }
        other => {
            return Err(git_error(
                format!("未知 diff 端点：{other}"),
                "git_diff_hunks",
            ))
        }
    }
    args.push("--".into());
    args.push(path.to_string());
    Ok(args)
}

/// 从 diff 原始字节里挑出 `@@` 头行，并截到第二个 `@@`。
/// 关键：正文一律不解码 —— GBK/UTF-16 字节永远不会经过 lossy 转换；
/// 头行后面的函数上下文取自源文件（可能是 GBK），按第二个 `@@` 截断后即为纯 ASCII。
fn hunk_headers(raw: &[u8]) -> Vec<String> {
    raw.split_inclusive(|&b| b == b'\n')
        .filter_map(|seg| {
            let trimmed = seg.strip_suffix(b"\n").unwrap_or(seg);
            let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
            if !trimmed.starts_with(b"@@") {
                return None;
            }
            let rest = &trimmed[2..];
            let end = rest.windows(2).position(|w| w == b"@@")?;
            Some(String::from_utf8_lossy(&trimmed[..2 + end + 2]).into_owned())
        })
        .collect()
}

/// diff 里是否出现二进制标记（`Binary files … differ` / `GIT binary patch`）
fn is_binary_diff(raw: &[u8]) -> bool {
    raw.split_inclusive(|&b| b == b'\n').any(|seg| {
        let trimmed = seg.strip_suffix(b"\n").unwrap_or(seg);
        trimmed.starts_with(b"Binary files ") || trimmed.starts_with(b"GIT binary patch")
    })
}

/// 原始字节 → 行数组：先按与 read_file 相同的策略探测编码再解码（BOM 由 decode 处理），
/// 再按 `lines()` 切行（CRLF 归 LF、末尾换行不产生空行），与 git 行号口径一致。
fn decode_side(bytes: &[u8]) -> Option<Vec<String>> {
    if bytes.is_empty() {
        return Some(Vec::new());
    }
    let enc = crate::commands::fsdoc::detect_encoding(bytes);
    let (text, _, _) = enc.decode(bytes);
    if text.len() > MAX_SIDE_TEXT {
        return None;
    }
    Some(text.lines().map(str::to_string).collect())
}

/// D0：结构化 hunk。正文不解析补丁 —— 只用 `@@` 头确定行号范围，两侧正文各自回读
/// （暂存 blob / HEAD blob / 磁盘文件）并按该侧编码解码，GBK 文件不乱码。
#[tauri::command(async)]
pub async fn git_diff_hunks(
    app: AppHandle,
    root: String,
    path: String,
    endpoint: String,
    base_oid: Option<String>,
    target_oid: Option<String>,
) -> Result<GitDiffHunksRaw, GitError> {
    let paths = validate_paths(Path::new(&root), &[path])?;
    let path = paths[0].clone();
    let root_path = Path::new(&root);
    // 根提交没有父提交：空树的 oid 只能由 git 自己算（仓库可能是 SHA-256 格式）。
    let empty_tree = if endpoint == "commit-vs-parent"
        && base_oid.as_deref().unwrap_or("").is_empty()
    {
        let raw = exec_bytes(
            &app,
            root_path,
            &["hash-object", "-t", "tree", "--stdin"],
            Some(b""),
        )?;
        Some(String::from_utf8_lossy(&raw).trim().to_string())
    } else {
        None
    };
    let base = empty_tree
        .as_deref()
        .or_else(|| base_oid.as_deref().filter(|s| !s.is_empty()));
    let args = hunk_diff_args(&endpoint, base, target_oid.as_deref(), &path)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let raw = exec_bytes(&app, root_path, &refs, None)?;
    if is_binary_diff(&raw) {
        // 二进制：不做行级比对，也不回读两侧（避免把图片字节当文本解码后塞进 IPC）
        return Ok(GitDiffHunksRaw {
            root,
            path,
            endpoint,
            headers: Vec::new(),
            before: None,
            after: None,
            binary: true,
        });
    }
    let headers = hunk_headers(&raw);

    // 行号口径跟着 git 走：旧侧是「暂存区 blob」（worktree-vs-head）或「HEAD blob」
    // （index-vs-head），新侧是磁盘文件或暂存区 blob。
    let (old_spec, new_spec) = if endpoint == "commit-vs-parent" {
        (
            format!("{}:{path}", base.unwrap_or_default()),
            format!("{}:{path}", target_oid.as_deref().unwrap_or_default()),
        )
    } else if endpoint == "index-vs-head" {
        (format!("HEAD:{path}"), format!(":{path}"))
    } else {
        (format!(":{path}"), String::new())
    };
    let before = decode_side(
        &exec_bytes(&app, root_path, &["show", &old_spec], None).unwrap_or_default(),
    );
    let after_bytes = if new_spec.is_empty() {
        fs::read(root_path.join(&path)).unwrap_or_default()
    } else {
        exec_bytes(&app, root_path, &["show", &new_spec], None).unwrap_or_default()
    };
    let after = decode_side(&after_bytes);

    Ok(GitDiffHunksRaw {
        root,
        path,
        endpoint,
        headers,
        before,
        after,
        binary: false,
    })
}

// ── D5：hunk 级暂存 / 还原 ─────────────────────────────────────

/// 解析 hunk 头行里的两个起始行号（`@@ -a[,b] +c[,d] @@`）。
/// 只认数字，用于把前端的 hunkId（`path:oldStart-newStart`）映射回 diff 里的那一段。
fn parse_hunk_starts(line: &str) -> Option<(u32, u32)> {
    let rest = line.strip_prefix("@@ -")?;
    let (old_start, rest) = take_range(rest)?;
    let rest = rest.strip_prefix(" +")?;
    let (new_start, _) = take_range(rest)?;
    Some((old_start, new_start))
}

/// 吃掉 `12` 或 `12,3` 的前半段数字，返回（数字, 余下部分）
fn take_range(s: &str) -> Option<(u32, &str)> {
    let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    let n: u32 = s[..end].parse().ok()?;
    let rest = &s[end..];
    let rest = match rest.strip_prefix(',') {
        Some(r) => {
            let e = r.find(|c: char| !c.is_ascii_digit()).unwrap_or(r.len());
            &r[e..]
        }
        None => rest,
    };
    Some((n, rest))
}

/// 从单文件 diff 的原始字节里切出「文件头 + 指定 hunk」的补丁。
///
/// 为什么不按前端的行文本自己拼补丁：补丁必须与目标文件的**字节**逐字节一致，
/// GBK 仓库的正文一旦解码成 UTF-8 再写回就对不上了；`git diff` 的输出本来就是
/// 这份仓库的原始字节，直接按行切片最安全，也不受行尾风格影响。
fn extract_hunk_patch(raw: &[u8], old_start: u32, new_start: u32) -> Option<Vec<u8>> {
    let lines: Vec<&[u8]> = raw.split_inclusive(|&b| b == b'\n').collect();
    let first_hunk = lines.iter().position(|l| l.starts_with(b"@@"))?;
    // 文件头（diff --git / index / --- / +++）在所有 hunk 之前
    let mut start = None;
    for (i, line) in lines.iter().enumerate().skip(first_hunk) {
        if !line.starts_with(b"@@") {
            continue;
        }
        let text = String::from_utf8_lossy(&line[..line.len().min(96)]);
        if parse_hunk_starts(&text) == Some((old_start, new_start)) {
            start = Some(i);
            break;
        }
    }
    let from = start?;
    let mut to = lines.len();
    for (i, line) in lines.iter().enumerate().skip(from + 1) {
        if line.starts_with(b"@@") || line.starts_with(b"diff --git ") {
            to = i;
            break;
        }
    }
    let mut out = Vec::with_capacity(256);
    for line in &lines[..first_hunk] {
        out.extend_from_slice(line);
    }
    for line in &lines[from..to] {
        out.extend_from_slice(line);
    }
    // 末尾行可能没有换行（`\ No newline at end of file`）：补上，否则 git apply 会当成坏补丁
    if !out.is_empty() && !out.ends_with(b"\n") {
        out.push(b'\n');
    }
    Some(out)
}

/// 应用一份单 hunk 补丁。`cached` = 只改索引（暂存/取消暂存），否则改工作区。
/// `--unidiff-zero` 是 `git diff --unified=0` 产物的配套开关，缺了它会因「零上下文」被拒。
fn apply_hunk_patch_at(
    exe: &Path,
    root: &Path,
    patch: &[u8],
    cached: bool,
    reverse: bool,
) -> Result<(), GitError> {
    let mut args: Vec<&str> = vec!["apply", "--unidiff-zero", "--whitespace=nowarn"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("-R");
    }
    args.push("-");
    exec_bytes_at(exe, root, &args, Some(patch), None)?;
    Ok(())
}

/// 重新取一次单文件 diff 并切出指定 hunk 的补丁（staged=true 取 `--cached` 端点）
fn hunk_patch_of_at(
    exe: &Path,
    root: &Path,
    path: &str,
    old_start: u32,
    new_start: u32,
    staged: bool,
) -> Result<Vec<u8>, GitError> {
    let endpoint = if staged { "index-vs-head" } else { "worktree-vs-head" };
    let args = hunk_diff_args(endpoint, None, None, path)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let raw = exec_bytes_at(exe, root, &refs, None, None)?;
    extract_hunk_patch(&raw, old_start, new_start).ok_or_else(|| {
        git_error(
            "这一处改动已不在了（可能刚被暂存/还原/编辑过），请刷新差异后重试",
            "git_stage_hunk",
        )
    })
}

/// 只暂存这一块改动：`git diff` 的补丁应用到索引，工作区与其它 hunk 不受影响。
#[tauri::command(async)]
pub async fn git_stage_hunk(
    app: AppHandle,
    root: String,
    path: String,
    old_start: u32,
    new_start: u32,
) -> Result<GitMutation, GitError> {
    let paths = validate_paths(Path::new(&root), &[path])?;
    let path = paths[0].clone();
    let exe = find_git(&app)
        .ok_or_else(|| git_error("未检测到 git，请先安装 Git 并重启应用", "git"))?;
    let root_path = Path::new(&root);
    let patch = hunk_patch_of_at(&exe, root_path, &path, old_start, new_start, false)?;
    apply_hunk_patch_at(&exe, root_path, &patch, true, false)?;
    Ok(GitMutation {
        root,
        paths: vec![path],
        // 只动索引、工作区文件没变：不必重读已打开缓冲
        mutating: false,
    })
}

/// 只还原这一块改动：
/// - `staged=false`（未暂存视角）：反向应用到工作区 = 丢弃这一块（其余改动保留）；
/// - `staged=true`（已暂存视角）：反向应用到索引 = 取消暂存这一块（工作区不动）。
#[tauri::command(async)]
pub async fn git_restore_hunk(
    app: AppHandle,
    root: String,
    path: String,
    old_start: u32,
    new_start: u32,
    staged: bool,
) -> Result<GitMutation, GitError> {
    let paths = validate_paths(Path::new(&root), &[path])?;
    let path = paths[0].clone();
    let exe = find_git(&app)
        .ok_or_else(|| git_error("未检测到 git，请先安装 Git 并重启应用", "git"))?;
    let root_path = Path::new(&root);
    let patch = hunk_patch_of_at(&exe, root_path, &path, old_start, new_start, staged)?;
    apply_hunk_patch_at(&exe, root_path, &patch, staged, true)?;
    Ok(GitMutation {
        root,
        paths: vec![path],
        mutating: !staged,
    })
}

/// P3 预留：AI 会话的「接受/拒绝」落盘入口。当前版本一律拒绝 —— 前端据此把按钮置灰，
/// 协议先占位，将来接沙箱写盘时不必改前端调用点。
#[tauri::command(async)]
pub async fn review_action(_session_id: String, _action: String) -> Result<(), String> {
    Err("not supported：当前版本不支持 AI 落盘操作".to_string())
}

// ── G3：分支列表 / checkout / 新建分支 ─────────────────────────

/// 解析 `git branch --format='%(HEAD) %(refname:short)'` 行 → (是否当前, 分支名)。
/// detached HEAD 行形如 `* (HEAD detached at 51c2b2a)`，过滤掉不作为可选分支。
fn parse_branch_lines(raw: &str) -> Vec<(bool, String)> {
    raw.lines()
        .filter_map(|line| {
            let line = line.trim_end_matches('\r');
            let (current, name) = if let Some(rest) = line.strip_prefix('*') {
                (true, rest.trim_start())
            } else if let Some(rest) = line.strip_prefix(' ') {
                (false, rest.trim_start())
            } else {
                return None;
            };
            if name.is_empty() || name.starts_with("(HEAD detached") {
                return None;
            }
            Some((current, name.to_string()))
        })
        .collect()
}

/// checkout ref 白名单校验（纯函数，便于单测）：
/// - 必须与本地分支列表中的名字精确比对，或为合法 oid（十六进制 4–64）走 detached；
/// - 拒绝以 `-` 开头（防被 git 当选项）、空串、NUL/换行注入。
/// 返回 (ref, 是否 detached)。
fn validate_checkout_ref<'a>(refr: &'a str, branches: &[(bool, String)]) -> Result<(&'a str, bool), GitError> {
    if refr.is_empty()
        || refr.starts_with('-')
        || refr.contains('\0')
        || refr.contains('\n')
        || refr.contains('\r')
    {
        return Err(git_error(
            "非法的分支名/提交哈希（空、以 - 开头或含控制字符）",
            "validate_checkout_ref",
        ));
    }
    if branches.iter().any(|(_, name)| name == refr) {
        return Ok((refr, false));
    }
    if oid_regex_ok(refr) {
        return Ok((refr, true));
    }
    Err(git_error(
        format!("引用「{refr}」既不是本地分支也不是合法提交哈希"),
        "validate_checkout_ref",
    ))
}

fn oid_regex_ok(oid: &str) -> bool {
    oid.len() >= 4
        && oid.len() <= 64
        && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 分支名合法性预校验（纯函数）：与 `git check-ref-format --branch` 同口径的常见拒绝项；
/// 最终仍由 git 自身校验（Rust 侧再跑一次 check-ref-format，防绕过前端）。
pub(crate) fn validate_branch_name(name: &str) -> Result<(), GitError> {
    let bad = name.is_empty()
        || name.starts_with('-')
        || name.contains('\0')
        || name.contains('\n')
        || name.contains('\r')
        || name.contains(' ')
        || name.contains("..")
        || name.ends_with('/')
        || name.ends_with('.')
        || name.ends_with(".lock");
    if bad {
        return Err(git_error(
            "分支名不合法（空、空格、以 - 开头、含 ..、以 / 或 .lock 结尾等）",
            "validate_branch_name",
        ));
    }
    // 禁止 git 保留字符：~ ^ : ? * [ \ 与 @{
    if name.chars().any(|c| matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
        || name.contains("@{")
    {
        return Err(git_error("分支名含 git 保留字符", "validate_branch_name"));
    }
    Ok(())
}

/// 分支列表原文（本地；detached 行由前端据 HEAD 处理）。空仓库返回空原文。
#[tauri::command(async)]
pub async fn git_branches(app: AppHandle, root: String) -> Result<GitBranchesRaw, GitError> {
    let raw = exec(
        &app,
        Path::new(&root),
        &["branch", "--format=%(HEAD) %(refname:short)"],
        None,
    )?;
    Ok(GitBranchesRaw { root, raw })
}

/// G4：全部本地/远程分支与标签的完整 ref（每行 `refs/heads/…` / `refs/remotes/…` / `refs/tags/…`）。
/// 供 Graph 过滤条按任意引用过滤；空仓库返回空原文，解析/分类在前端 refModel.ts。
#[tauri::command(async)]
pub async fn git_refs(app: AppHandle, root: String) -> Result<GitRefsRaw, GitError> {
    let raw = exec(
        &app,
        Path::new(&root),
        &["for-each-ref", "--format=%(refname)"],
        None,
    )?;
    Ok(GitRefsRaw { root, raw })
}

/// 切换分支 / detached 到提交哈希。ref 先与分支列表比对，未命中再按 oid 校验；
/// 任何以 `-` 开头的输入被拒（防选项注入）。成功后 mutating=true 触发全量重读。
#[tauri::command(async)]
pub async fn git_checkout_ref(
    app: AppHandle,
    root: String,
    refr: String,
) -> Result<GitMutation, GitError> {
    let root_path = Path::new(&root);
    let raw = exec(
        &app,
        root_path,
        &["branch", "--format=%(HEAD) %(refname:short)"],
        None,
    )?;
    let branches = parse_branch_lines(&raw);
    let (target, detached) = validate_checkout_ref(&refr, &branches)?;
    if detached {
        exec(&app, root_path, &["checkout", "--detach", target], None)?;
    } else {
        exec(&app, root_path, &["checkout", target], None)?;
    }
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: true,
    })
}

/// 新建分支并切换。前端预校验 + Rust 再跑 `check-ref-format --branch` 双重校验，
/// 防绕过前端；空仓库 unborn HEAD 下 `checkout -b` 实测可用（分支创建不依赖 HEAD）。
#[tauri::command(async)]
pub async fn git_branch_create(
    app: AppHandle,
    root: String,
    name: String,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&name)?;
    let root_path = Path::new(&root);
    exec(&app, root_path, &["check-ref-format", "--branch", &name], None)?;
    exec(&app, root_path, &["checkout", "-b", &name], None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: true,
    })
}

/// U2：读取当前未合并（冲突）路径。冲突态里的 `git diff --diff-filter=U` 本身会成功返回，
/// 只在读取失败时降级为空列表——不能让它盖掉真正的 revert 失败原因。
pub(crate) fn unmerged_paths(app: &AppHandle, root: &Path) -> Vec<String> {
    let raw = exec(
        app,
        root,
        &["diff", "--name-only", "--diff-filter=U", "-z", "--no-ext-diff", "--no-color"],
        None,
    )
    .unwrap_or_default();
    parse_unmerged_paths(&raw)
}

/// NUL 分隔的 `diff --name-only --diff-filter=U` 原文 → 去空路径（纯函数，可单测）
fn parse_unmerged_paths(raw: &str) -> Vec<String> {
    raw.split('\0')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// U2：从指定提交新建分支，**不切换**（caller 仍在原分支）。起点 oid 走同一套 4–64 位
/// 十六进制校验，并先 `rev-parse --verify` 确保是真实提交；参数全程数组传参。
#[tauri::command(async)]
pub async fn git_branch_create_at(
    app: AppHandle,
    root: String,
    name: String,
    oid: String,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&name)?;
    validate_oid(&oid)?;
    let root_path = Path::new(&root);
    exec(&app, root_path, &["check-ref-format", "--branch", &name], None)?;
    exec(
        &app,
        root_path,
        &["rev-parse", "--verify", &format!("{oid}^{{commit}}")],
        None,
    )?;
    exec(&app, root_path, &["branch", &name, &oid], None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        // 只写 refs，不动工作区：前端按 branch 发事件刷 Graph / chip，不重读缓冲
        mutating: false,
    })
}

// ── U3：分支富列表 / 重命名 / 删除 / 合并 / 变基 / 中止操作 ─────────

/// for-each-ref 字段：HEAD 标记、短名、完整 ref、oid、upstream、track、时间、subject、symref。
/// 记录以 RS 分隔、字段 NUL 分隔，解析交给前端 branchListModel.ts（可 Node 单测）。
// 注意：for-each-ref 的十六进制转义是 `%XX`（如 `%1e`），不是 log 的 `%xNN`；
// 写成 `%x1e` 会原样输出，前端按 RS 切分将得到空列表。
const BRANCH_LIST_FORMAT: &str = "%(HEAD)%00%(refname:short)%00%(refname)%00%(objectname)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:unix)%00%(subject)%00%(symref)%1e";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchListRaw {
    pub root: String,
    pub raw: String,
}

/// U3：本地 + 远程分支富列表（一次 git 进程拿齐 tip/upstream/↑↓/时间/摘要）。
/// 远程符号引用 `refs/remotes/<name>/HEAD` 也返回，前端按 symref 过滤。
#[tauri::command(async)]
pub async fn git_branch_list(app: AppHandle, root: String) -> Result<GitBranchListRaw, GitError> {
    let raw = exec(
        &app,
        Path::new(&root),
        &[
            "for-each-ref",
            &format!("--format={BRANCH_LIST_FORMAT}"),
            "refs/heads",
            "refs/remotes",
        ],
        None,
    )?;
    Ok(GitBranchListRaw { root, raw })
}

/// U3：merge / rebase / pull 的共同前置——已跟踪文件必须干净。
/// 未跟踪文件（构建产物）不阻止操作，避免把用户逼去提交垃圾文件。
pub(crate) fn ensure_tracked_clean(
    app: &AppHandle,
    root: &Path,
    action: &str,
) -> Result<(), GitError> {
    let status = exec(
        app,
        root,
        &["status", "--porcelain", "--untracked-files=no", "-z"],
        None,
    )?;
    if status.chars().any(|c| !c.is_whitespace() && c != '\0') {
        return Err(git_error(
            format!("工作区有未提交改动，无法{action}。请先提交或储藏后再试。"),
            "ensure_tracked_clean",
        ));
    }
    Ok(())
}

/// 合并/变基失败时把未合并路径与操作名结构化回 GitError（UI 据此给中止入口）。
fn with_conflicts(
    app: &AppHandle,
    root: &Path,
    action: &str,
    operation: &str,
    mut err: GitError,
) -> GitError {
    let conflicts = unmerged_paths(app, root);
    if !conflicts.is_empty() {
        err.message = format!("{action}冲突：{}", conflicts.join("、"));
        if !err.stderr.is_empty() {
            err.stderr.push('\n');
        }
        err.stderr.push_str(&format!("冲突文件：{}", conflicts.join("、")));
        err.operation = Some(operation.to_string());
        err.conflicts = conflicts;
    }
    err
}

/// U3：重命名分支（`git branch -m`）。old 允许是当前分支；新名走双重校验。
#[tauri::command(async)]
pub async fn git_branch_rename(
    app: AppHandle,
    root: String,
    old: String,
    new: String,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&old)?;
    validate_branch_name(&new)?;
    let root_path = Path::new(&root);
    exec(&app, root_path, &["check-ref-format", "--branch", &new], None)?;
    exec(&app, root_path, &["branch", "-m", &old, &new], None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

/// U3：删除分支。当前分支明确拒绝（git 也会拒绝，但这里给可读文案）；
/// force=false 走 `-d`（未合并拒绝），force=true 才走 `-D`（前端必须二次确认）。
#[tauri::command(async)]
pub async fn git_branch_delete(
    app: AppHandle,
    root: String,
    name: String,
    force: bool,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&name)?;
    let root_path = Path::new(&root);
    let current = exec(
        &app,
        root_path,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        None,
    )
    .unwrap_or_default();
    if current.trim() == name {
        return Err(git_error(
            "不能删除当前分支，请先切换到其他分支",
            "git_branch_delete",
        ));
    }
    let flag = if force { "-D" } else { "-d" };
    exec(&app, root_path, &["branch", flag, &name], None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

/// U3：把 name 合并到当前分支（`git merge --no-edit`）。前置工作区干净；
/// 冲突时结构化 conflicts + operation=merge，不自动 abort（中止入口统一在右栏/侧栏）。
#[tauri::command(async)]
pub async fn git_branch_merge(
    app: AppHandle,
    root: String,
    name: String,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&name)?;
    let root_path = Path::new(&root);
    ensure_tracked_clean(&app, root_path, "合并")?;
    match exec(&app, root_path, &["merge", "--no-edit", &name], None) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(err) => Err(with_conflicts(&app, root_path, "合并", "merge", err)),
    }
}

/// U3：把当前分支变基到 name（`git rebase`）。前置工作区干净；冲突结构化后
/// UI 显示「中止变基」，绝不自动继续/跳过。
#[tauri::command(async)]
pub async fn git_branch_rebase(
    app: AppHandle,
    root: String,
    name: String,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&name)?;
    let root_path = Path::new(&root);
    ensure_tracked_clean(&app, root_path, "变基")?;
    match exec(&app, root_path, &["rebase", &name], None) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(err) => Err(with_conflicts(&app, root_path, "变基", "rebase", err)),
    }
}

/// U3：中止当前合并 / 变基 / 拣选 / revert。按 git 的状态文件探测，不信任前端传操作名。
#[tauri::command(async)]
pub async fn git_abort_operation(app: AppHandle, root: String) -> Result<GitMutation, GitError> {
    let root_path = Path::new(&root);
    let exists = |name: &str| -> bool {
        let p = exec(
            &app,
            root_path,
            &["rev-parse", "--git-path", name],
            None,
        )
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
        !p.is_empty() && root_path.join(p).exists()
    };
    let args: &[&str] = if exists("MERGE_HEAD") {
        &["merge", "--abort"]
    } else if exists("rebase-merge") || exists("rebase-apply") {
        &["rebase", "--abort"]
    } else if exists("CHERRY_PICK_HEAD") {
        &["cherry-pick", "--abort"]
    } else if exists("REVERT_HEAD") {
        &["revert", "--abort"]
    } else {
        return Err(git_error(
            "当前没有可中止的合并、变基或拣选操作",
            "git_abort_operation",
        ));
    };
    exec(&app, root_path, args, None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: true,
    })
}

/// U2：撤销指定提交的改动（`git revert --no-edit`），不自动改历史。
/// 冲突时把未合并文件结构化回 GitError.conflicts，并附在 stderr 末尾供 UI 直接显示。
#[tauri::command(async)]
pub async fn git_revert(app: AppHandle, root: String, oid: String) -> Result<GitMutation, GitError> {
    validate_oid(&oid)?;
    let root_path = Path::new(&root);
    // 前置：工作区必须干净，否则 revert 会带着用户改动进入冲突态
    let status = exec(
        &app,
        root_path,
        &["status", "--porcelain", "--untracked-files=no", "-z"],
        None,
    )?;
    if status.chars().any(|c| !c.is_whitespace() && c != '\0') {
        return Err(git_error(
            "工作区有未提交改动，无法 Revert。请先提交或储藏后再试。",
            "git_revert",
        ));
    }
    match exec(&app, root_path, &["revert", "--no-edit", &oid], None) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(mut err) => {
            let conflicts = unmerged_paths(&app, root_path);
            if !conflicts.is_empty() {
                err.message = format!("Revert 冲突：{}", conflicts.join("、"));
                if !err.stderr.is_empty() {
                    err.stderr.push('\n');
                }
                err.stderr.push_str(&format!("冲突文件：{}", conflicts.join("、")));
            }
            err.operation = Some("revert".to_string());
            err.conflicts = conflicts;
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_outside_paths() {
        let root = env::temp_dir();
        let bad = vec![
            "../evil.txt".to_string(),
            r"C:\Windows\win.ini".to_string(),
            "/etc/passwd".to_string(),
            "nul\0byte.txt".to_string(),
        ];
        assert!(validate_paths(&root, &bad).is_err());
    }

    #[test]
    fn accepts_relative_paths_and_requires_nonempty() {
        let root = env::temp_dir();
        let good = vec!["src/main.tex".to_string(), "images/图 1.png".to_string()];
        assert_eq!(validate_paths(&root, &good).unwrap(), good);
        assert!(validate_paths(&root, &[]).is_err());
    }

    #[test]
    fn unstage_uses_rm_cached_when_head_unborn() {
        assert_eq!(unstage_args(false), vec!["rm", "--cached", "--"]);
        assert_eq!(unstage_args(true), vec!["restore", "--staged", "--"]);
    }

    #[test]
    fn decodes_gbk_diff_body_by_detected_encoding() {
        let gbk = encoding_rs::GBK;
        let (body, _, _) = gbk.encode("中文行 & 公式 $x^2$");
        let mut raw = b"diff --git a/main.tex b/main.tex\n--- a/main.tex\n+++ b/main.tex\n@@ -1 +1 @@\n-".to_vec();
        raw.extend_from_slice(&body);
        raw.push(b'\n');
        let text = decode_diff_bytes(&raw, gbk);
        assert!(text.contains("中文行 & 公式 $x^2$"), "GBK 正文按探测编码解码：{text}");
        assert!(text.contains("+++ b/main.tex"), "元信息行保持 UTF-8");
    }

    #[test]
    fn decodes_utf8_diff_and_keeps_plus_prefix_body() {
        let mut raw = b"--- a/x.tex\n+++ b/x.tex\n@@ -1 +1 @@\n+++ ".to_vec();
        raw.extend_from_slice("这是新增的加号行".as_bytes());
        raw.push(b'\n');
        let text = decode_diff_bytes(&raw, encoding_rs::UTF_8);
        assert!(text.contains("+++ 这是新增的加号行"), "hunk 内 +++ 开头的内容不被当元信息：{text}");
    }

    #[test]
    fn log_args_cover_scope_and_pagination() {
        let all = log_args("all", true, 200, 200, true, None);
        assert!(all.iter().any(|a| a == "--all"));
        assert!(all.iter().any(|a| a == "--decorate=full"));
        assert!(all.iter().any(|a| a == "201"), "limit+1 判 hasMore");
        assert!(all.iter().any(|a| a == "--skip"));
        let local = log_args("all", false, 0, 50, true, None);
        assert!(local.iter().any(|a| a == "--branches"));
        assert!(!local.iter().any(|a| a == "--all"));
        assert!(local.iter().any(|a| a == "HEAD"));
        let unborn = log_args("all", false, 0, 50, false, None);
        assert!(!unborn.iter().any(|a| a == "HEAD"), "空仓库不能带 HEAD");
        let head = log_args("head", false, 0, 50, true, None);
        assert!(head.iter().any(|a| a == "HEAD"));
    }

    #[test]
    fn log_args_ref_override_and_validate_log_ref() {
        let oid = "0123456789abcdef0123456789abcdef01234567";
        let filtered = log_args("all", true, 0, 50, true, Some(oid));
        assert!(filtered.iter().any(|a| a == oid), "过滤引用解析为 oid 作为范围");
        assert!(!filtered.iter().any(|a| a == "--all"), "指定引用时忽略原作用域");
        assert!(!filtered.iter().any(|a| a == "HEAD"), "指定引用时不再追加 HEAD");
        assert!(validate_log_ref("refs/heads/feature/中文").is_ok());
        for bad in ["", "--all", "-x", "refs/heads/a\nb", "a\0b"] {
            assert!(validate_log_ref(bad).is_err(), "bad log ref: {bad}");
        }
    }

    #[test]
    fn trim_log_records_detects_more_and_keeps_rs() {
        let raw = "a\x1e\nb\x1e\n".to_string();
        assert_eq!(trim_log_records(&raw, 2), (raw.clone(), false));
        assert_eq!(
            trim_log_records(&raw, 1),
            ("a\x1e".to_string(), true),
            "裁到第一条 RS 后，仍留 RS 供前端 split"
        );
    }

    #[test]
    fn validate_oid_rejects_ref_injection() {
        assert!(validate_oid("0123456789abcdef").is_ok());
        for bad in ["HEAD", "--all", "abc", "", "zzzzzzzz", "1234567890abcdef\n"] {
            assert!(validate_oid(bad).is_err(), "bad oid: {bad}");
        }
    }

    #[test]
    fn parse_branch_lines_skips_detached_and_current_mark() {
        let raw = "* (HEAD detached at 51c2b2a)\r\n  dev\r\n* feature/中文-x\r\n  main\r\n";
        let parsed = parse_branch_lines(raw);
        assert_eq!(
            parsed,
            vec![
                (false, "dev".to_string()),
                (true, "feature/中文-x".to_string()),
                (false, "main".to_string()),
            ],
            "detached 伪分支被过滤，* 标记正确解析"
        );
    }

    #[test]
    fn validate_checkout_ref_allows_known_branch_or_oid_only() {
        let branches = parse_branch_lines("* dev\n  feature/中文-x\n  main\n");
        assert_eq!(validate_checkout_ref("dev", &branches).unwrap(), ("dev", false));
        assert_eq!(
            validate_checkout_ref("feature/中文-x", &branches).unwrap(),
            ("feature/中文-x", false)
        );
        assert_eq!(
            validate_checkout_ref("0123456789abcdef", &branches).unwrap(),
            ("0123456789abcdef", true),
            "未命中分支列表的合法 oid → detached"
        );
        for bad in [
            "--orphan", "HEAD", "nope", "abc", "", "a\nb", "a\0b", "../evil",
        ] {
            assert!(validate_checkout_ref(bad, &branches).is_err(), "bad ref: {bad}");
        }
    }

    #[test]
    fn parse_unmerged_paths_keeps_order_and_drops_empty() {
        let raw = "src/main.tex\0fig/a.png\0\0  \0";
        assert_eq!(
            parse_unmerged_paths(raw),
            vec!["src/main.tex".to_string(), "fig/a.png".to_string()]
        );
        assert!(parse_unmerged_paths("").is_empty(), "无冲突时不该有路径");
    }

    #[test]
    fn branch_create_at_inputs_share_existing_guards() {
        // 起点 oid 与分支名两条校验链复用 G2/G3 的守卫，拒绝选项注入与非法 ref 字符
        assert!(validate_oid("0123456789abcdef0123456789abcdef01234567").is_ok());
        assert!(validate_oid("--all").is_err());
        assert!(validate_branch_name("feature/from-commit").is_ok());
        assert!(validate_branch_name("--upload-pack=x").is_err());
    }

    #[test]
    fn validate_branch_name_rejects_git_reserved_chars() {
        for good in ["feature/中文-x", "fix-1", "新分支"] {
            assert!(validate_branch_name(good).is_ok(), "good: {good}");
        }
        for bad in [
            "", "-evil", "has space", "a..b", "trail/", "trail.", "x.lock",
            "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a@{b",
        ] {
            assert!(validate_branch_name(bad).is_err(), "bad: {bad}");
        }
    }

    // ── D0：结构化 hunk ────────────────────────────────────────

    #[test]
    fn hunk_headers_only_take_at_at_and_drop_function_context() {
        // 正文故意放非 UTF-8 字节：头行提取全程不碰正文，证明编码安全
        let mut raw = b"diff --git a/main.tex b/main.tex\n--- a/main.tex\n+++ b/main.tex\n@@ -1,2 +1,3 @@ \xe4\xb8\xad".to_vec();
        raw.extend_from_slice(&[0xD6, 0xD0]); // GBK「中」的残字节，不能影响头行
        raw.push(b'\n');
        raw.extend_from_slice(b"-old\n+new\n@@ -9 +10,0 @@\n");
        let headers = hunk_headers(&raw);
        assert_eq!(
            headers,
            vec![
                "@@ -1,2 +1,3 @@".to_string(),
                "@@ -9 +10,0 @@".to_string(),
            ],
            "只留 @@ 头且截到第二个 @@（尾部函数上下文可能是 GBK）"
        );
        assert!(!headers.iter().any(|h| h.contains("+++")), "+++ 元信息行不当头行");
    }

    #[test]
    fn hunk_headers_ignores_malformed_and_body_lines() {
        let raw = b"@@ -1 +1\n@@ -- +-- @@\n@@ -3,4 +3,4 @@\r\n";
        assert_eq!(
            hunk_headers(raw),
            vec!["@@ -- +-- @@".to_string(), "@@ -3,4 +3,4 @@".to_string()],
            "缺第二个 @@ 的行整条丢弃；数字非法也照交前端解析器判空"
        );
    }

    #[test]
    fn hunk_diff_args_map_endpoints_and_reject_unknown() {
        let wt = hunk_diff_args("worktree-vs-head", None, None, "src/main.tex").unwrap();
        assert_eq!(wt[0], "diff");
        assert!(wt.iter().any(|a| a == "--unified=0"));
        assert!(!wt.iter().any(|a| a == "--cached"));
        assert_eq!(wt.last().unwrap(), "src/main.tex");
        assert_eq!(wt[wt.len() - 2], "--");

        let idx = hunk_diff_args("index-vs-head", None, None, "src/main.tex").unwrap();
        assert!(idx.iter().any(|a| a == "--cached"), "暂存区视角走 --cached");

        let base = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let target = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let commit = hunk_diff_args("commit-vs-parent", Some(base), Some(target), "src/main.tex").unwrap();
        assert_eq!(commit[commit.len() - 4], base);
        assert_eq!(commit[commit.len() - 3], target);
        assert_eq!(commit[commit.len() - 2], "--");
        assert!(hunk_diff_args("commit-vs-parent", None, Some(target), "a.tex").is_err());
        assert!(hunk_diff_args("commit-vs-parent", Some(base), None, "a.tex").is_err());
        assert!(
            hunk_diff_args("commit-vs-parent", Some("--all"), Some(target), "a.tex").is_err(),
            "参数注入必须被 oid 校验拦住"
        );

        for bad in ["", "--cached", "worktree", "head"] {
            assert!(
                hunk_diff_args(bad, None, None, "a.tex").is_err(),
                "bad endpoint: {bad}"
            );
        }
    }

    #[test]
    fn decode_side_detects_gbk_and_keeps_line_numbers() {
        let gbk = encoding_rs::GBK;
        let (body, _, _) = gbk.encode("第一行中文\r\n第二行 $x^2$\r\n");
        let lines = decode_side(&body).unwrap();
        assert_eq!(
            lines,
            vec!["第一行中文".to_string(), "第二行 $x^2$".to_string()],
            "GBK 正文按探测编码解码，CRLF 归一且末尾换行不产生空行"
        );
        assert_eq!(decode_side(b"").unwrap(), Vec::<String>::new(), "空侧返回空行数组");
    }

    #[test]
    fn decode_side_strips_bom_and_splits_without_trailing_empty() {
        let mut raw = vec![0xEF, 0xBB, 0xBF];
        raw.extend_from_slice("a\nb".as_bytes());
        assert_eq!(decode_side(&raw).unwrap(), vec!["a".to_string(), "b".to_string()]);
        let mut with_blank = Vec::new();
        with_blank.extend_from_slice("a\n\n".as_bytes());
        assert_eq!(
            decode_side(&with_blank).unwrap(),
            vec!["a".to_string(), "".to_string()],
            "末尾空行是真实行，不能 pop"
        );
    }

    #[test]
    fn is_binary_diff_spots_git_binary_markers() {
        assert!(is_binary_diff(b"diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n"));
        assert!(is_binary_diff(b"GIT binary patch\nliteral 12\n"));
        assert!(!is_binary_diff(b"diff --git a/x.tex b/x.tex\n@@ -1 +1 @@\n-a\n+b\n"));
    }

    // ── D5：hunk 级补丁切片 ─────────────────────────────────────

    #[test]
    fn parse_hunk_starts_handles_counts_and_omitted_tails() {
        assert_eq!(parse_hunk_starts("@@ -12,3 +12,4 @@ section"), Some((12, 12)));
        assert_eq!(parse_hunk_starts("@@ -0,0 +1,5 @@"), Some((0, 1)), "新增文件：旧侧 0 起");
        assert_eq!(parse_hunk_starts("@@ -7 +9 @@ 中文上下文"), Some((7, 9)), "省略 count = 1");
        assert_eq!(parse_hunk_starts("@@ -1,0 +2,0 @@"), Some((1, 2)));
        assert_eq!(parse_hunk_starts("@@ garbage"), None);
        assert_eq!(parse_hunk_starts("-12,3 +12,4"), None, "缺 @@ 前缀就不认");
    }

    #[test]
    fn extract_hunk_patch_keeps_header_and_only_that_hunk() {
        let raw = b"diff --git a/main.tex b/main.tex\nindex 111..222 100644\n--- a/main.tex\n+++ b/main.tex\n@@ -3,2 +3,2 @@\n-old3\n+new3\n keep\n@@ -20,1 +20,1 @@\n-old20\n+new20\n";
        let patch = extract_hunk_patch(raw, 20, 20).expect("第二个 hunk 能切出来");
        let text = String::from_utf8(patch).unwrap();
        assert!(text.starts_with("diff --git a/main.tex b/main.tex\nindex 111..222 100644\n--- a/main.tex\n+++ b/main.tex\n"), "保留文件头：{text}");
        assert!(text.contains("@@ -20,1 +20,1 @@"), "只含目标 hunk 头");
        assert!(text.contains("-old20") && text.contains("+new20"));
        assert!(!text.contains("-old3"), "不能带上别的 hunk：{text}");

        let first = String::from_utf8(extract_hunk_patch(raw, 3, 3).unwrap()).unwrap();
        assert!(first.contains("-old3") && !first.contains("-old20"), "切第一个 hunk 时截到下一个 @@");
        assert!(extract_hunk_patch(raw, 99, 99).is_none(), "找不到的 hunk 返回 None");
        assert!(extract_hunk_patch(b"no diff here\n", 1, 1).is_none(), "没有 @@ 就不是可切补丁");
    }

    #[test]
    fn extract_hunk_patch_keeps_raw_bytes_and_trailing_newline() {
        // GBK 正文：补丁必须原样保留字节，不能经过任何解码
        let (body, _, _) = encoding_rs::GBK.encode("中文旧行");
        let mut raw = b"--- a/main.tex\n+++ b/main.tex\n@@ -1 +1 @@\n-".to_vec();
        raw.extend_from_slice(&body);
        raw.extend_from_slice(b"\n+new\n");
        // 最后一行故意不带换行（`\ No newline at end of file` 的常见形态）
        raw.extend_from_slice(b"\\ No newline at end of file");
        let patch = extract_hunk_patch(&raw, 1, 1).unwrap();
        assert!(patch.ends_with(b"\n"), "末尾补换行，否则 git apply 视为坏补丁");
        assert!(
            patch.windows(body.len()).any(|w| w == &body[..]),
            "GBK 正文逐字节保留"
        );
    }

    #[test]
    fn extract_hunk_patch_stops_at_next_file() {
        let raw = b"diff --git a/a.tex b/a.tex\n--- a/a.tex\n+++ b/a.tex\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b.tex b/b.tex\n--- a/b.tex\n+++ b/b.tex\n@@ -1 +1 @@\n-p\n+q\n";
        let patch = String::from_utf8(extract_hunk_patch(raw, 1, 1).unwrap()).unwrap();
        assert!(patch.contains("+y"));
        assert!(!patch.contains("b.tex"), "不能把下一个文件的头带进来：{patch}");
    }

    // ── U1：构建产物建议行白名单 / .gitignore 去重追加 ────────────

    #[test]
    fn gitignore_suggestion_whitelist_rejects_arbitrary_rules() {
        for good in [
            "build/", "*.aux", "*.log", "*.out", "*.toc", "*.fls", "*.fdb_latexmk", "*.synctex.gz",
        ] {
            assert!(valid_gitignore_suggestion(good), "good: {good}");
        }
        for bad in [
            "", "*.tex", "node_modules/", "!main.tex", "/etc", "a\nb", "a\0b", "build/ ..", "..",
        ] {
            assert!(!valid_gitignore_suggestion(bad), "bad: {bad}");
        }
    }

    #[test]
    fn append_gitignore_lines_skips_existing_and_appends_once() {
        let root = env::temp_dir().join(format!("zetla-u1-gitignore-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".gitignore"), "*.aux\n*.log").unwrap();

        let got = append_gitignore_lines(
            &root,
            vec!["*.aux".into(), "build/".into(), "*.synctex.gz".into()],
        )
        .unwrap();
        assert!(got.mutating, "有新行时必须写入");
        let content = fs::read_to_string(root.join(".gitignore")).unwrap();
        assert_eq!(content, "*.aux\n*.log\nbuild/\n*.synctex.gz\n");
        assert_eq!(content.matches("*.aux").count(), 1, "已存在的行不重复");

        let again = append_gitignore_lines(&root, vec!["build/".into(), "*.log".into()]).unwrap();
        assert!(!again.mutating, "全部已存在时不写盘");
        assert_eq!(
            fs::read_to_string(root.join(".gitignore")).unwrap(),
            content,
            "重复调用不改变文件"
        );
        assert!(append_gitignore_lines(&root, vec!["*.tex".into()]).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    // ── 子进程统一捕获：输出封顶 / 超时 kill ─────────────────────

    #[test]
    fn read_capped_keeps_limit_plus_one_for_detection() {
        // 读满后继续排空（防管道写满），但内存里只多留 1 字节用于超限判定
        let kept = read_capped(std::io::Cursor::new(vec![b'x'; MAX_OUTPUT + 64]));
        assert_eq!(kept.len(), MAX_OUTPUT + 1);
    }

    #[test]
    fn run_captured_times_out_and_reaps_child() {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping", "-n", "6", "127.0.0.1"]);
            c
        };
        #[cfg(unix)]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 5"]);
            c
        };
        let started = Instant::now();
        match run_captured(&mut cmd, None, Duration::from_millis(200)) {
            Err(CaptureError::TimedOut) => {}
            _ => panic!("期望超时终止"),
        }
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "超时后必须立即 kill，不能等子进程自行退出"
        );
    }

    #[test]
    fn run_captured_returns_stdout_and_status() {
        let Some(exe) = which::which("git").ok() else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let mut cmd = Command::new(exe);
        cmd.arg("--version");
        let out = run_captured(&mut cmd, None, LOCAL_TIMEOUT).expect("git --version 应成功");
        assert!(out.status.success());
        assert!(
            String::from_utf8_lossy(&out.stdout).starts_with("git version"),
            "stdout 应原样带回：{:?}",
            String::from_utf8_lossy(&out.stdout)
        );
    }

    // ── D5：真实 git 端到端（hunk 级暂存/还原）─────────────────────

    /// 建一个临时仓库并提交初始内容；未装 git 时返回 None（测试直接跳过）
    fn temp_repo(tag: &str, file: &str, body: &str) -> Option<(PathBuf, PathBuf)> {
        let exe = which::which("git").ok()?;
        let root = env::temp_dir().join(format!("zetla-d5-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).ok()?;
        let git = |args: &[&str]| {
            let out = Command::new(&exe)
                .current_dir(&root)
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        git(&["init", "-q", "."]);
        git(&["config", "user.email", "a@b.c"]);
        git(&["config", "user.name", "t"]);
        fs::write(root.join(file), body).unwrap();
        git(&["add", "."]);
        git(&["commit", "-qm", "init"]);
        Some((root, exe))
    }

    /// 回归：for-each-ref 的 RS 必须用 `%1e`。曾误写 `%x1e`（log 语法），git 原样输出，
    /// 前端按 RS 切分失败 → 分支页显示 0 个分支。
    #[test]
    fn branch_list_format_emits_real_rs_separator() {
        let Some((root, exe)) = temp_repo("branchlist", "main.tex", "x\n") else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let out = Command::new(&exe)
            .current_dir(&root)
            .args([
                "for-each-ref",
                &format!("--format={BRANCH_LIST_FORMAT}"),
                "refs/heads",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        let raw = String::from_utf8_lossy(&out.stdout);
        assert!(raw.contains('\x1e'), "记录分隔符应为真实 RS：{raw:?}");
        assert!(!raw.contains("%x1e"), "不得把 %x1e 原样输出：{raw:?}");
        let records: Vec<&str> = raw.split('\x1e').filter(|s| !s.trim().is_empty()).collect();
        assert_eq!(records.len(), 1, "初始仓库应有 1 条本地分支记录");
        assert!(records[0].contains('\0'), "字段应以 NUL 分隔：{:?}", records[0]);
    }

    /// 暂存/还原单块：另一块必须原地不动，工作区与索引各自只受自己那一侧影响
    #[test]
    fn stage_and_restore_hunk_touch_only_that_hunk() {
        let body = "a\nb\nc\nd\ne\n";
        let Some((root, exe)) = temp_repo("hunk", "main.tex", body) else {
            eprintln!("跳过：未安装 git");
            return;
        };
        // 两处相隔很远的改动 → 两个 hunk（--unified=0 下互不重叠）
        fs::write(root.join("main.tex"), "a\nB\nc\nd\nE\n").unwrap();
        let diff = exec_bytes_at(&exe, &root, &["diff", "--unified=0", "--", "main.tex"], None, None)
            .unwrap();
        let patch = extract_hunk_patch(&diff, 2, 2).expect("第一处改动可切出补丁");
        apply_hunk_patch_at(&exe, &root, &patch, true, false).unwrap();

        let staged =
            String::from_utf8(exec_bytes_at(&exe, &root, &["diff", "--cached", "--unified=0", "--", "main.tex"], None, None).unwrap())
                .unwrap();
        assert!(staged.contains("+B"), "第一块已进暂存区：{staged}");
        assert!(!staged.contains("+E"), "第二块不能被一起暂存：{staged}");
        let worktree = fs::read_to_string(root.join("main.tex")).unwrap();
        assert!(worktree.contains('E'), "暂存不动工作区");

        // 还原第二块（反向应用到工作区）：E 回到 e，B 保留
        let diff2 = exec_bytes_at(&exe, &root, &["diff", "--unified=0", "--", "main.tex"], None, None)
            .unwrap();
        let patch2 = extract_hunk_patch(&diff2, 5, 5).expect("第二处改动可切出补丁");
        apply_hunk_patch_at(&exe, &root, &patch2, false, true).unwrap();
        let after = fs::read_to_string(root.join("main.tex")).unwrap().replace("\r\n", "\n");
        assert_eq!(after, "a\nB\nc\nd\ne\n", "只还原了第二块：{after}");
        let staged2 =
            String::from_utf8(exec_bytes_at(&exe, &root, &["diff", "--cached", "--unified=0", "--", "main.tex"], None, None).unwrap())
                .unwrap();
        assert!(staged2.contains("+B"), "已暂存的第一块不受还原影响");
        let _ = fs::remove_dir_all(&root);
    }

    /// 已暂存视角的「还原此块」= 取消暂存这一块，工作区内容一字不改
    #[test]
    fn restore_staged_hunk_unstages_without_touching_worktree() {
        let Some((root, exe)) = temp_repo("unstage", "main.tex", "a\nb\nc\n") else {
            eprintln!("跳过：未安装 git");
            return;
        };
        fs::write(root.join("main.tex"), "A\nb\nC\n").unwrap();
        let diff = exec_bytes_at(&exe, &root, &["diff", "--unified=0", "--", "main.tex"], None, None)
            .unwrap();
        // 两块都先暂存
        apply_hunk_patch_at(&exe, &root, &extract_hunk_patch(&diff, 1, 1).unwrap(), true, false).unwrap();
        apply_hunk_patch_at(&exe, &root, &extract_hunk_patch(&diff, 3, 3).unwrap(), true, false).unwrap();
        // 从已暂存 diff 里反向还原第一块
        let cached = exec_bytes_at(&exe, &root, &["diff", "--cached", "--unified=0", "--", "main.tex"], None, None).unwrap();
        apply_hunk_patch_at(&exe, &root, &extract_hunk_patch(&cached, 1, 1).unwrap(), true, true).unwrap();

        let staged = String::from_utf8(exec_bytes_at(&exe, &root, &["diff", "--cached", "--unified=0", "--", "main.tex"], None, None).unwrap()).unwrap();
        assert!(!staged.contains("+A"), "第一块已退出暂存区：{staged}");
        assert!(staged.contains("+C"), "第二块仍在暂存区：{staged}");
        let worktree = fs::read_to_string(root.join("main.tex")).unwrap();
        assert!(worktree.contains('A') && worktree.contains('C'), "取消暂存不动工作区");
        let _ = fs::remove_dir_all(&root);
    }

    /// E1：init 创建 .git 与默认 .gitignore；重复执行不覆盖已有 .gitignore，工作区其它文件不变
    #[test]
    fn git_init_is_idempotent_and_creates_gitignore_once() {
        let Some(exe) = which::which("git").ok() else {
            eprintln!("跳过：未安装 git");
            return;
        };
        let root = env::temp_dir().join(format!("zetla-e1-init-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("main.tex"), "hello\n").unwrap();

        assert!(git_init_at(&exe, &root).unwrap(), "首次初始化应新建 .gitignore");
        assert!(root.join(".git").is_dir(), "项目根出现 .git");
        assert_eq!(
            fs::read_to_string(root.join(".gitignore")).unwrap(),
            INIT_GITIGNORE,
            "默认忽略规则与白名单一致"
        );

        fs::write(root.join(".gitignore"), "# keep me\n").unwrap();
        assert!(!git_init_at(&exe, &root).unwrap(), "已有 .gitignore 不应再算新建");
        assert_eq!(
            fs::read_to_string(root.join(".gitignore")).unwrap(),
            "# keep me\n",
            "重复 init 不覆盖已有 .gitignore"
        );
        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), "hello\n");
        let _ = fs::remove_dir_all(&root);
    }

    /// E1：git init 失败时回滚本次新建的 .gitignore，不留半截状态
    #[test]
    fn git_init_rolls_back_gitignore_when_git_fails() {
        let root = env::temp_dir().join(format!("zetla-e1-init-fail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let bad_exe = root.join("zetla-no-such-git");
        assert!(git_init_at(&bad_exe, &root).is_err());
        assert!(!root.join(".gitignore").exists(), "失败后不应留下 .gitignore");
        let _ = fs::remove_dir_all(&root);
    }
}
