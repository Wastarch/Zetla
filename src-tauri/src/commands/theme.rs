// N4 · 主题包导入通道（方案 v2 §3.4 V1–V7）
// 用户主题放在 config_dir/Zetla/themes/<id>/，与内置包前端注册表同构。
// 校验全部做成纯函数：命令层只负责选路径与写盘，单测可脱离 Tauri 运行时。
// 安全前提：tauri.conf.json 的 csp=null + assetProtocol.scope="**"，
// 因此导入包必须静态拒绝普通属性、远程 url、脚本与 zip slip。
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use zip::ZipArchive;

use super::config::{config_path, DEFAULT_STYLE_THEME};

const THEMES_DIR: &str = "themes";
const MANIFEST_FILE: &str = "theme.json";
const CSS_FILE: &str = "theme.css";
const MAX_BUNDLE_BYTES: u64 = 64 * 1024;
const MAX_ENTRIES: usize = 8;

/// 前端 ThemeDescriptor 的 Rust 镜像（只传 id/name/version/css 等渲染所需字段）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserThemePayload {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub version: String,
    pub modes: Vec<String>,
    pub source: String,
    pub css: String,
    pub removable: bool,
}

/// 校验通过后的包内容（尚未写盘）。
#[derive(Debug, Clone)]
pub(crate) struct ThemeBundle {
    id: String,
    name: String,
    author: Option<String>,
    version: String,
    modes: Vec<String>,
    css: String,
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

/// V1 的 id 规则，与 config.rs 的 styleTheme 归一化逐字一致。
fn valid_theme_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() >= 2
        && bytes.len() <= 32
        && bytes.iter().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || (i > 0 && *b == b'-')
        })
}

fn is_builtin_id(id: &str, builtin_ids: &[String]) -> bool {
    id == DEFAULT_STYLE_THEME || builtin_ids.iter().any(|b| b == id)
}

fn themes_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let cfg = config_path(app)?;
    Ok(cfg
        .parent()
        .ok_or_else(|| "解析主题目录失败：配置路径无父目录".to_string())?
        .join(THEMES_DIR))
}

/// zip slip 防护：拒绝反斜杠、NUL、绝对路径、盘符与任何 `..` 段。
fn safe_entry_name(name: &str) -> bool {
    if name.is_empty() || name.contains('\\') || name.contains('\0') {
        return false;
    }
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return false; // Windows 盘符（Path::components 在非 Windows 上识别不了）
    }
    Path::new(name)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

/// 去掉 CSS 注释；未闭合注释按非法包拒绝。
fn strip_comments(css: &str) -> Result<String, String> {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    loop {
        match rest.find("/*") {
            None => {
                if rest.contains("*/") {
                    return Err("CSS 注释未闭合".to_string());
                }
                out.push_str(rest);
                return Ok(out);
            }
            Some(start) => {
                out.push_str(&rest[..start]);
                match rest[start + 2..].find("*/") {
                    None => return Err("CSS 注释未闭合".to_string()),
                    Some(end) => rest = &rest[start + 2 + end + 2..],
                }
            }
        }
    }
}

fn valid_selector(selector: &str, id: &str) -> bool {
    if selector == ":root" {
        return true;
    }
    let base = format!("[data-theme='{id}']");
    selector == base
        || selector == format!("{base}[data-mode='light']")
        || selector == format!("{base}[data-mode='dark']")
}

fn allowed_token(name: &str) -> bool {
    [
        "--t-", "--font-", "--radius-", "--control-h-", "--control-height", "--row-",
        "--panel-head-", "--border-", "--shadow-", "--motion-", "--paper", "--hl-",
    ]
    .iter()
    .any(|p| name.starts_with(p))
}

/// V3/V4/V5：只解析选择器与声明，值仅为令牌字面量，禁止一切规则级逃逸。
fn validate_css(css: &str, id: &str) -> Result<(), String> {
    let clean = strip_comments(css)?;
    if clean.contains('@') {
        return Err("CSS 含 @ 规则（@import / @font-face 等不受支持）".to_string());
    }
    for bad in ["!important", "expression", "url("] {
        if clean.to_ascii_lowercase().contains(bad) {
            return Err(format!("CSS 含禁止内容：{bad}"));
        }
    }

    let mut pending = String::new();
    let mut in_block = false;
    for ch in clean.chars() {
        match ch {
            '{' if in_block => return Err("CSS 不支持嵌套规则".to_string()),
            '{' => {
                let selector = pending.trim();
                if !valid_selector(selector, id) {
                    return Err(format!("CSS 选择器不被允许：{selector}"));
                }
                pending.clear();
                in_block = true;
            }
            '}' if in_block => {
                for decl in pending.split(';') {
                    let decl = decl.trim();
                    if decl.is_empty() {
                        continue;
                    }
                    let (name, value) = decl
                        .split_once(':')
                        .ok_or_else(|| format!("CSS 声明缺少冒号：{decl}"))?;
                    let name = name.trim();
                    let value = value.trim();
                    if !allowed_token(name) {
                        return Err(format!("CSS 声明只允许令牌变量，拒绝普通属性：{name}"));
                    }
                    if value.is_empty() || value.contains(['{', '}', '<', '>']) {
                        return Err(format!("CSS 令牌值非法：{name}"));
                    }
                }
                pending.clear();
                in_block = false;
            }
            '}' => return Err("CSS 存在多余的 }".to_string()),
            _ => pending.push(ch),
        }
    }
    if in_block {
        return Err("CSS 规则块未闭合".to_string());
    }
    if !pending.trim().is_empty() {
        return Err("CSS 存在规则块外的内容".to_string());
    }
    Ok(())
}

/// V1/V2/V3/V4/V5：解析 manifest + CSS；不写盘、不依赖 AppHandle。
pub fn validate_bundle(
    manifest_bytes: &[u8],
    css_bytes: &[u8],
    builtin_ids: &[String],
) -> Result<ThemeBundle, String> {
    let manifest: serde_json::Value =
        serde_json::from_slice(manifest_bytes).map_err(|e| format!("theme.json 解析失败：{e}"))?;
    if manifest.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
        return Err("theme.json 的 schemaVersion 必须为 1".to_string());
    }
    let field = |key: &str| manifest.get(key).and_then(|v| v.as_str());
    let id = field("id").unwrap_or("").trim();
    if !valid_theme_id(id) {
        return Err("主题 id 必须匹配 ^[a-z0-9][a-z0-9-]{1,31}$".to_string());
    }
    if is_builtin_id(id, builtin_ids) {
        return Err(format!("主题 id「{id}」与内置主题冲突"));
    }
    let name = field("name").unwrap_or("").trim();
    if name.is_empty() {
        return Err("主题 name 不得为空".to_string());
    }
    let version = field("version").unwrap_or("").trim();
    if version.is_empty() {
        return Err("主题 version 不得为空".to_string());
    }
    let modes: Vec<String> = manifest
        .get("modes")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "theme.json 的 modes 必须是数组".to_string())?
        .iter()
        .map(|v| v.as_str().unwrap_or("").to_string())
        .collect();
    if modes.is_empty() || modes.iter().any(|m| m != "light" && m != "dark") {
        return Err("modes 非空且只能包含 light / dark".to_string());
    }

    let css = String::from_utf8(css_bytes.to_vec())
        .map_err(|_| "theme.css 必须是 UTF-8 文本".to_string())?;
    validate_css(&css, id)?;
    Ok(ThemeBundle {
        id: id.to_string(),
        name: name.to_string(),
        author: field("author").map(|v| v.trim().to_string()).filter(|v| !v.is_empty()),
        version: version.to_string(),
        modes,
        css,
    })
}

impl From<ThemeBundle> for UserThemePayload {
    fn from(b: ThemeBundle) -> Self {
        Self {
            schema_version: 1,
            id: b.id,
            name: b.name,
            author: b.author,
            version: b.version,
            modes: b.modes,
            source: "user".to_string(),
            css: b.css,
            removable: true,
        }
    }
}

/// V6/V7：逐条检查条目名、类型与大小，只取 theme.json / theme.css。
pub fn read_theme_zip(bytes: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
    if bytes.len() as u64 > MAX_BUNDLE_BYTES {
        return Err("主题包超过 64 KB 上限".to_string());
    }
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("主题包不是有效 zip：{e}"))?;
    if archive.len() > MAX_ENTRIES {
        return Err(format!("主题包文件数超过 {MAX_ENTRIES} 个"));
    }
    let mut manifest: Option<Vec<u8>> = None;
    let mut css: Option<Vec<u8>> = None;
    let mut total = 0usize;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("读取主题包条目失败：{e}"))?;
        let name = entry
            .name()
            .map_err(|e| format!("读取主题包条目名失败：{e}"))?
            .into_owned();
        if !safe_entry_name(&name) {
            return Err(format!("主题包含越界路径（zip slip）：{name}"));
        }
        // 符号链接的 unix mode 为 0o120xxx；绝不允许借软链写出 themes/ 之外
        if entry.unix_mode().unwrap_or(0) & 0o170000 == 0o120000 {
            return Err(format!("主题包含符号链接：{name}"));
        }
        if name.ends_with('/') {
            continue; // 目录条目本身无内容
        }
        if name != MANIFEST_FILE && name != CSS_FILE {
            return Err(format!(
                "主题包只允许 {MANIFEST_FILE} 与 {CSS_FILE}，发现：{name}"
            ));
        }
        total = total
            .checked_add(entry.size() as usize)
            .ok_or_else(|| "主题包解压体积溢出".to_string())?;
        if total as u64 > MAX_BUNDLE_BYTES {
            return Err("主题包解压后超过 64 KB 上限".to_string());
        }
        let mut buf = Vec::new();
        entry
            .take(MAX_BUNDLE_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("解压主题包失败：{e}"))?;
        if buf.len() as u64 > MAX_BUNDLE_BYTES {
            return Err("主题包解压后超过 64 KB 上限".to_string());
        }
        if name == MANIFEST_FILE {
            manifest = Some(buf);
        } else {
            css = Some(buf);
        }
    }
    Ok((
        manifest.ok_or_else(|| format!("主题包缺少 {MANIFEST_FILE}"))?,
        css.ok_or_else(|| format!("主题包缺少 {CSS_FILE}"))?,
    ))
}

fn install_bundle(root: &Path, bundle: &ThemeBundle) -> Result<(), String> {
    let target = root.join(&bundle.id);
    if target.exists() {
        return Err(format!("主题 id「{}」已存在，请先移除旧主题", bundle.id));
    }
    let tmp = root.join(format!(".import-{}-{}", bundle.id, now_millis()));
    let write = || -> Result<(), String> {
        fs::create_dir_all(&tmp).map_err(|e| format!("创建临时主题目录失败：{e}"))?;
        let manifest = serde_json::to_vec_pretty(&serde_json::json!({
            "schemaVersion": 1,
            "id": bundle.id,
            "name": bundle.name,
            "author": bundle.author,
            "version": bundle.version,
            "modes": bundle.modes,
        }))
        .map_err(|e| format!("序列化主题元数据失败：{e}"))?;
        fs::write(tmp.join(MANIFEST_FILE), manifest)
            .map_err(|e| format!("写入主题元数据失败：{e}"))?;
        fs::write(tmp.join(CSS_FILE), bundle.css.as_bytes())
            .map_err(|e| format!("写入主题样式失败：{e}"))?;
        fs::rename(&tmp, &target).map_err(|e| format!("安装主题失败：{e}"))
    };
    if let Err(e) = write() {
        let _ = fs::remove_dir_all(&tmp); // 失败不留临时目录
        return Err(e);
    }
    Ok(())
}

fn load_bundle_dir(dir: &Path, builtin_ids: &[String]) -> Option<UserThemePayload> {
    let id = dir.file_name()?.to_string_lossy().into_owned();
    if !valid_theme_id(&id) || is_builtin_id(&id, builtin_ids) {
        return None;
    }
    let manifest = fs::read(dir.join(MANIFEST_FILE)).ok()?;
    let css = fs::read(dir.join(CSS_FILE)).ok()?;
    // 目录名就是 id 的硬约束：防止复制目录后 theme.json 仍是旧 id 造成双份注入
    let bundle = validate_bundle(&manifest, &css, builtin_ids).ok()?;
    if bundle.id != id {
        return None;
    }
    Some(bundle.into())
}

#[tauri::command]
pub fn list_user_themes(app: tauri::AppHandle) -> Result<Vec<UserThemePayload>, String> {
    let root = themes_root(&app)?;
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut list: Vec<UserThemePayload> = fs::read_dir(&root)
        .map_err(|e| format!("扫描主题目录失败：{e}"))?
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_dir())
        .filter_map(|e| load_bundle_dir(&e.path(), &[]))
        .collect();
    list.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(list)
}

#[tauri::command]
pub fn import_theme(
    app: tauri::AppHandle,
    path: String,
    builtin_ids: Vec<String>,
) -> Result<UserThemePayload, String> {
    let src = Path::new(&path);
    match src.extension().and_then(|e| e.to_str()) {
        Some("zetla-theme") | Some("zip") => {}
        _ => return Err("只支持 .zetla-theme 或 .zip 主题包".to_string()),
    }
    let bytes = fs::read(src).map_err(|e| format!("读取主题包失败：{e}"))?;
    let (manifest, css) = read_theme_zip(&bytes)?;
    let bundle = validate_bundle(&manifest, &css, &builtin_ids)?;
    let root = themes_root(&app)?;
    fs::create_dir_all(&root).map_err(|e| format!("创建主题目录失败：{e}"))?;
    // 校验全部通过后才落盘；安装失败会清掉临时目录
    install_bundle(&root, &bundle)?;
    Ok(bundle.into())
}

#[tauri::command]
pub fn remove_theme(
    app: tauri::AppHandle,
    id: String,
    builtin_ids: Vec<String>,
) -> Result<(), String> {
    let id = id.trim();
    if !valid_theme_id(id) {
        return Err("非法的主题 id".to_string());
    }
    if is_builtin_id(id, &builtin_ids) {
        return Err(format!("内置主题「{id}」不可移除"));
    }
    let root = themes_root(&app)?;
    let target = root.join(id);
    if !target.is_dir() {
        return Err(format!("主题「{id}」不存在"));
    }
    // 二次防越界：canonicalize 后仍必须直接位于 themes/ 之下
    let canonical = target
        .canonicalize()
        .map_err(|e| format!("解析主题目录失败：{e}"))?;
    let root_canonical = root
        .canonicalize()
        .map_err(|e| format!("解析主题根目录失败：{e}"))?;
    if canonical.parent() != Some(root_canonical.as_path()) {
        return Err("主题目录越界，拒绝移除".to_string());
    }
    fs::remove_dir_all(&canonical).map_err(|e| format!("移除主题失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    // 仅测试构造 zip 时用；生产代码只读，不引入这三个符号
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn tmp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join("zetla-theme-tests")
            .join(format!("{}-{}-{}", tag, std::process::id(), now_millis()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default();
        for (name, data) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn manifest(id: &str, schema: u32, modes: &[&str]) -> Vec<u8> {
        serde_json::json!({
            "schemaVersion": schema,
            "id": id,
            "name": "演示主题",
            "version": "1.0.0",
            "modes": modes,
        })
        .to_string()
        .into_bytes()
    }

    fn css(id: &str) -> Vec<u8> {
        format!(
            "[data-theme='{id}'] {{\n  --font-heading: 'Source Serif 4', Georgia, serif;\n  --radius-sm: 5px;\n}}\n[data-theme='{id}'][data-mode='dark'] {{\n  --t-bg-dark: #14161a;\n}}\n:root {{ --paper: #fbfaf7; }}\n"
        )
        .into_bytes()
    }

    fn bundle(entries: &[(&str, &[u8])]) -> Result<UserThemePayload, String> {
        let (m, c) = read_theme_zip(&zip_of(entries))?;
        Ok(validate_bundle(&m, &c, &[]).unwrap().into())
    }

    #[test]
    fn valid_bundle_imports_and_installs() {
        let m = manifest("demo", 1, &["light", "dark"]);
        let c = css("demo");
        let p = bundle(&[("theme.json", &m), ("theme.css", &c)]).unwrap();
        assert_eq!(p.id, "demo");
        assert_eq!(p.source, "user");
        assert!(p.removable);
        assert!(p.css.contains("--t-bg-dark"));

        let root = tmp_root("ok");
        let b = validate_bundle(&m, &c, &[]).unwrap();
        install_bundle(&root, &b).unwrap();
        assert!(root.join("demo/theme.css").is_file());
        assert!(root.join("demo/theme.json").is_file());
        let loaded = load_bundle_dir(&root.join("demo"), &[]).unwrap();
        assert_eq!(loaded, p);
        // 重名 id 拒绝，且不覆盖已有文件
        assert!(install_bundle(&root, &b).is_err());
        assert!(root.join("demo/theme.css").is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_invalid_manifest_and_css() {
        let good_m = manifest("demo", 1, &["light", "dark"]);
        let good_c = css("demo");
        let bad_schema = manifest("demo", 2, &["light", "dark"]);
        let bad_modes = manifest("demo", 1, &["solarized"]);
        let bad_id = manifest("Bad-ID", 1, &["light"]);
        let plain_prop = b"[data-theme='demo'] { background: red; }".to_vec();
        let remote_url = b"[data-theme='demo'] { --font-heading: url(http://evil/x); }".to_vec();
        let import_rule = b"@import url(http://evil/x);".to_vec();
        let important = b"[data-theme='demo'] { --t-bg-dark: #000 !important; }".to_vec();
        for (m, c) in [
            (&bad_schema, &good_c),
            (&bad_modes, &good_c),
            (&bad_id, &good_c),
            (&good_m, &plain_prop),
            (&good_m, &remote_url),
            (&good_m, &import_rule),
            (&good_m, &important),
        ] {
            let m2 = m.clone();
            let c2 = c.clone();
            assert!(validate_bundle(&m2, &c2, &[]).is_err());
        }
    }

    #[test]
    fn rejects_zip_slip_oversize_and_foreign_files() {
        let m = manifest("demo", 1, &["light"]);
        let c = css("demo");
        assert!(read_theme_zip(&zip_of(&[("theme.json", &m), ("theme.css", &c), ("../evil.txt", b"x")])).is_err());
        assert!(read_theme_zip(&zip_of(&[("theme.json", &m), ("theme.css", &c), ("evil/../evil.txt", b"x")])).is_err());
        assert!(read_theme_zip(&zip_of(&[("theme.json", &m), ("theme.css", &c), ("evil.js", b"x")])).is_err());
        assert!(read_theme_zip(&zip_of(&[("theme.json", &m)])).is_err());
        let huge = vec![b'x'; MAX_BUNDLE_BYTES as usize + 1];
        assert!(read_theme_zip(&zip_of(&[("theme.json", &m), ("theme.css", &huge.as_slice())])).is_err());
        // 超过 8 个条目时应在逐条校验前就被拒；用唯一文件名避免 zip writer 的重复名限制
        let names: Vec<String> = (0..MAX_ENTRIES)
            .map(|i| format!("extra-{i}.txt"))
            .collect();
        let mut many: Vec<(&str, &[u8])> = vec![("theme.json", m.as_slice()), ("theme.css", c.as_slice())];
        many.extend(names.iter().map(|n| (n.as_str(), b"x".as_slice())));
        assert!(read_theme_zip(&zip_of(&many)).is_err());
    }

    #[test]
    fn rejects_builtin_id_conflict() {
        let m = manifest(DEFAULT_STYLE_THEME, 1, &["light"]);
        let c = css(DEFAULT_STYLE_THEME);
        assert!(validate_bundle(&m, &c, &[]).is_err());
        let m2 = manifest("future-builtin", 1, &["light"]);
        let c2 = css("future-builtin");
        assert!(validate_bundle(&m2, &c2, &["future-builtin".to_string()]).is_err());
        // 合法包不应被普通用户主题列表当作内置冲突跳过
        let m3 = manifest("demo", 1, &["light"]);
        let c3 = css("demo");
        assert!(validate_bundle(&m3, &c3, &["other".to_string()]).is_ok());
    }

    #[test]
    fn css_selector_whitelist_is_strict() {
        let id = "demo";
        assert!(validate_css("[data-theme='demo'][data-mode='light'] { --t-bg-light: #fff; }", id).is_ok());
        assert!(validate_css(":root { --radius-sm: 5px; }", id).is_ok());
        assert!(validate_css("body { --t-bg-light: #fff; }", id).is_err());
        assert!(validate_css("[data-theme='other'] { --t-bg-light: #fff; }", id).is_err());
        assert!(validate_css("[data-theme='demo'] { --t-bg-light: #fff; } --x: 1;", id).is_err());
        assert!(validate_css("[data-theme='demo'] { --t-bg-light: #fff; ", id).is_err());
        // N6.1：语义密度令牌（§3.2 必填清单要求写语义名）可被导入校验接受
        assert!(validate_css(
            "[data-theme='demo'] { --control-height: var(--control-h-default); --control-height-sm: var(--control-h-compact); }",
            id
        )
        .is_ok());
    }

    #[test]
    fn n6_shadow_tokens_are_importable() {
        let id = "demo";
        let css = "[data-theme='demo'] { \
            --t-light-light: #ffffff; \
            --t-dark-light: #b4bac7; \
            --t-shadow-raised-light: 6px 6px 14px var(--t-dark-light), -6px -6px 14px var(--t-light-light); \
            --t-shadow-inset-dark: inset 5px 5px 10px var(--t-dark-dark); \
            --shadow-panel: 0 8px 24px rgba(0, 0, 0, 0.2); \
        }";
        assert!(validate_css(css, id).is_ok());
        assert!(validate_css("[data-theme='demo'] { box-shadow: none; }", id).is_err());
    }

    /// N6.2/N6.3 · 从单一真源 scripts/theme-fixtures.json 驱动完整导入链：
    /// demo 通过并落盘可读回；三个负例在写盘前被拒，目标目录保持为空。
    #[test]
    fn n6_fixture_packages_import_and_reject_without_writing() {
        let data: serde_json::Value =
            serde_json::from_str(include_str!("../../../scripts/theme-fixtures.json")).unwrap();
        let builtins: Vec<String> = data["builtinIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        let fixtures = data["fixtures"].as_array().unwrap();
        assert_eq!(fixtures.len(), 4, "应有 1 个合法包 + 3 个负例包");

        for f in fixtures {
            let id = f["id"].as_str().unwrap();
            let expect_ok = f["expect"].as_str().unwrap() == "ok";
            let manifest = serde_json::to_vec(&f["manifest"]).unwrap();
            let css = f["cssLines"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect::<Vec<_>>()
                .join("\n")
                .into_bytes();
            let zip = zip_of(&[("theme.json", manifest.as_slice()), ("theme.css", css.as_slice())]);
            let root = tmp_root("n6-import");
            // 与 import_theme 同序：解压 → 校验 → 通过后才 install
            let result = read_theme_zip(&zip)
                .and_then(|(m, c)| validate_bundle(&m, &c, &builtins))
                .and_then(|b| install_bundle(&root, &b).map(|_| b));
            if expect_ok {
                let b = result.unwrap_or_else(|e| panic!("fixture {id} 应导入成功：{e}"));
                assert_eq!(b.id, "demo");
                assert!(root.join("demo/theme.json").is_file());
                assert!(root.join("demo/theme.css").is_file());
                let loaded = load_bundle_dir(&root.join("demo"), &builtins).unwrap();
                assert_eq!(loaded.id, "demo");
                assert_eq!(loaded.modes, vec!["light".to_string(), "dark".to_string()]);
                assert!(loaded.css.contains("--t-hl-meta-light"));
            } else {
                let err = match result {
                    Err(e) => e,
                    Ok(_) => panic!("fixture {id} 应被拒绝"),
                };
                assert!(!err.is_empty(), "拒绝须给出具体原因");
                assert_eq!(
                    fs::read_dir(&root).unwrap().count(),
                    0,
                    "负例 {id} 校验失败后不应落盘"
                );
            }
            fs::remove_dir_all(&root).unwrap();
        }
    }
}
