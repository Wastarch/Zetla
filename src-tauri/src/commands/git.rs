// Git 客户端集成 · G0：Rust 命令层（git CLI 外部调用，不引 git2）
// 设计真源 docs/dev/Git客户端集成/Git客户端集成方案.md D1/D3。
// 硬约束：
//   ① 参数数组传参，绝不经 shell；路径参数相对项目根、拒绝 .. / 绝对路径 / NUL；
//   ② commit message 走 stdin（git commit -F -），杜绝引号转义问题；
//   ③ 全部命令 async 丢线程池（terminal.rs 0xCFFFFFFF 教训），GIT_TERMINAL_PROMPT=0 禁交互凭据；
//   ④ 输出上限保护，错误结构化（message / command / exitCode / stderr）；
//   ⑤ status 返回 porcelain v2 -z 原文，解析交给前端纯函数 statusModel.ts（可 Node 单测）。
use serde::Serialize;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::AppHandle;

/// 单条命令 stdout/stderr 收集上限（8 MiB）；超限直接报错，避免恶意/巨型仓库撑爆内存
const MAX_OUTPUT: usize = 8 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDetect {
    pub available: bool,
    pub version: Option<String>,
    /// 实际使用的 git 可执行文件路径
    pub path: Option<String>,
    /// 未找到时的提示（available=false）
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusRaw {
    pub root: String,
    /// `git status --porcelain=v2 --branch -z` 原文（NUL 分隔记录，JSON 中转义为 \u0000）
    pub porcelain: String,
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
pub struct GitError {
    pub message: String,
    pub command: String,
    pub exit_code: Option<i32>,
    pub stderr: String,
}

impl std::fmt::Display for GitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

fn git_error(message: impl Into<String>, command: &str) -> GitError {
    GitError {
        message: message.into(),
        command: command.to_string(),
        exit_code: None,
        stderr: String::new(),
    }
}

fn exe_name() -> &'static str {
    if cfg!(windows) { "git.exe" } else { "git" }
}

///  augmented PATH：受管 TeX 目录在前（与终端一致），原 PATH 在后
fn augmented_path(app: &AppHandle) -> OsString {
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

/// 执行 git 子进程：cwd=项目根、参数数组、stdin 可选、禁交互凭据、输出封顶、错误结构化。
fn exec(
    app: &AppHandle,
    root: &Path,
    args: &[&str],
    stdin: Option<&str>,
) -> Result<String, GitError> {
    let exe = find_git(app)
        .ok_or_else(|| git_error("未检测到 git，请先安装 Git 并重启应用", "git"))?;
    if !root.is_dir() {
        return Err(git_error(
            format!("项目目录不存在或不是目录：{}", root.display()),
            "git",
        ));
    }
    let mut cmd = Command::new(exe);
    cmd.current_dir(root)
        .args(args)
        .env("PATH", augmented_path(app))
        // 绝不弹凭据输入框：Tauri UI 线程会被交互提示拖死，失败信息交给用户去内置终端处理
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| git_error(format!("无法启动 git：{e}"), &args.join(" ")))?;
    if let Some(text) = stdin {
        if let Some(mut writer) = child.stdin.take() {
            writer
                .write_all(text.as_bytes())
                .map_err(|e| git_error(format!("写入 git stdin 失败：{e}"), &args.join(" ")))?;
        }
        // writer 在此 drop → git 看到 EOF
    }
    let out = child
        .wait_with_output()
        .map_err(|e| git_error(format!("等待 git 结束失败：{e}"), &args.join(" ")))?;
    if out.stdout.len() > MAX_OUTPUT || out.stderr.len() > MAX_OUTPUT {
        return Err(git_error(
            "git 输出超过 8 MiB 上限，请在内置终端处理该仓库",
            &args.join(" "),
        ));
    }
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
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// 路径白名单：相对项目根、无 .. / 绝对路径 / NUL；symlink 越界检查以最近存在祖先的规范路径为准
/// （git rm 后的路径已不存在，不能强制要求路径存在）。
fn validate_paths(root: &Path, paths: &[String]) -> Result<Vec<String>, GitError> {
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
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    match find_git(&app) {
        None => GitDetect {
            available: false,
            version: None,
            path: None,
            error: Some("未检测到 git。请安装 Git（https://git-scm.com/）后重启应用。".into()),
        },
        Some(path) => match exec(&app, &cwd, &["--version"], None) {
            Ok(raw) => GitDetect {
                available: true,
                version: Some(raw.trim().to_string()),
                path: Some(path.to_string_lossy().into_owned()),
                error: None,
            },
            Err(e) => GitDetect {
                available: false,
                version: None,
                path: None,
                error: Some(e.stderr.is_empty().then(|| e.message.clone()).unwrap_or(e.stderr)),
            },
        },
    }
}

#[tauri::command(async)]
pub async fn git_status(app: AppHandle, root: String) -> Result<GitStatusRaw, GitError> {
    let raw = exec(
        &app,
        Path::new(&root),
        &["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "-z"],
        None,
    )?;
    Ok(GitStatusRaw {
        root,
        porcelain: raw,
    })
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

#[tauri::command(async)]
pub async fn git_unstage(
    app: AppHandle,
    root: String,
    paths: Vec<String>,
) -> Result<GitMutation, GitError> {
    let paths = validate_paths(Path::new(&root), &paths)?;
    let mut args: Vec<&str> = vec!["restore", "--staged", "--"];
    args.extend(paths.iter().map(String::as_str));
    exec(&app, Path::new(&root), &args, None)?;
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
}
