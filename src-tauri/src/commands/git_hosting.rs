// Git 客户端集成 · H：平台账号登录与远程建仓
// 分界：
//   · 授权与平台 API 全部走 reqwest（30s 超时、系统代理），绝不把 token 写日志或返回前端；
//   · token / client_secret 只进系统钥匙串（Windows 凭据管理器 / macOS Keychain / Linux Secret Service）；
//   · GitHub 用 Device Flow（免 client_secret）；GitLab 用 PKCE + loopback；Gitee 用授权码 + client_secret；
//   · 建仓成功后复用 git.rs 的 exec 做 remote add，不重写远程逻辑。
use super::git::{exec, GitError};
use super::git_sync::validate_remote_name;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

const KEYRING_SERVICE: &str = "dev.zetla.git-hosting";
const LOOPBACK_PORT: u16 = 34115;
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn hosting_error(message: impl Into<String>, kind: &str) -> GitError {
    GitError {
        message: message.into(),
        command: "hosting".to_string(),
        exit_code: None,
        stderr: String::new(),
        conflicts: Vec::new(),
        operation: None,
        timed_out: false,
        kind: Some(kind.to_string()),
    }
}

// ── 对外类型（camelCase 与 src/types/hosting.ts 一一对应）────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingAccount {
    pub provider: String,
    pub login: String,
    pub name: String,
    pub avatar_url: String,
    pub host: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingProviderInfo {
    pub id: String,
    pub label: String,
    pub host: String,
    /// "device"（GitHub 设备码）或 "loopback"（浏览器回调）
    pub mode: String,
    pub requires_client_secret: bool,
    pub has_credentials: bool,
    pub client_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingLoginStart {
    pub provider: String,
    pub mode: String,
    pub auth_url: String,
    pub user_code: Option<String>,
    pub verification_uri: Option<String>,
    pub expires_in: Option<u64>,
    pub interval: Option<u64>,
    pub redirect_uri: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingLoginPoll {
    /// pending | done | error | idle
    pub status: String,
    pub account: Option<HostingAccount>,
    pub error: Option<String>,
    pub slow_down: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingOwner {
    pub login: String,
    pub name: String,
    /// "user" | "org"
    pub kind: String,
    pub avatar_url: String,
    /// GitLab 建仓需要 namespace id；其余平台为 null
    pub namespace_id: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingOwners {
    pub personal: Option<HostingOwner>,
    pub orgs: Vec<HostingOwner>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingRepo {
    pub name: String,
    pub full_name: String,
    pub web_url: String,
    pub clone_url: String,
    pub private: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingCreateResult {
    pub repo: HostingRepo,
    pub linked: bool,
    pub link_error: Option<String>,
    pub remote_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRepoInput {
    pub provider: String,
    pub root: String,
    pub owner: String,
    pub owner_namespace_id: Option<i64>,
    pub name: String,
    pub description: String,
    pub private: bool,
    pub visibility: String,
    pub auto_init: bool,
    pub gitignore_template: Option<String>,
    pub license_template: Option<String>,
    pub default_branch: Option<String>,
    pub remote_name: String,
    pub link_remote: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAuth {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<i64>,
    account: HostingAccount,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCred {
    client_id: String,
    client_secret: Option<String>,
}

#[derive(Debug, Clone)]
struct PendingLogin {
    provider: String,
    mode: String,
    verifier: String,
    client_id: String,
    client_secret: Option<String>,
    redirect_uri: String,
    host: String,
    device_code: Option<String>,
}

#[derive(Debug, Clone)]
struct CallbackResult {
    provider: String,
    code: Option<String>,
    error: Option<String>,
}

static PENDING: Mutex<Option<PendingLogin>> = Mutex::new(None);
static CALLBACK: Mutex<Option<CallbackResult>> = Mutex::new(None);
/// 登录代际号：取消 / 重新发起时自增，旧 loopback 线程看到代际不符立即退出并释放端口。
static GENERATION: AtomicU64 = AtomicU64::new(0);

// ── 钥匙串 ──────────────────────────────────────────────────────

fn keyring_entry(user: &str) -> Result<keyring::Entry, GitError> {
    keyring::Entry::new(KEYRING_SERVICE, user)
        .map_err(|e| hosting_error(format!("无法访问系统钥匙串：{e}"), "keyring"))
}

fn save_secret<T: Serialize>(user: &str, value: &T) -> Result<(), GitError> {
    let entry = keyring_entry(user)?;
    let text = serde_json::to_string(value)
        .map_err(|e| hosting_error(format!("凭据序列化失败：{e}"), "keyring"))?;
    entry
        .set_password(&text)
        .map_err(|e| hosting_error(format!("写入系统钥匙串失败：{e}"), "keyring"))
}

fn load_secret<T: for<'de> Deserialize<'de>>(user: &str) -> Option<T> {
    let entry = keyring_entry(user).ok()?;
    let text = entry.get_password().ok()?;
    serde_json::from_str(&text).ok()
}

fn delete_secret(user: &str) {
    if let Ok(entry) = keyring_entry(user) {
        let _ = entry.delete_credential();
    }
}

fn auth_key(provider: &str) -> String {
    format!("auth:{provider}")
}

fn cred_key(provider: &str) -> String {
    format!("cred:{provider}")
}

// ── HTTP ───────────────────────────────────────────────────────

fn http() -> Result<reqwest::Client, GitError> {
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent("Zetla-GitHosting/1.0")
        .build()
        .map_err(|e| hosting_error(format!("无法初始化网络客户端：{e}"), "http"))
}

fn form_body(pairs: &[(&str, &str)]) -> String {
    let mut url = reqwest::Url::parse("http://127.0.0.1/").expect("static url");
    {
        let mut q = url.query_pairs_mut();
        for (k, v) in pairs {
            q.append_pair(k, v);
        }
    }
    url.query().unwrap_or("").to_string()
}

fn summarize(text: &str) -> String {
    let one = text.replace(['\r', '\n'], " ");
    if one.chars().count() > 240 {
        one.chars().take(240).collect::<String>() + "…"
    } else {
        one
    }
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    bearer: Option<&str>,
    body: Value,
) -> Result<Value, GitError> {
    let mut req = client
        .post(url)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .body(serde_json::to_string(&body).unwrap_or_default());
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| hosting_error(format!("网络请求失败：{e}"), "http"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| hosting_error(format!("读取平台响应失败：{e}"), "http"))?;
    if !status.is_success() {
        return Err(hosting_error(
            format!("平台返回 HTTP {status}：{}", summarize(&text)),
            "http",
        ));
    }
    serde_json::from_str(&text)
        .map_err(|_| hosting_error(format!("平台响应无法解析：{}", summarize(&text)), "http"))
}

async fn post_form(
    client: &reqwest::Client,
    url: &str,
    pairs: &[(&str, &str)],
) -> Result<Value, GitError> {
    let body = form_body(pairs);
    let resp = client
        .post(url)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| hosting_error(format!("网络请求失败：{e}"), "http"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| hosting_error(format!("读取平台响应失败：{e}"), "http"))?;
    if !status.is_success() {
        return Err(hosting_error(
            format!("平台返回 HTTP {status}：{}", summarize(&text)),
            "http",
        ));
    }
    serde_json::from_str(&text)
        .map_err(|_| hosting_error(format!("平台响应无法解析：{}", summarize(&text)), "http"))
}

async fn get_json(
    client: &reqwest::Client,
    url: &str,
    bearer: Option<&str>,
) -> Result<Value, GitError> {
    let mut req = client.get(url).header("Accept", "application/json");
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| hosting_error(format!("网络请求失败：{e}"), "http"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| hosting_error(format!("读取平台响应失败：{e}"), "http"))?;
    if !status.is_success() {
        return Err(hosting_error(
            format!("平台返回 HTTP {status}：{}", summarize(&text)),
            "http",
        ));
    }
    serde_json::from_str(&text)
        .map_err(|_| hosting_error(format!("平台响应无法解析：{}", summarize(&text)), "http"))
}

// ── 随机 / PKCE ────────────────────────────────────────────────

fn random_token(bytes: usize) -> Result<String, GitError> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf)
        .map_err(|e| hosting_error(format!("随机数生成失败：{e}"), "random"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf))
}

fn pkce_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hasher.finalize())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ── loopback 回调 ──────────────────────────────────────────────

fn spawn_loopback(provider: &str, expected_state: &str) -> Result<(), GitError> {
    let listener = TcpListener::bind(("127.0.0.1", LOOPBACK_PORT)).map_err(|e| {
        hosting_error(
            format!("本地回调端口 {LOOPBACK_PORT} 无法监听（可能被占用）：{e}"),
            "port-in-use",
        )
    })?;
    listener.set_nonblocking(true).ok();

    let provider = provider.to_string();
    let expected_state = expected_state.to_string();
    let generation = GENERATION.load(Ordering::Relaxed);
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(300);
        while Instant::now() < deadline && GENERATION.load(Ordering::Relaxed) == generation {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let first = request.lines().next().unwrap_or("");
                    let path = first.split(' ').nth(1).unwrap_or("");
                    if !path.starts_with("/callback") {
                        let _ = stream.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                        continue;
                    }
                    let query = path.split('?').nth(1).unwrap_or("");
                    let mut code = None;
                    let mut state = None;
                    let mut error = None;
                    for pair in query.split('&') {
                        let mut it = pair.splitn(2, '=');
                        let key = it.next().unwrap_or("");
                        let val = percent_decode(it.next().unwrap_or(""));
                        match key {
                            "code" => code = Some(val),
                            "state" => state = Some(val),
                            "error" => error = Some(val),
                            _ => {}
                        }
                    }
                    let state_ok = state.as_deref() == Some(expected_state.as_str());
                    if let Ok(mut slot) = CALLBACK.lock() {
                        if state_ok {
                            *slot = Some(CallbackResult {
                                provider: provider.clone(),
                                code,
                                error,
                            });
                        } else {
                            *slot = Some(CallbackResult {
                                provider: provider.clone(),
                                code: None,
                                error: Some("state 校验失败".to_string()),
                            });
                        }
                    }
                    let ok = state_ok;
                    let (title, hint) = if ok {
                        ("授权完成", "可以关闭此窗口，回到 Zetla 继续。")
                    } else {
                        ("授权校验失败", "请回到 Zetla 重新发起登录。")
                    };
                    let html = format!(
                        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body style=\"font-family:system-ui;background:#14161a;color:#ebebeb;display:grid;place-items:center;height:100vh;margin:0\"><div style=\"text-align:center\"><div style=\"font-size:20px;margin-bottom:8px\">{title}</div><div style=\"color:#a9b0b8;font-size:13px\">{hint}</div></div></body></html>"
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        html.as_bytes().len(),
                        html
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    break;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(120));
                }
                Err(_) => break,
            }
        }
    });
    Ok(())
}

// ── 账号 / token ──────────────────────────────────────────────

fn provider_host(provider: &str, custom: Option<&str>) -> String {
    match provider {
        "gitlab" => custom
            .unwrap_or("https://gitlab.com")
            .trim_end_matches('/')
            .to_string(),
        "github" => "https://github.com".to_string(),
        "gitee" => "https://gitee.com".to_string(),
        _ => String::new(),
    }
}

fn provider_label(provider: &str) -> &'static str {
    match provider {
        "github" => "GitHub",
        "gitlab" => "GitLab",
        "gitee" => "Gitee",
        _ => "未知平台",
    }
}

async fn fetch_account(
    client: &reqwest::Client,
    provider: &str,
    host: &str,
    token: &str,
) -> Result<HostingAccount, GitError> {
    let value = match provider {
        "github" => get_json(client, "https://api.github.com/user", Some(token)).await?,
        "gitlab" => get_json(client, &format!("{host}/api/v4/user"), Some(token)).await?,
        "gitee" => get_json(client, &format!("{host}/api/v5/user"), Some(token)).await?,
        _ => return Err(hosting_error("未知平台", "provider")),
    };
    let login = value
        .get("login")
        .or_else(|| value.get("username"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if login.is_empty() {
        return Err(hosting_error("平台未返回登录名", "account"));
    }
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&login)
        .to_string();
    let avatar_url = value
        .get("avatar_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Ok(HostingAccount {
        provider: provider.to_string(),
        login,
        name,
        avatar_url,
        host: host.to_string(),
    })
}

async fn ensure_token(provider: &str) -> Result<StoredAuth, GitError> {
    let stored: StoredAuth = load_secret(&auth_key(provider))
        .ok_or_else(|| hosting_error("尚未登录该平台，请先登录", "not-logged-in"))?;
    let expired = stored
        .expires_at
        .map(|exp| exp <= now_secs())
        .unwrap_or(false);
    if !expired {
        return Ok(stored);
    }
    let refresh = match stored.refresh_token.clone() {
        Some(r) => r,
        None => return Err(hosting_error("登录已过期，请重新登录", "expired")),
    };
    let client = http()?;
    let host = stored.account.host.clone();
    let token_url = format!("{host}/oauth/token");
    let callback = format!("http://127.0.0.1:{LOOPBACK_PORT}/callback");
    let value = match provider {
        "gitlab" => {
            let cred: StoredCred = load_secret(&cred_key(provider))
                .ok_or_else(|| hosting_error("缺少 GitLab 应用凭据，请重新登录", "credentials"))?;
            post_form(
                &client,
                &token_url,
                &[
                    ("client_id", cred.client_id.as_str()),
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh.as_str()),
                    ("redirect_uri", callback.as_str()),
                ],
            )
            .await?
        }
        "gitee" => {
            let cred: StoredCred = load_secret(&cred_key(provider))
                .ok_or_else(|| hosting_error("缺少 Gitee 应用凭据，请重新登录", "credentials"))?;
            let secret = cred
                .client_secret
                .as_deref()
                .ok_or_else(|| hosting_error("缺少 Gitee Client Secret，请重新登录", "credentials"))?;
            post_form(
                &client,
                &token_url,
                &[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh.as_str()),
                    ("client_id", cred.client_id.as_str()),
                    ("client_secret", secret),
                ],
            )
            .await?
        }
        _ => return Err(hosting_error("登录已过期，请重新登录", "expired")),
    };
    let access = value
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| hosting_error("刷新登录失败，请重新登录", "expired"))?
        .to_string();
    let new_refresh = value
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| Some(refresh));
    let expires_at = value
        .get("expires_in")
        .and_then(Value::as_i64)
        .map(|s| now_secs() + s - 60);
    let account = stored.account.clone();
    let next = StoredAuth {
        access_token: access,
        refresh_token: new_refresh,
        expires_at,
        account,
    };
    save_secret(&auth_key(provider), &next)?;
    Ok(next)
}

// ── 命令：平台信息 / 凭据 ─────────────────────────────────────

#[tauri::command]
pub fn git_hosting_providers() -> Vec<HostingProviderInfo> {
    ["github", "gitlab", "gitee"]
        .iter()
        .map(|id| {
            let cred: Option<StoredCred> = load_secret(&cred_key(id));
            HostingProviderInfo {
                id: (*id).to_string(),
                label: provider_label(id).to_string(),
                host: provider_host(id, None),
                mode: if *id == "github" { "device" } else { "loopback" }.to_string(),
                requires_client_secret: *id == "gitee",
                has_credentials: cred
                    .as_ref()
                    .map(|c| !c.client_id.is_empty())
                    .unwrap_or(false),
                client_id: cred.map(|c| c.client_id),
            }
        })
        .collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostingCredentialsView {
    pub provider: String,
    pub client_id: Option<String>,
    pub has_secret: bool,
}

#[tauri::command]
pub fn git_hosting_credentials(provider: String) -> HostingCredentialsView {
    let cred: Option<StoredCred> = load_secret(&cred_key(&provider));
    HostingCredentialsView {
        provider,
        client_id: cred.as_ref().map(|c| c.client_id.clone()),
        has_secret: cred
            .as_ref()
            .map(|c| c.client_secret.as_deref().map(|s| !s.is_empty()).unwrap_or(false))
            .unwrap_or(false),
    }
}

#[tauri::command(async)]
pub async fn git_hosting_set_credentials(
    provider: String,
    client_id: String,
    client_secret: Option<String>,
) -> Result<(), GitError> {
    if client_id.trim().is_empty() {
        return Err(hosting_error("Client ID 不能为空", "credentials"));
    }
    let existing: Option<StoredCred> = load_secret(&cred_key(&provider));
    let secret = client_secret
        .filter(|s| !s.is_empty())
        .or_else(|| existing.and_then(|c| c.client_secret));
    save_secret(
        &cred_key(&provider),
        &StoredCred {
            client_id: client_id.trim().to_string(),
            client_secret: secret,
        },
    )
}

// ── 命令：登录 ────────────────────────────────────────────────

/// 取消进行中的登录：推进代际号让 loopback 线程退出并释放 34115，清空待处理会话。
#[tauri::command]
pub fn git_hosting_cancel_login() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut pending) = PENDING.lock() {
        *pending = None;
    }
    if let Ok(mut callback) = CALLBACK.lock() {
        *callback = None;
    }
}

/// 只允许 http/https：平台授权页、自建 GitLab 实例（可能只有 http）、本机回调。
/// 其余 scheme（file:/javascript:/自定义协议）一律拒绝，避免被前端当通用浏览器打开任意地址。
#[tauri::command(async)]
pub async fn git_hosting_open_url(app: AppHandle, url: String) -> Result<(), GitError> {
    let lower = url.to_ascii_lowercase();
    let scheme_ok = lower.starts_with("https://") || lower.starts_with("http://");
    let clean = url.len() <= 2048 && !url.chars().any(|c| c.is_control());
    if !scheme_ok || !clean {
        return Err(hosting_error("拒绝打开非授权地址", "url"));
    }
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| hosting_error(format!("无法打开浏览器：{e}"), "browser"))
}

#[tauri::command(async)]
pub async fn git_hosting_login_begin(
    app: AppHandle,
    provider: String,
    host: Option<String>,
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Result<HostingLoginStart, GitError> {
    let cred: Option<StoredCred> = load_secret(&cred_key(&provider));
    let cid = client_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| cred.as_ref().map(|c| c.client_id.clone()))
        .ok_or_else(|| hosting_error("缺少 Client ID，请先填写平台应用凭据", "credentials"))?;
    let secret = client_secret
        .filter(|s| !s.is_empty())
        .or_else(|| cred.and_then(|c| c.client_secret));
    let effective_host = provider_host(&provider, host.as_deref());
    // 新会话开始：旧 loopback 线程看到代际变化即退出并释放端口
    GENERATION.fetch_add(1, Ordering::Relaxed);

    match provider.as_str() {
        "github" => {
            let client = http()?;
            let value = post_form(
                &client,
                "https://github.com/login/device/code",
                &[("client_id", cid.as_str()), ("scope", "repo read:org")],
            )
            .await?;
            let device_code = value
                .get("device_code")
                .and_then(Value::as_str)
                .ok_or_else(|| hosting_error("GitHub 未返回 device_code", "device"))?
                .to_string();
            let user_code = value
                .get("user_code")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let verification_uri = value
                .get("verification_uri")
                .and_then(Value::as_str)
                .unwrap_or("https://github.com/login/device")
                .to_string();
            let expires_in = value.get("expires_in").and_then(Value::as_u64).unwrap_or(900);
            let interval = value.get("interval").and_then(Value::as_u64).unwrap_or(5);
            *PENDING.lock().unwrap() = Some(PendingLogin {
                provider: "github".to_string(),
                mode: "device".to_string(),
                verifier: String::new(),
                client_id: cid,
                client_secret: None,
                redirect_uri: String::new(),
                host: effective_host,
                device_code: Some(device_code),
            });
            let _ = app.opener().open_url(&verification_uri, None::<&str>);
            Ok(HostingLoginStart {
                provider: "github".to_string(),
                mode: "device".to_string(),
                auth_url: verification_uri.clone(),
                user_code: Some(user_code),
                verification_uri: Some(verification_uri),
                expires_in: Some(expires_in),
                interval: Some(interval),
                redirect_uri: None,
            })
        }
        "gitlab" | "gitee" => {
            if provider == "gitee" && secret.is_none() {
                return Err(hosting_error(
                    "Gitee 需要 Client Secret，请先在应用设置中填写",
                    "credentials",
                ));
            }
            let verifier = random_token(32)?;
            let challenge = pkce_challenge(&verifier);
            let state = random_token(16)?;
            let redirect_uri = format!("http://127.0.0.1:{LOOPBACK_PORT}/callback");
            spawn_loopback(&provider, &state)?;
            let mut url = reqwest::Url::parse(&format!("{effective_host}/oauth/authorize"))
                .map_err(|e| hosting_error(format!("授权地址无效：{e}"), "auth-url"))?;
            {
                let mut q = url.query_pairs_mut();
                q.append_pair("client_id", &cid)
                    .append_pair("redirect_uri", &redirect_uri)
                    .append_pair("response_type", "code")
                    .append_pair("state", &state);
                if provider == "gitlab" {
                    q.append_pair("scope", "api")
                        .append_pair("code_challenge", &challenge)
                        .append_pair("code_challenge_method", "S256");
                } else {
                    q.append_pair("scope", "user_info projects");
                }
            }
            let auth_url = url.to_string();
            *PENDING.lock().unwrap() = Some(PendingLogin {
                provider: provider.clone(),
                mode: "loopback".to_string(),
                verifier,
                client_id: cid,
                client_secret: secret,
                redirect_uri: redirect_uri.clone(),
                host: effective_host,
                device_code: None,
            });
            let _ = app.opener().open_url(&auth_url, None::<&str>);
            Ok(HostingLoginStart {
                provider,
                mode: "loopback".to_string(),
                auth_url,
                user_code: None,
                verification_uri: None,
                expires_in: Some(300),
                interval: None,
                redirect_uri: Some(redirect_uri),
            })
        }
        _ => Err(hosting_error("未知平台", "provider")),
    }
}

fn poll_pending() -> HostingLoginPoll {
    HostingLoginPoll {
        status: "pending".to_string(),
        account: None,
        error: None,
        slow_down: false,
    }
}

fn poll_error(message: &str) -> HostingLoginPoll {
    HostingLoginPoll {
        status: "error".to_string(),
        account: None,
        error: Some(message.to_string()),
        slow_down: false,
    }
}

#[tauri::command(async)]
pub async fn git_hosting_login_poll(provider: String) -> Result<HostingLoginPoll, GitError> {
    let pending = PENDING.lock().unwrap().clone();
    let Some(p) = pending else {
        return Ok(HostingLoginPoll {
            status: "idle".to_string(),
            account: None,
            error: None,
            slow_down: false,
        });
    };
    if p.provider != provider {
        return Ok(poll_pending());
    }

    if p.mode == "device" {
        let client = http()?;
        let device_code = p.device_code.clone().unwrap_or_default();
        let value = post_form(
            &client,
            "https://github.com/login/oauth/access_token",
            &[
                ("client_id", p.client_id.as_str()),
                ("device_code", device_code.as_str()),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ],
        )
        .await?;
        if let Some(token) = value.get("access_token").and_then(Value::as_str) {
            let account = fetch_account(&client, "github", &p.host, token).await?;
            save_secret(
                &auth_key("github"),
                &StoredAuth {
                    access_token: token.to_string(),
                    refresh_token: value
                        .get("refresh_token")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    expires_at: None,
                    account: account.clone(),
                },
            )?;
            *PENDING.lock().unwrap() = None;
            return Ok(HostingLoginPoll {
                status: "done".to_string(),
                account: Some(account),
                error: None,
                slow_down: false,
            });
        }
        let code = value.get("error").and_then(Value::as_str).unwrap_or("");
        return Ok(match code {
            "authorization_pending" => poll_pending(),
            "slow_down" => HostingLoginPoll {
                status: "pending".to_string(),
                account: None,
                error: None,
                slow_down: true,
            },
            "expired_token" => {
                *PENDING.lock().unwrap() = None;
                poll_error("设备码已过期，请重新获取")
            }
            "access_denied" => {
                *PENDING.lock().unwrap() = None;
                poll_error("你取消了 GitHub 授权")
            }
            other => poll_error(&format!("GitHub 授权失败：{other}")),
        });
    }

    let callback = CALLBACK.lock().unwrap().clone();
    let Some(cb) = callback else {
        return Ok(poll_pending());
    };
    if cb.provider != provider {
        return Ok(poll_pending());
    }
    *CALLBACK.lock().unwrap() = None;
    if let Some(err) = cb.error {
        *PENDING.lock().unwrap() = None;
        return Ok(poll_error(&format!("授权失败：{err}")));
    }
    let code = cb
        .code
        .ok_or_else(|| hosting_error("回调缺少 authorization code", "callback"))?;
    let client = http()?;
    let token_url = format!("{}/oauth/token", p.host);
    let value = if p.provider == "gitlab" {
        let mut pairs: Vec<(&str, &str)> = vec![
            ("client_id", p.client_id.as_str()),
            ("code", code.as_str()),
            ("grant_type", "authorization_code"),
            ("redirect_uri", p.redirect_uri.as_str()),
            ("code_verifier", p.verifier.as_str()),
        ];
        if let Some(secret) = p.client_secret.as_deref() {
            pairs.push(("client_secret", secret));
        }
        post_form(&client, &token_url, &pairs).await?
    } else {
        let secret = p
            .client_secret
            .as_deref()
            .ok_or_else(|| hosting_error("缺少 Gitee Client Secret", "credentials"))?;
        post_form(
            &client,
            &token_url,
            &[
                ("grant_type", "authorization_code"),
                ("code", code.as_str()),
                ("client_id", p.client_id.as_str()),
                ("redirect_uri", p.redirect_uri.as_str()),
                ("client_secret", secret),
            ],
        )
        .await?
    };
    let token = value
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| hosting_error("平台未返回 access_token", "token"))?
        .to_string();
    let account = fetch_account(&client, &p.provider, &p.host, &token).await?;
    let expires_at = value
        .get("expires_in")
        .and_then(Value::as_i64)
        .map(|s| now_secs() + s - 60);
    save_secret(
        &auth_key(&p.provider),
        &StoredAuth {
            access_token: token,
            refresh_token: value
                .get("refresh_token")
                .and_then(Value::as_str)
                .map(str::to_string),
            expires_at,
            account: account.clone(),
        },
    )?;
    *PENDING.lock().unwrap() = None;
    Ok(HostingLoginPoll {
        status: "done".to_string(),
        account: Some(account),
        error: None,
        slow_down: false,
    })
}

#[tauri::command]
pub fn git_hosting_account(provider: String) -> Option<HostingAccount> {
    load_secret::<StoredAuth>(&auth_key(&provider)).map(|a| a.account)
}

#[tauri::command(async)]
pub async fn git_hosting_logout(provider: String) -> Result<(), GitError> {
    delete_secret(&auth_key(&provider));
    Ok(())
}

// ── 命令：组织 / 建仓 ────────────────────────────────────────

fn owner_from(value: &Value, kind: &str) -> HostingOwner {
    let login = value
        .get("login")
        .or_else(|| value.get("username"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&login)
        .to_string();
    HostingOwner {
        login,
        name,
        kind: kind.to_string(),
        avatar_url: value
            .get("avatar_url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        namespace_id: value.get("id").and_then(Value::as_i64),
    }
}

#[tauri::command(async)]
pub async fn git_hosting_list_owners(provider: String) -> Result<HostingOwners, GitError> {
    let auth = ensure_token(&provider).await?;
    let client = http()?;
    let token = auth.access_token.as_str();
    let host = auth.account.host.as_str();
    match provider.as_str() {
        "github" => {
            let user = get_json(&client, "https://api.github.com/user", Some(token)).await?;
            let personal = owner_from(&user, "user");
            let orgs_value = get_json(
                &client,
                "https://api.github.com/user/orgs?per_page=100",
                Some(token),
            )
            .await?;
            let orgs = orgs_value
                .as_array()
                .map(|arr| arr.iter().map(|v| owner_from(v, "org")).collect())
                .unwrap_or_default();
            Ok(HostingOwners {
                personal: Some(personal),
                orgs,
            })
        }
        "gitlab" => {
            let user = get_json(&client, &format!("{host}/api/v4/user"), Some(token)).await?;
            let personal = owner_from(&user, "user");
            let groups = get_json(
                &client,
                &format!("{host}/api/v4/groups?per_page=100&min_access_level=30"),
                Some(token),
            )
            .await?;
            let orgs = groups
                .as_array()
                .map(|arr| arr.iter().map(|v| owner_from(v, "org")).collect())
                .unwrap_or_default();
            Ok(HostingOwners {
                personal: Some(personal),
                orgs,
            })
        }
        "gitee" => {
            let user = get_json(&client, &format!("{host}/api/v5/user"), Some(token)).await?;
            let personal = owner_from(&user, "user");
            let orgs_value = get_json(
                &client,
                &format!("{host}/api/v5/user/orgs?per_page=100"),
                Some(token),
            )
            .await?;
            let orgs = orgs_value
                .as_array()
                .map(|arr| arr.iter().map(|v| owner_from(v, "org")).collect())
                .unwrap_or_default();
            Ok(HostingOwners {
                personal: Some(personal),
                orgs,
            })
        }
        _ => Err(hosting_error("未知平台", "provider")),
    }
}

fn parse_repo(provider: &str, value: &Value) -> HostingRepo {
    match provider {
        "github" => HostingRepo {
            name: value
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            full_name: value
                .get("full_name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            web_url: value
                .get("html_url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            clone_url: value
                .get("clone_url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            private: value.get("private").and_then(Value::as_bool).unwrap_or(false),
        },
        "gitlab" => HostingRepo {
            name: value
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            full_name: value
                .get("path_with_namespace")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            web_url: value
                .get("web_url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            clone_url: value
                .get("http_url_to_repo")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            private: value
                .get("visibility")
                .and_then(Value::as_str)
                .map(|v| v != "public")
                .unwrap_or(true),
        },
        _ => {
            let web_url = value
                .get("html_url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let clone_url = value
                .get("clone_url")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if web_url.is_empty() {
                        String::new()
                    } else {
                        format!("{web_url}.git")
                    }
                });
            HostingRepo {
                name: value
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                full_name: value
                    .get("full_name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                web_url,
                clone_url,
                private: value.get("private").and_then(Value::as_bool).unwrap_or(false),
            }
        }
    }
}

/// 写入 .git/config 前再次剥离 URL 内嵌凭据（平台返回值理论上不含，但绝不把 token 落盘）。
fn strip_credentials(url: &str) -> String {
    if let Some((scheme, rest)) = url.split_once("://") {
        if let Some((authority, tail)) = rest.split_once('/') {
            if authority.contains('@') {
                let host = authority.rsplit('@').next().unwrap_or(authority);
                return format!("{scheme}://{host}/{tail}");
            }
        }
    }
    url.to_string()
}

#[tauri::command(async)]
pub async fn git_hosting_create_repo(
    app: AppHandle,
    input: CreateRepoInput,
) -> Result<HostingCreateResult, GitError> {
    let name = input.name.trim();
    if name.is_empty() || name.len() > 100 {
        return Err(hosting_error("仓库名需为 1–100 个字符", "validate_repo"));
    }
    if name.contains(['/', '\\', '\0']) {
        return Err(hosting_error("仓库名不能包含路径分隔符", "validate_repo"));
    }
    let auth = ensure_token(&input.provider).await?;
    let client = http()?;
    let token = auth.access_token.as_str();
    let host = auth.account.host.as_str();
    let value = match input.provider.as_str() {
        "github" => {
            let url = if input.owner == auth.account.login {
                "https://api.github.com/user/repos".to_string()
            } else {
                format!("https://api.github.com/orgs/{}/repos", input.owner)
            };
            let mut body = json!({
                "name": name,
                "description": input.description,
                "private": input.private,
                "auto_init": input.auto_init,
            });
            if let Some(t) = input.gitignore_template.as_deref().filter(|s| !s.is_empty()) {
                body["gitignore_template"] = json!(t);
            }
            if let Some(t) = input.license_template.as_deref().filter(|s| !s.is_empty()) {
                body["license_template"] = json!(t);
            }
            post_json(&client, &url, Some(token), body).await?
        }
        "gitlab" => {
            let mut body = json!({
                "name": name,
                "path": name,
                "description": input.description,
                "visibility": if input.visibility.is_empty() { "private" } else { input.visibility.as_str() },
                "initialize_with_readme": input.auto_init,
            });
            if let Some(ns) = input.owner_namespace_id {
                body["namespace_id"] = json!(ns);
            }
            if let Some(branch) = input.default_branch.as_deref().filter(|s| !s.is_empty()) {
                body["default_branch"] = json!(branch);
            }
            post_json(&client, &format!("{host}/api/v4/projects"), Some(token), body).await?
        }
        "gitee" => {
            let url = if input.owner == auth.account.login {
                format!("{host}/api/v5/user/repos")
            } else {
                format!("{host}/api/v5/orgs/{}/repos", input.owner)
            };
            let mut body = json!({
                "name": name,
                "description": input.description,
                "private": input.private,
                "auto_init": input.auto_init,
            });
            if let Some(t) = input.gitignore_template.as_deref().filter(|s| !s.is_empty()) {
                body["gitignore_template"] = json!(t);
            }
            if let Some(t) = input.license_template.as_deref().filter(|s| !s.is_empty()) {
                body["license_template"] = json!(t);
            }
            if let Some(branch) = input.default_branch.as_deref().filter(|s| !s.is_empty()) {
                body["default_branch"] = json!(branch);
            }
            post_json(&client, &url, Some(token), body).await?
        }
        _ => return Err(hosting_error("未知平台", "provider")),
    };
    let repo = parse_repo(&input.provider, &value);
    if repo.clone_url.is_empty() {
        return Err(hosting_error("平台未返回仓库 clone 地址", "repo"));
    }

    let mut linked = false;
    let mut link_error = None;
    if input.link_remote {
        validate_remote_name(&input.remote_name)?;
        let clean = strip_credentials(&repo.clone_url);
        match exec(
            &app,
            Path::new(&input.root),
            &["remote", "add", &input.remote_name, &clean],
            None,
        ) {
            Ok(_) => linked = true,
            Err(err) => link_error = Some(err.message),
        }
    }
    Ok(HostingCreateResult {
        repo,
        linked,
        link_error,
        remote_name: input.remote_name,
    })
}
