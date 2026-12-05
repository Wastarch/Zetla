// E2：Git 安装引导（全平台，真实动作）。
// 硬约束：不静默提权、不写系统目录、不改 PATH；macOS 只拉起系统安装器 GUI，
// Linux/其它平台不执行 sudo（前端无 TTY），降级为官网 + 复制命令。
// Windows winget 路径逐行发 `git:install-log`（复用 NetLogPayload），180s 超时 kill。
use super::compile::HideConsole;
use super::git::{git_error, wait_child, CaptureError, GitError};
use super::git_sync::NetLogPayload;
use serde::Serialize;
use std::io::{BufRead, Read};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 安装日志事件名（前端 netStore 订阅，payload = NetLogPayload）
pub const INSTALL_LOG_EVENT: &str = "git:install-log";
const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInstallResult {
    /// true = 已拉起安装器；false = 已降级为官网 / 复制命令引导
    pub started: bool,
    pub url: String,
    pub command: String,
    pub note: String,
}

/// 平台 → 安装命令与官网（Rust 固定映射，前端不拼字符串）
fn install_steps(platform: &str) -> (&'static str, &'static str) {
    match platform {
        "windows" => (
            "winget install --id Git.Git -e --accept-source-agreements",
            "https://git-scm.com/download/win",
        ),
        "macos" => ("xcode-select --install", "https://git-scm.com/download/mac"),
        "linux" => ("sudo apt install git", "https://git-scm.com/download/linux"),
        _ => ("", "https://git-scm.com/downloads"),
    }
}

fn winget_available() -> bool {
    Command::new("winget")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .hide_console()
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// 逐行读取安装器输出并推送到前端日志面板
fn emit_install_lines<R: Read>(mut pipe: R, app: AppHandle, op_id: &str, stream: &'static str) {
    let mut reader = std::io::BufReader::new(&mut pipe);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf)
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                if !line.is_empty() {
                    let _ = app.emit(
                        INSTALL_LOG_EVENT,
                        NetLogPayload {
                            op_id: op_id.to_string(),
                            line,
                            stream: stream.to_string(),
                        },
                    );
                }
            }
            Err(_) => break,
        }
    }
}

/// 拉起外部安装器：数组传参、隐藏控制台、180s 超时 kill、逐行日志。
/// 只用于 winget（不需要 git 可执行文件，故不走 git_sync::exec_net）。
fn run_install_command(
    app: &AppHandle,
    exe: &str,
    args: &[&str],
    op_id: &str,
) -> Result<(), GitError> {
    let mut cmd = Command::new(exe);
    cmd.args(args).hide_console();
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| git_error(format!("无法启动 {exe}：{e}"), "git_install"))?;
    let out_reader = child.stdout.take().map(|p| {
        let app = app.clone();
        let op = op_id.to_string();
        thread::spawn(move || emit_install_lines(p, app, &op, "stdout"))
    });
    let err_reader = child.stderr.take().map(|p| {
        let app = app.clone();
        let op = op_id.to_string();
        thread::spawn(move || emit_install_lines(p, app, &op, "stderr"))
    });
    let started = Instant::now();
    match wait_child(child, INSTALL_TIMEOUT) {
        Ok(status) => {
            let _ = out_reader.and_then(|h| h.join().ok());
            let _ = err_reader.and_then(|h| h.join().ok());
            if status.success() {
                Ok(())
            } else {
                Err(GitError {
                    message: format!(
                        "{exe} 安装失败（退出码 {}，耗时 {:.1}s）",
                        status.code().unwrap_or(-1),
                        started.elapsed().as_secs_f32()
                    ),
                    command: format!("{exe} {}", args.join(" ")),
                    exit_code: status.code(),
                    stderr: String::new(),
                    conflicts: Vec::new(),
                    operation: None,
                    timed_out: false,
                    kind: None,
                })
            }
        }
        Err(e) => {
            drop(out_reader);
            drop(err_reader);
            Err(GitError {
                message: e.describe(exe),
                command: format!("{exe} {}", args.join(" ")),
                exit_code: None,
                stderr: String::new(),
                conflicts: Vec::new(),
                operation: None,
                timed_out: matches!(e, CaptureError::TimedOut),
                kind: None,
            })
        }
    }
}

/// E2：按平台拉起安装器。op_id 由前端 netStore.begin() 生成，用于过滤过期日志行。
#[tauri::command(async)]
pub async fn git_install(app: AppHandle, platform: String, op_id: String) -> Result<GitInstallResult, GitError> {
    let (command, url) = install_steps(&platform);
    let result = |started: bool, note: &str| GitInstallResult {
        started,
        url: url.to_string(),
        command: command.to_string(),
        note: note.to_string(),
    };
    match platform.as_str() {
        "windows" => {
            if winget_available() {
                run_install_command(
                    &app,
                    "winget",
                    &["install", "--id", "Git.Git", "-e", "--accept-source-agreements"],
                    &op_id,
                )?;
                Ok(result(true, "安装后点「重新检测」；仍检测不到就重启 Zetla。"))
            } else {
                Ok(result(false, "未检测到 winget，请在官网下载安装。"))
            }
        }
        "macos" => match Command::new("xcode-select").arg("--install").hide_console().spawn() {
            Ok(_) => Ok(result(true, "按系统弹窗装完，点「重新检测」。")),
            Err(_) => Ok(result(false, "无法拉起系统安装器，请在官网下载。")),
        },
        "linux" | "other" => Ok(result(false, "需在终端自行安装。")),
        _ => Err(git_error("不支持的平台", "git_install")),
    }
}

#[cfg(test)]
mod tests {
    use super::install_steps;

    #[test]
    fn install_steps_are_fixed_per_platform() {
        assert_eq!(install_steps("windows").1, "https://git-scm.com/download/win");
        assert_eq!(install_steps("macos").0, "xcode-select --install");
        assert_eq!(install_steps("linux").0, "sudo apt install git");
        assert_eq!(install_steps("other").1, "https://git-scm.com/downloads");
        assert_eq!(install_steps("bogus").1, "https://git-scm.com/downloads");
    }
}
