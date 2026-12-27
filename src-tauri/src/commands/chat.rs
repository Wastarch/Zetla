use std::{path::Path, process::Stdio, sync::Mutex, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::oneshot,
};

#[derive(Default)]
pub struct ChatState(Mutex<Option<(String, oneshot::Sender<()>)>>);

#[tauri::command]
pub fn stop_chat(id: String, state: tauri::State<'_, ChatState>) -> Result<(), String> {
    clear_request(&id, &state)
}

fn clear_request(id: &str, state: &ChatState) -> Result<(), String> {
    let mut slot = state.0.lock().map_err(|e| e.to_string())?;
    if slot.as_ref().is_some_and(|(active, _)| active == id) {
        slot.take();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
async fn apply_system_proxy(cmd: &mut Command) {
    // Explicit CLI/proxy settings take precedence over macOS network preferences.
    if ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
        .iter()
        .any(|name| std::env::var_os(name).is_some())
    {
        return;
    }
    let Ok(output) = Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .await
    else {
        return;
    };
    let settings = String::from_utf8_lossy(&output.stdout);
    let field = |name: &str| {
        settings
            .lines()
            .filter_map(|l| l.trim().split_once(" : "))
            .find_map(|(k, v)| (k == name).then_some(v))
    };
    if field("HTTPSEnable") != Some("1") {
        return;
    }
    if let (Some(host), Some(port)) = (
        field("HTTPSProxy"),
        field("HTTPSPort").and_then(|v| v.parse::<u16>().ok()),
    ) {
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_owned()
        };
        cmd.env("HTTPS_PROXY", format!("http://{host}:{port}"));
        if std::env::var_os("NO_PROXY").is_none() && std::env::var_os("no_proxy").is_none() {
            let exceptions = settings
                .lines()
                .skip_while(|l| !l.contains("ExceptionsList : <array>"))
                .skip(1)
                .take_while(|l| l.trim() != "}")
                .filter_map(|l| {
                    l.trim()
                        .split_once(" : ")
                        .map(|(_, v)| v.trim_start_matches("*."))
                })
                .collect::<Vec<_>>();
            cmd.env("NO_PROXY", exceptions.join(","));
        }
    }
}

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    Codex,
    Kimi,
}

impl Agent {
    fn executable(self) -> Option<std::path::PathBuf> {
        let name = match self {
            Self::Codex => "codex",
            Self::Kimi => "kimi",
        };
        let mut dirs = super::compile::registry_path_dirs();
        if cfg!(target_os = "macos") {
            dirs.extend(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
        }
        if let Some(home) = std::env::home_dir() {
            dirs.push(home.join(".local/bin"));
            if matches!(self, Self::Kimi) {
                dirs.push(home.join(".kimi-code/bin"));
            }
        }
        which::which(name).ok().or_else(|| {
            dirs.iter().find_map(|dir| {
                which::which(dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX))).ok()
            })
        })
    }
}

#[tauri::command]
pub fn list_chat_agents() -> Vec<Agent> {
    [Agent::Codex, Agent::Kimi]
        .into_iter()
        .filter(|a| a.executable().is_some())
        .collect()
}

// Keep short requests on the normal CLI path. Long quotes are read from a
// request-scoped file using the Read tool already enabled in zetla-editor.
fn configure_kimi(cmd: &mut Command, dir: &Path, prompt: &str) -> std::io::Result<()> {
    let profile = dir.join("zetla-editor.md");
    std::fs::write(&profile, include_str!("zetla-editor.md"))?;
    cmd.arg("--yolo")
        .arg("--agent-file")
        .arg(profile)
        .args(["--output-format", "text"]);
    if prompt.len() <= 8 * 1024 {
        cmd.arg("--prompt").arg(prompt);
    } else {
        let path = dir.join("request.txt");
        std::fs::write(&path, prompt)?;
        cmd.arg("--add-dir").arg(dir).arg("--prompt").arg(format!(
            "请先用 Read 工具完整读取 {} 中的本轮请求（长文件请分段读取），然后回答其中最后一个用户问题。", path.display()
        ));
    }
    cmd.stdin(Stdio::null());
    Ok(())
}

async fn reply(
    agent: Agent,
    root: &Path,
    prompt: &str,
    progress: impl Fn(&str),
) -> Result<String, String> {
    let exe = agent.executable().ok_or("agent_unavailable")?;
    let mut cmd = Command::new(exe);
    #[cfg(target_os = "macos")]
    apply_system_proxy(&mut cmd).await;
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let profile_dir;
    match agent {
        Agent::Codex => {
            cmd.args([
                "exec",
                "--sandbox",
                "workspace-write",
                "--skip-git-repo-check",
                "--ephemeral",
                "--color",
                "never",
                "-",
            ])
            .stdin(Stdio::piped());
        }
        Agent::Kimi => {
            profile_dir = tempfile::tempdir().map_err(|e| e.to_string())?;
            configure_kimi(&mut cmd, profile_dir.path(), prompt).map_err(|e| e.to_string())?;
        }
    }
    let mut child = cmd
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "agent_unavailable".to_owned()
            } else {
                format!("无法启动 CLI：{e}")
            }
        })?;
    let input = child.stdin.take();
    let write = async move {
        if let Some(mut input) = input {
            input.write_all(prompt.as_bytes()).await?;
            input.shutdown().await?;
        }
        Ok::<_, std::io::Error>(())
    };
    let mut stdout = child.stdout.take().ok_or("无法打开 CLI 输出")?;
    let stderr = child.stderr.take().ok_or("无法打开 CLI 诊断输出")?;
    let mut answer = String::new();
    let diagnostics = async {
        let mut lines = BufReader::new(stderr).lines();
        let mut last_error = String::new();
        while let Some(line) = lines.next_line().await? {
            if line.starts_with("ERROR: Reconnecting")
                || line.contains("failed to connect to Responses WebSocket")
            {
                progress("连接中断，Codex 正在重试…");
            } else if line.contains("Falling back from WebSockets to HTTPS") {
                progress("正在切换到 HTTPS 连接…");
            }
            if line.starts_with("ERROR:")
                || line.starts_with("error:")
                || line.starts_with("Error:")
            {
                last_error = line.chars().take(400).collect();
            }
        }
        Ok::<_, std::io::Error>(last_error)
    };
    let (sent, read, diagnostic, status) = tokio::join!(
        write,
        stdout.read_to_string(&mut answer),
        diagnostics,
        child.wait()
    );
    let status = status.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!(
            "Agent 执行失败（{status}）。请检查 CLI 登录与网络。{}",
            diagnostic.unwrap_or_default()
        ));
    }
    read.map_err(|e| e.to_string())?;
    sent.map_err(|e| e.to_string())?;
    let answer = answer.trim().to_owned();
    if answer.is_empty() {
        return Err("Agent 未返回回答".into());
    }
    Ok(answer)
}

#[tauri::command]
pub async fn ask_chat(
    root: Option<String>,
    prompt: String,
    id: String,
    state: tauri::State<'_, ChatState>,
    on_progress: tauri::ipc::Channel<String>,
    agent: Option<Agent>,
) -> Result<String, String> {
    run_chat(
        root,
        prompt,
        id,
        &state,
        on_progress,
        agent.unwrap_or(Agent::Codex),
    )
    .await
}

async fn run_chat(
    root: Option<String>,
    prompt: String,
    id: String,
    state: &ChatState,
    on_progress: tauri::ipc::Channel<String>,
    agent: Agent,
) -> Result<String, String> {
    let scratch;
    let root = match root.as_deref() {
        Some(path) => {
            let path = Path::new(path);
            if !path.is_absolute() || !path.is_dir() {
                return Err("当前项目目录不可用，请重新打开项目".into());
            }
            path
        }
        None => {
            scratch = tempfile::tempdir().map_err(|e| format!("无法创建临时对话目录：{e}"))?;
            scratch.path()
        }
    };
    let (tx, rx) = oneshot::channel();
    {
        let mut slot = state.0.lock().map_err(|e| e.to_string())?;
        if slot.is_some() {
            return Err("已有回答正在生成".into());
        }
        *slot = Some((id.clone(), tx));
    }
    let result = tokio::select! {
        _ = rx => Err("已停止".into()),
        result = tokio::time::timeout(Duration::from_secs(300), reply(agent, root, &prompt, |message| { let _ = on_progress.send(message.to_owned()); })) =>
            result.unwrap_or_else(|_| Err("等待回答超时，请重试".into())),
    };
    clear_request(&id, state)?;
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn kimi_prompt_transport_preserves_utf8_at_threshold() {
        let dir = tempfile::tempdir().unwrap();
        for size in [8192, 8193, 150_000] {
            let prompt = "中".repeat(size / 3) + &"x".repeat(size % 3);
            let mut cmd = super::Command::new("kimi");
            super::configure_kimi(&mut cmd, dir.path(), &prompt).unwrap();
            let args: Vec<_> = cmd.as_std().get_args().collect();
            if size == 8192 {
                assert_eq!(args.last().unwrap().to_str(), Some(prompt.as_str()));
            } else {
                let file = dir.path().join("request.txt");
                assert!(args
                    .last()
                    .unwrap()
                    .to_string_lossy()
                    .contains(file.to_str().unwrap()));
                assert!(args.iter().all(|arg| arg.len() < 8192));
                assert_eq!(std::fs::read_to_string(file).unwrap(), prompt);
            }
        }
    }

    #[tokio::test]
    #[ignore = "requires a signed-in Codex CLI and a live model connection"]
    async fn live_chat_reply() {
        assert!(super::list_chat_agents()
            .iter()
            .any(|a| matches!(a, super::Agent::Codex)));
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(120),
            super::run_chat(
                None,
                "Reply with only ZETLA_OK. Do not use tools.".into(),
                "no-project-test".into(),
                &super::ChatState::default(),
                tauri::ipc::Channel::new(|_| Ok(())),
                super::Agent::Codex,
            ),
        )
        .await;
        assert_eq!(result.unwrap().unwrap(), "ZETLA_OK");
    }
}
