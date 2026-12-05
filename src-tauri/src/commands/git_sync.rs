// Git 客户端集成 · U3：远程管理与网络命令（fetch / pull / push / sync preview）。
// 与本地命令的分界：
//   · 本地命令走 git.rs 的 exec（120s 超时、GIT_TERMINAL_PROMPT=0）；
//   · 网络命令走本文件的 exec_net：180s 超时 + kill、stderr/stdout 逐行发 `git:net-log`、
//     禁 GCM / askpass / ssh 密码交互。网络失败一律给「在内置终端处理」的出路，不在 UI 收密码。
//   · 只提供 --force-with-lease，绝不暴露裸 --force。
use super::compile::HideConsole;
use super::git::{
    augmented_path, exec, find_git, git_error, unmerged_paths, validate_branch_name, wait_child,
    CaptureError, GitError, GitMutation, MAX_OUTPUT,
};
use serde::Serialize;
use std::env;
use std::io::{BufRead, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 网络命令超时：fetch/pull/push 可能因为代理、host key、网络盘挂起，180s 必须收尾。
pub(crate) const NET_TIMEOUT: Duration = Duration::from_secs(180);

/// git:net-log 事件名（前端 netStore 订阅）
pub const NET_LOG_EVENT: &str = "git:net-log";

/// 日志行 payload：opId 用于多窗口/重试时丢弃过期行；stream 区分 stdout / stderr。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetLogPayload {
    pub op_id: String,
    pub line: String,
    pub stream: String,
}

/// U3：远程列表两段原文（`git remote -v` + `for-each-ref refs/remotes` 的 symref），
/// 解析/URL 脱敏交给前端 remoteModel.ts。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRemotesRaw {
    pub root: String,
    pub remotes: String,
    pub refs: String,
}

/// U3：同步预检（incoming / outgoing + ahead/behind），一次命令返回，避免前端拼 range。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSyncPreview {
    pub root: String,
    /// upstream 短名（如 origin/main）；未设置时为 null
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// `git log` 原文（与 git_log_page 同格式，前端 parseLog 解析）
    pub incoming: String,
    pub outgoing: String,
    pub incoming_total: u32,
    pub outgoing_total: u32,
}

fn net_label(args: &[String]) -> String {
    format!("git {}", args.first().map(String::as_str).unwrap_or(""))
}

/// 逐行读取网络命令输出：累积字节（封顶 MAX_OUTPUT）供错误回执，同时把非空行
/// 通过 `git:net-log` 推给前端。读取失败直接结束（错误以退出码/超时为准）。
fn read_net_lines<R: Read>(
    mut pipe: R,
    app: AppHandle,
    op_id: String,
    stream: &'static str,
) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    let mut reader = std::io::BufReader::new(&mut pipe);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                let keep = (MAX_OUTPUT + 1).saturating_sub(out.len()).min(buf.len());
                out.extend_from_slice(&buf[..keep]);
                let line = String::from_utf8_lossy(&buf)
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                if !line.is_empty() {
                    let _ = app.emit(
                        NET_LOG_EVENT,
                        NetLogPayload {
                            op_id: op_id.clone(),
                            line,
                            stream: stream.to_string(),
                        },
                    );
                }
            }
            Err(_) => break,
        }
    }
    out
}

/// 网络命令执行器：数组传参、禁交互凭据、180s 超时 kill、输出逐行推送。
/// 返回 stdout 字节；非零退出 / 超时 / 输出超限都转成结构化 GitError。
pub(crate) fn exec_net(
    app: &AppHandle,
    root: &Path,
    op_id: &str,
    args: &[String],
) -> Result<Vec<u8>, GitError> {
    let exe = find_git(app)
        .ok_or_else(|| git_error("未检测到 git，请先安装 Git 并重启应用", "git"))?;
    if !root.is_dir() {
        return Err(git_error(
            format!("项目目录不存在或不是目录：{}", root.display()),
            "git",
        ));
    }
    let label = net_label(args);
    let command = args.join(" ");
    let mut cmd = Command::new(exe);
    cmd.current_dir(root)
        .args(["-c", "core.quotepath=false", "-c", "color.ui=false"])
        .args(args)
        // 绝不弹凭据/host key 交互：失败信息交给用户去内置终端完成一次登录
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GIT_ASKPASS", "echo")
        .env("SSH_ASKPASS", "echo");
    // 尊重用户显式设置的 GIT_SSH_COMMAND；未设置时用 BatchMode 防 host key 提示挂死
    let ssh = env::var("GIT_SSH_COMMAND").unwrap_or_else(|_| "ssh -o BatchMode=yes".to_string());
    cmd.env("GIT_SSH_COMMAND", ssh);
    cmd.env("PATH", augmented_path(app));
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.hide_console();
    let mut child = cmd.spawn().map_err(|e| {
        git_error(format!("无法启动 {label}：{e}"), &command)
    })?;

    let out_reader = child.stdout.take().map(|p| {
        let app = app.clone();
        let op = op_id.to_string();
        thread::spawn(move || read_net_lines(p, app, op, "stdout"))
    });
    let err_reader = child.stderr.take().map(|p| {
        let app = app.clone();
        let op = op_id.to_string();
        thread::spawn(move || read_net_lines(p, app, op, "stderr"))
    });

    let started = Instant::now();
    match wait_child(child, NET_TIMEOUT) {
        Ok(status) => {
            let stdout = out_reader.and_then(|h| h.join().ok()).unwrap_or_default();
            let stderr = err_reader.and_then(|h| h.join().ok()).unwrap_or_default();
            if stdout.len() > MAX_OUTPUT || stderr.len() > MAX_OUTPUT {
                return Err(git_error(
                    format!("{label} 输出超过上限，请在内置终端处理该仓库"),
                    &command,
                ));
            }
            if !status.success() {
                let text = String::from_utf8_lossy(&stderr).trim().to_string();
                return Err(GitError {
                    message: format!(
                        "git {} 失败（退出码 {}，耗时 {:.1}s）",
                        args.first().map(String::as_str).unwrap_or(""),
                        status.code().unwrap_or(-1),
                        started.elapsed().as_secs_f32()
                    ),
                    command,
                    exit_code: status.code(),
                    stderr: text,
                    conflicts: Vec::new(),
                    operation: None,
                    timed_out: false,
                    kind: None,
                });
            }
            Ok(stdout)
        }
        Err(CaptureError::TimedOut) => {
            // 超时路径不 join 读取线程：孙进程可能还握着管道，join 会二次挂起
            drop(out_reader);
            drop(err_reader);
            Err(GitError {
                message: format!(
                    "网络操作超时（{}s），已终止。请检查网络/代理后重试。",
                    NET_TIMEOUT.as_secs()
                ),
                command,
                exit_code: None,
                stderr: String::new(),
                conflicts: Vec::new(),
                operation: None,
                timed_out: true,
                kind: None,
            })
        }
        Err(e) => {
            drop(out_reader);
            drop(err_reader);
            Err(git_error(e.describe(&label), &command))
        }
    }
}

// ── 远程名校验 / URL 校验（纯函数，可单测）──────────────────────

/// 远程名：`[A-Za-z0-9._-]{1,64}`，不以 `-`/`.` 开头（防被 git 当成选项）。
pub(crate) fn validate_remote_name(name: &str) -> Result<(), GitError> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('-')
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if !ok {
        return Err(git_error(
            "远程名不合法（1–64 位字母/数字/._-，不能以 - 或 . 开头）",
            "validate_remote_name",
        ));
    }
    Ok(())
}

/// 远程 URL：允许 http(s)/ssh/git/file 协议与 scp-like（`git@host:path`），
/// 拒绝空串、控制字符、`-` 开头（防选项注入）与超长 URL。最终仍由 git 自己校验。
pub(crate) fn validate_remote_url(url: &str) -> Result<(), GitError> {
    let u = url.trim();
    if u.is_empty() {
        return Err(git_error("远程 URL 不能为空", "validate_remote_url"));
    }
    if u.len() > 2048
        || u.starts_with('-')
        || u.contains('\0')
        || u.contains('\n')
        || u.contains('\r')
    {
        return Err(git_error(
            "远程 URL 不合法（过长、以 - 开头或含控制字符）",
            "validate_remote_url",
        ));
    }
    if let Some((scheme, rest)) = u.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https" | "ssh" | "git" | "file") {
            return Err(git_error(
                format!("不支持的远程协议：{scheme}（可用 http/https/ssh/git/file）"),
                "validate_remote_url",
            ));
        }
        if rest.trim().is_empty() {
            return Err(git_error("远程 URL 缺少主机或路径", "validate_remote_url"));
        }
        return Ok(());
    }
    // scp-like：user@host:path / host:path（Windows 盘符也会命中，git 自己区分）
    if let Some((host, path)) = u.split_once(':') {
        if !host.is_empty() && !host.contains('/') && !path.is_empty() {
            return Ok(());
        }
    }
    // 兜底：本地路径（绝对或相对），拒绝 .. 越界写法
    if u.contains("..") {
        return Err(git_error(
            "远程 URL 含 ..（请用绝对路径或 file://）",
            "validate_remote_url",
        ));
    }
    Ok(())
}

// ── fetch / pull / push 参数构造（纯函数，可单测）───────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PullMode {
    Merge,
    Rebase,
}

impl PullMode {
    fn parse(raw: &str) -> Result<Self, GitError> {
        match raw {
            "merge" => Ok(Self::Merge),
            "rebase" => Ok(Self::Rebase),
            other => Err(git_error(
                format!("未知的 pull 模式：{other}（只支持 merge / rebase）"),
                "git_pull",
            )),
        }
    }

    fn flag(self) -> &'static str {
        match self {
            Self::Merge => "--no-rebase",
            Self::Rebase => "--rebase",
        }
    }

    fn operation(self) -> &'static str {
        match self {
            Self::Merge => "merge",
            Self::Rebase => "rebase",
        }
    }
}

fn fetch_args(remote: Option<&str>, prune: bool) -> Result<Vec<String>, GitError> {
    let mut args = vec!["fetch".to_string()];
    if prune {
        args.push("--prune".to_string());
    }
    match remote.filter(|s| !s.is_empty()) {
        Some(name) => {
            validate_remote_name(name)?;
            args.push(name.to_string());
        }
        None => args.push("--all".to_string()),
    }
    Ok(args)
}

fn pull_args(mode: &str) -> Result<Vec<String>, GitError> {
    let mode = PullMode::parse(mode)?;
    Ok(vec!["pull".to_string(), mode.flag().to_string()])
}

fn push_args(
    remote: &str,
    branch: &str,
    set_upstream: bool,
    force_with_lease: bool,
) -> Result<Vec<String>, GitError> {
    validate_remote_name(remote)?;
    validate_branch_name(branch)?;
    let mut args = vec!["push".to_string()];
    if set_upstream {
        args.push("--set-upstream".to_string());
    }
    // 只允许 lease 版强推；绝不下发裸 --force
    if force_with_lease {
        args.push("--force-with-lease".to_string());
    }
    args.push(remote.to_string());
    args.push(branch.to_string());
    Ok(args)
}

// ── 命令：远程列表 / 增删改 ─────────────────────────────────────

#[tauri::command(async)]
pub async fn git_remotes(app: AppHandle, root: String) -> Result<GitRemotesRaw, GitError> {
    let root_path = Path::new(&root);
    let remotes = exec(&app, root_path, &["remote", "-v"], None)?;
    let refs = exec(
        &app,
        root_path,
        &[
            "for-each-ref",
            // for-each-ref 用 `%XX` 转义；`%x1e` 会原样输出导致远程跟踪统计为 0
            "--format=%(refname)%00%(symref)%1e",
            "refs/remotes",
        ],
        None,
    )
    .unwrap_or_default();
    Ok(GitRemotesRaw { root, remotes, refs })
}

#[tauri::command(async)]
pub async fn git_remote_add(
    app: AppHandle,
    root: String,
    name: String,
    url: String,
) -> Result<GitMutation, GitError> {
    validate_remote_name(&name)?;
    validate_remote_url(&url)?;
    exec(
        &app,
        Path::new(&root),
        &["remote", "add", &name, url.trim()],
        None,
    )?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

#[tauri::command(async)]
pub async fn git_remote_set_url(
    app: AppHandle,
    root: String,
    name: String,
    url: String,
) -> Result<GitMutation, GitError> {
    validate_remote_name(&name)?;
    validate_remote_url(&url)?;
    exec(
        &app,
        Path::new(&root),
        &["remote", "set-url", &name, url.trim()],
        None,
    )?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

#[tauri::command(async)]
pub async fn git_remote_remove(
    app: AppHandle,
    root: String,
    name: String,
) -> Result<GitMutation, GitError> {
    validate_remote_name(&name)?;
    exec(&app, Path::new(&root), &["remote", "remove", &name], None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

// ── 命令：fetch / pull / push / 同步预检 ────────────────────────

#[tauri::command(async)]
pub async fn git_fetch(
    app: AppHandle,
    root: String,
    op_id: String,
    remote: Option<String>,
    prune: bool,
) -> Result<GitMutation, GitError> {
    let args = fetch_args(remote.as_deref(), prune)?;
    exec_net(&app, Path::new(&root), &op_id, &args)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        // 只动 refs：不重读文本缓冲、不刷项目树
        mutating: false,
    })
}

#[tauri::command(async)]
pub async fn git_pull(
    app: AppHandle,
    root: String,
    op_id: String,
    mode: String,
) -> Result<GitMutation, GitError> {
    let pull_mode = PullMode::parse(&mode)?;
    let args = pull_args(&mode)?;
    let root_path = Path::new(&root);
    // 前后端都查：前端禁用只是交互便利，后端必须拒绝脏树，避免 pull 把改动卷进冲突
    super::git::ensure_tracked_clean(&app, root_path, "拉取")?;
    match exec_net(&app, root_path, &op_id, &args) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(mut err) => {
            let conflicts = unmerged_paths(&app, root_path);
            if !conflicts.is_empty() {
                err.message = format!("拉取冲突：{}", conflicts.join("、"));
                if !err.stderr.is_empty() {
                    err.stderr.push('\n');
                }
                err.stderr.push_str(&format!("冲突文件：{}", conflicts.join("、")));
                err.operation = Some(pull_mode.operation().to_string());
                err.conflicts = conflicts;
            }
            Err(err)
        }
    }
}

#[tauri::command(async)]
pub async fn git_push(
    app: AppHandle,
    root: String,
    op_id: String,
    remote: String,
    branch: String,
    set_upstream: bool,
    force_with_lease: bool,
) -> Result<GitMutation, GitError> {
    let args = push_args(&remote, &branch, set_upstream, force_with_lease)?;
    exec_net(&app, Path::new(&root), &op_id, &args)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

/// 一次返回 upstream / ahead / behind / incoming / outgoing（前 20 条）。
/// 无 upstream 时返回空列表而不是报错：UI 据此把 Push 改成「发布分支」。
#[tauri::command(async)]
pub async fn git_sync_preview(app: AppHandle, root: String) -> Result<GitSyncPreview, GitError> {
    let root_path = Path::new(&root);
    let upstream = exec(
        &app,
        root_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        None,
    )
    .ok()
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty());
    let Some(upstream) = upstream else {
        return Ok(GitSyncPreview {
            root,
            upstream: None,
            ahead: 0,
            behind: 0,
            incoming: String::new(),
            outgoing: String::new(),
            incoming_total: 0,
            outgoing_total: 0,
        });
    };

    let log_format = "--format=%H%x00%P%x00%an%x00%at%x00%D%x00%s%x1e";
    let counts = exec(
        &app,
        root_path,
        &[
            "rev-list",
            "--count",
            "--left-right",
            &format!("{upstream}...HEAD"),
        ],
        None,
    )?;
    let mut nums = counts.split_whitespace().map(|s| s.parse::<u32>().unwrap_or(0));
    let behind = nums.next().unwrap_or(0);
    let ahead = nums.next().unwrap_or(0);

    let incoming_total = exec(
        &app,
        root_path,
        &["rev-list", "--count", &format!("HEAD..{upstream}")],
        None,
    )
    .ok()
    .and_then(|s| s.trim().parse::<u32>().ok())
    .unwrap_or(behind);
    let outgoing_total = exec(
        &app,
        root_path,
        &["rev-list", "--count", &format!("{upstream}..HEAD")],
        None,
    )
    .ok()
    .and_then(|s| s.trim().parse::<u32>().ok())
    .unwrap_or(ahead);

    let incoming = exec(
        &app,
        root_path,
        &["log", log_format, "-n", "20", &format!("HEAD..{upstream}")],
        None,
    )?;
    let outgoing = exec(
        &app,
        root_path,
        &["log", log_format, "-n", "20", &format!("{upstream}..HEAD")],
        None,
    )?;

    Ok(GitSyncPreview {
        root,
        upstream: Some(upstream),
        ahead,
        behind,
        incoming,
        outgoing,
        incoming_total,
        outgoing_total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_names_reject_option_injection_and_separators() {
        for ok in ["origin", "up-stream", "a.b_c", "origin2"] {
            assert!(validate_remote_name(ok).is_ok(), "{ok} 应合法");
        }
        let long = "a".repeat(65);
        // 设计口径只允许 ASCII：中文远程名让用户在终端自己 add
        for bad in ["", "-x", ".hidden", "a b", "a/b", "远程1", long.as_str()] {
            assert!(validate_remote_name(bad).is_err(), "{bad} 应拒绝");
        }
    }

    #[test]
    fn remote_urls_allow_protocols_and_scp_like() {
        for ok in [
            "https://github.com/a/b.git",
            "http://host/x",
            "ssh://git@host:22/repo.git",
            "git://host/repo.git",
            "file:///C:/repo",
            "git@github.com:a/b.git",
            "host:path",
            "https://user:token@host/a/b",
            "C:/local/repo",
        ] {
            assert!(validate_remote_url(ok).is_ok(), "{ok} 应合法");
        }
        for bad in [
            "",
            "--upload-pack=evil",
            "ftp://host/x",
            "https://",
            "a\nb",
            "../relative",
        ] {
            assert!(validate_remote_url(bad).is_err(), "{bad} 应拒绝");
        }
    }

    #[test]
    fn fetch_args_use_all_when_remote_missing_and_prune_first() {
        assert_eq!(fetch_args(None, false).unwrap(), vec!["fetch", "--all"]);
        assert_eq!(
            fetch_args(None, true).unwrap(),
            vec!["fetch", "--prune", "--all"]
        );
        assert_eq!(
            fetch_args(Some("origin"), true).unwrap(),
            vec!["fetch", "--prune", "origin"]
        );
        assert!(fetch_args(Some("--all"), false).is_err());
    }

    #[test]
    fn pull_args_map_mode_and_reject_unknown() {
        assert_eq!(pull_args("merge").unwrap(), vec!["pull", "--no-rebase"]);
        assert_eq!(pull_args("rebase").unwrap(), vec!["pull", "--rebase"]);
        assert!(pull_args("fast").is_err());
    }

    #[test]
    fn push_args_only_allow_force_with_lease() {
        let basic = push_args("origin", "main", false, false).unwrap();
        assert_eq!(basic, vec!["push", "origin", "main"]);
        let publish = push_args("origin", "feature/中文", true, false).unwrap();
        assert_eq!(publish, vec!["push", "--set-upstream", "origin", "feature/中文"]);
        let lease = push_args("origin", "main", false, true).unwrap();
        assert_eq!(lease, vec!["push", "--force-with-lease", "origin", "main"]);
        assert!(!lease.iter().any(|a| a == "--force"), "绝不出现裸 --force");
        assert!(push_args("-x", "main", false, false).is_err());
        assert!(push_args("origin", "--all", false, false).is_err());
    }
}
