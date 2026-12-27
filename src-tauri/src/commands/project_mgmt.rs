// M1-15a · 项目注册表命令（与 Rust AppConfig.recent_projects / 前端 ProjectEntry 对齐）
// 注册表落 %APPDATA%\Zetla\config.json（AppConfig 内），读写复用 config.rs 的
// read_config / write_config / config_path；每个命令读改写整份 AppConfig 并
// 返回更新后的 recent_projects，便于前端即时同步本地镜像（避免 persist 回写旧值清空）。
use std::path::Path;

use crate::commands::config::{
    config_path, read_config, write_config, AppConfig, ProjectEntry,
};

/// path 规范化：去空白、去尾部路径分隔符（便于跨调用稳定匹配）
fn norm_key(p: &str) -> String {
    let t = p.trim();
    t.trim_end_matches(['/', '\\']).to_string()
}

/// 读 .ltex/config.json 的 name / templateId（缺省 None；非法 JSON 时忽略）
fn read_ltex_meta(root: &Path) -> (Option<String>, Option<String>) {
    let cfg = root.join(".ltex").join("config.json");
    let Ok(text) = std::fs::read_to_string(cfg) else {
        return (None, None);
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return (None, None);
    };
    let name = v
        .get("name")
        .and_then(|n| n.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let template_id = v
        .get("templateId")
        .and_then(|t| t.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    (name, template_id)
}

/// 目录展示名（path 末段；空 path 回退空串）
fn dir_name(root: &str) -> String {
    Path::new(root)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 打开/切换到某项目后写回注册表：upsert（更新 name/template_id/last_opened，
/// 保留 pinned/archived）；同时更新 session.last_project。返回更新后的注册表。
#[tauri::command]
pub fn register_recent_project(
    app: tauri::AppHandle,
    root: String,
) -> Result<Vec<ProjectEntry>, String> {
    let key = norm_key(&root);
    if key.is_empty() {
        return Err("项目路径为空".into());
    }
    let root_path = Path::new(&key);
    if !root_path.is_dir() {
        return Err(format!("不是有效目录: {}", key));
    }
    let (cfg_name, cfg_tpl) = read_ltex_meta(root_path);
    let display = cfg_name.unwrap_or_else(|| dir_name(&key));
    let now = chrono::Utc::now().to_rfc3339();

    let path = config_path(&app)?;
    let mut cfg: AppConfig = read_config(&path);
    let existing = cfg
        .recent_projects
        .iter_mut()
        .find(|e| norm_key(&e.path) == key);
    match existing {
        Some(e) => {
            e.name = display;
            e.template_id = cfg_tpl;
            e.last_opened = Some(now);
            // pinned / archived 保留不动
        }
        None => {
            cfg.recent_projects.push(ProjectEntry {
                path: key.clone(),
                name: display,
                template_id: cfg_tpl,
                pinned: false,
                archived: false,
                last_opened: Some(now),
            });
        }
    }
    cfg.session.last_project = Some(key);
    // normalize 负责去重/截断/排序（并回写 last_project）
    let cfg = crate::commands::config::normalize(cfg);
    write_config(&path, &cfg)?;
    Ok(cfg.recent_projects)
}

/// 读取注册表（已归一化：去重/截断/排序）
#[tauri::command]
pub fn list_recent_projects(app: tauri::AppHandle) -> Result<Vec<ProjectEntry>, String> {
    let path = config_path(&app)?;
    let cfg: AppConfig = read_config(&path);
    Ok(cfg.recent_projects)
}

// Older builds registered member projects only. Check sibling manifests once per
// parent and only recover workspaces that actually list a recent article.
fn workspace_history(projects: &[ProjectEntry]) -> Vec<(String, Option<String>)> {
    use std::collections::{BTreeMap, BTreeSet};
    let recent: BTreeMap<_, _> = projects.iter().filter_map(|p|
        Some((Path::new(&p.path).canonicalize().ok()?, p.last_opened.as_ref()))
    ).collect();
    let parents: BTreeSet<_> = recent.keys().filter_map(|p| p.parent()).collect();
    let mut result = Vec::new();
    for parent in parents {
        let Ok(entries) = std::fs::read_dir(parent) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("zetla-workspace"))
                || !path.is_file() { continue; }
            let Some(doc) = std::fs::read_to_string(&path).ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) else { continue };
            if !matches!(doc["version"].as_u64(), Some(1 | 2)) { continue; }
            let Some(articles) = doc["articles"].as_array() else { continue };
            let latest = articles.iter().filter_map(|a| parent.join(a.as_str()?).canonicalize().ok())
                .filter_map(|p| recent.get(&p).copied()).max();
            if let Some(date) = latest {
                result.push((path.to_string_lossy().into_owned(), date.cloned()));
            }
        }
    }
    result
}

#[tauri::command]
pub fn recent_workspace_manifests(app: tauri::AppHandle) -> Result<Vec<(String, Option<String>)>, String> {
    Ok(workspace_history(&list_recent_projects(app)?))
}

/// 置顶/取消置顶；返回更新后的注册表。path 不在注册表时报错。
#[tauri::command]
pub fn pin_project(
    app: tauri::AppHandle,
    path: String,
    pinned: bool,
) -> Result<Vec<ProjectEntry>, String> {
    let key = norm_key(&path);
    let cfg_path = config_path(&app)?;
    let mut cfg: AppConfig = read_config(&cfg_path);
    let entry = cfg
        .recent_projects
        .iter_mut()
        .find(|e| norm_key(&e.path) == key)
        .ok_or_else(|| format!("项目不在最近列表中: {}", key))?;
    entry.pinned = pinned;
    let cfg = crate::commands::config::normalize(cfg);
    write_config(&cfg_path, &cfg)?;
    Ok(cfg.recent_projects)
}

/// 归档/取消归档；返回更新后的注册表。path 不在注册表时报错。
#[tauri::command]
pub fn archive_project(
    app: tauri::AppHandle,
    path: String,
    archived: bool,
) -> Result<Vec<ProjectEntry>, String> {
    let key = norm_key(&path);
    let cfg_path = config_path(&app)?;
    let mut cfg: AppConfig = read_config(&cfg_path);
    let entry = cfg
        .recent_projects
        .iter_mut()
        .find(|e| norm_key(&e.path) == key)
        .ok_or_else(|| format!("项目不在最近列表中: {}", key))?;
    entry.archived = archived;
    let cfg = crate::commands::config::normalize(cfg);
    write_config(&cfg_path, &cfg)?;
    Ok(cfg.recent_projects)
}

#[cfg(test)]
mod recent_workspace_tests {
    use super::*;

    #[test]
    fn recovers_one_workspace_from_two_recent_articles() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let projects: Vec<_> = ["journal", "life"].iter().enumerate().map(|(i, name)| {
            let path = root.join(name);
            std::fs::create_dir(&path).unwrap();
            ProjectEntry { path: path.to_string_lossy().into_owned(), last_opened: Some(format!("2026-12-0{}", i + 1)), ..Default::default() }
        }).collect();
        let manifest = root.join("CollectedWorks.zetla-workspace");
        std::fs::write(&manifest, r#"{"version":2,"articles":["journal","life"]}"#).unwrap();
        std::fs::write(root.join("Other.zetla-workspace"), r#"{"version":2,"articles":["other"]}"#).unwrap();
        let rows = workspace_history(&projects);
        assert_eq!(rows.len(), 1);
        assert_eq!(Path::new(&rows[0].0).file_name(), manifest.file_name());
        assert_eq!(rows[0].1.as_deref(), Some("2026-12-02"));
    }
}
