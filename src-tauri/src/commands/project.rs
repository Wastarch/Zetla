// 项目管理（开发文档 §3.2）—— M0-6 交付
// scan_project: walkdir 扫树 + 主文件启发式（.ltex/config.json 权威读取 → M0-8）
// create_entry / remove_entry / rename_entry: 项目树右键文件操作
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use crate::commands::config::{
    config_path, normalize, read_config, write_config, AppConfig, ProjectEntry,
};

use serde_json::Map;

/// 树节点（与 src/types/project.ts ProjectNode 对齐）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNode {
    pub name: String,
    /// 绝对路径
    pub path: String,
    /// "dir" | "file"（TS 字段名为 type）
    #[serde(rename = "type")]
    pub node_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<ProjectNode>>,
    /// 是否为识别出的主文件
    pub is_main: bool,
}

/// 扫描结果（与 src/types/project.ts ProjectTree 对齐）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTree {
    pub root: String,
    /// 主文件绝对路径（无 .tex 时为空串）
    pub main_file: String,
    pub has_latexmkrc: bool,
    /// 编译引擎（.ltex/config.json 的 engine，缺省 xelatex）—— M0-9 状态栏展示
    pub engine: String,
    /// 图片目录（R5 拖拽导入；.ltex/config.json 的 imageDir，缺省 "figures"；相对项目根）
    pub image_dir: Option<String>,
    /// M1-15f：编译输出目录（.ltex/config.json 的 outputDir；None/非法 = 主文件同目录，相对项目根）
    pub output_dir: Option<String>,
    pub nodes: Vec<ProjectNode>,
}

const MAX_DEPTH: usize = 12;
const MAX_ENTRIES: usize = 5000;

/// M1-40：outputDir 留空时从项目树隐藏的 LaTeX 中间文件后缀（含点，按文件名 ends_with 判定；
/// .synctex.gz / .run.xml 是复合后缀，不能用 Path::extension）。
/// = 默认 AUX 后缀 14 项 + .bcf + .run.xml + .nav + .snm + .vrb。
/// M1-41：真源移到 fsdoc.rs，与新规则共用，避免多套后缀集合漂移。
/// 与 is_aux_file（导出/另存模板用，17 项）用途不同，两份列表刻意分开。
pub(crate) use crate::commands::fsdoc::TREE_AUX_SUFFIXES;

/// 树过滤用的中间文件判定（大小写不敏感、支持复合后缀）
fn is_tree_aux_file(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    TREE_AUX_SUFFIXES.iter().any(|s| n.ends_with(s))
}

/// 需要跳过的名字：
/// - `.git` **恒跳过**（无视 show_hidden）：版本库内部不是项目文件，且 Zetla 自己的
///   Diff 审阅快照物化在 `<git-dir>/zetla/review/<hash>/after|before/`，一旦进树，
///   引用索引会把快照里的 references.bib 当成第二份 / 第三份项目文献（重复分组 +
///   重复 key），主文件启发式还可能挑到快照里的 main.tex；对象库也会吃满 5000 条上限。
/// - show_hidden=true 时其余全部放行（用户明确选择「真正显示所有文件」，含
///   node_modules 与其它点号项；仅受 MAX_ENTRIES / MAX_DEPTH 兜底约束）。
/// - 默认口径跳过重型目录与所有点号项。
/// 与前端 src/project/hiddenFiles.ts shouldSkipTreeName 同规则。
pub(crate) fn skip_name(name: &str, show_hidden: bool) -> bool {
    if name == ".git" {
        return true;
    }
    if show_hidden {
        return false;
    }
    if matches!(
        name,
        "node_modules" | "target" | "dist" | "build" | "out" | "__pycache__"
    ) {
        return true;
    }
    name.starts_with('.')
}

fn is_tex(p: &Path) -> bool {
    p.extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case("tex"))
        .unwrap_or(false)
}

fn to_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// 文件名字节中查找 ASCII 模式（GBK/UTF-8 通用，无需解码）
fn contains_bytes(path: &Path, pattern: &[u8]) -> bool {
    std::fs::read(path)
        .map(|b| b.windows(pattern.len()).any(|w| w == pattern))
        .unwrap_or(false)
}

fn depth_from(root: &Path, p: &Path) -> usize {
    p.strip_prefix(root)
        .map(|r| r.components().count())
        .unwrap_or(usize::MAX)
}

/// 测试辅助：默认口径（不显示隐藏项）扫描；生产路径一律走 scan_project_inner_opts
#[cfg(test)]
fn scan_project_inner(root: &str) -> Result<ProjectTree, String> {
    scan_project_inner_opts(root, false)
}

/// M1-38：带「显示隐藏文件」开关的扫描
fn scan_project_inner_opts(root: &str, show_hidden: bool) -> Result<ProjectTree, String> {
    if root.trim().is_empty() {
        return Err("项目路径为空".into());
    }
    let root_path = Path::new(root);
    if !root_path.is_dir() {
        return Err(format!("不是有效目录: {}", root));
    }

    // 1) 收集（跳过隐藏/重型目录 + .ltex/config.json 的 exclude globs；条目上限保护，单条目错误跳过）
    // M1-40：outputDir 留空时产物落在项目根，树中隐藏中间文件（眼睛开启则全放行）。
    let excludes = load_exclude(root_path);
    let output_dir = config_output_dir(root_path);
    let hide_aux = !show_hidden && output_dir.is_none();
    let mut entries: Vec<(PathBuf, bool)> = Vec::new();
    for item in WalkDir::new(root_path)
        .follow_links(false)
        .max_depth(MAX_DEPTH)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            if skip_name(&name, show_hidden) {
                return false;
            }
            // M1-40：仅 outputDir 留空且未开启「显示所有文件」时隐藏中间文件；
            // PDF / .tex / .bib 不在后缀集，天然保留；排除目录本身只判文件。
            if hide_aux && e.file_type().is_file() && is_tree_aux_file(&name) {
                return false;
            }
            let rel = e
                .path()
                .strip_prefix(root_path)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            !should_exclude(&rel, &excludes)
        })
    {
        if entries.len() >= MAX_ENTRIES {
            break;
        }
        let Ok(e) = item else { continue };
        if e.depth() == 0 {
            continue;
        }
        entries.push((e.path().to_path_buf(), e.file_type().is_dir()));
    }

    // 2) 主文件：.ltex/config.json 权威（M0-7 完整版）→ 启发式回退
    let main_file = config_main_file(root_path).unwrap_or_else(|| pick_main(root_path, &entries));

    // 3) 组装树
    let mut children_map: HashMap<PathBuf, Vec<(PathBuf, bool)>> = HashMap::new();
    for item in entries {
        let parent = item
            .0
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| root_path.to_path_buf());
        children_map.entry(parent).or_default().push(item);
    }
    let mut nodes = assemble(root_path, &mut children_map);

    if !main_file.is_empty() {
        flag_main(&mut nodes, &main_file);
    }

    Ok(ProjectTree {
        root: to_str(root_path),
        has_latexmkrc: Path::new(&main_file).parent().is_some_and(|dir|
            ["latexmkrc", ".latexmkrc"].iter().any(|name| dir.join(name).is_file())),
        main_file,
        engine: config_engine(root_path),
        image_dir: config_image_dir(root_path),
        output_dir,
        nodes,
    })
}

/// 读 .ltex/config.json 的 outputDir（M1-15f 编译输出目录，相对项目根）。
/// 文件缺失 / 非法 / 绝对路径 / `..` 穿越 → None（回落主文件同目录）。
fn config_output_dir(root: &Path) -> Option<String> {
    let cfg = root.join(".ltex").join("config.json");
    let text = std::fs::read_to_string(cfg).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let od = v.get("outputDir")?.as_str()?;
    let od = od.trim();
    if od.is_empty()
        || od.starts_with('/')
        || od.starts_with('\\')
        || od.contains("..")
        || Path::new(od).is_absolute()
    {
        return None;
    }
    Some(od.to_string())
}

/// 读 .ltex/config.json 的 mainFile（项目权威入口；M0-7 完整版）。文件缺失/非法/目标不存在 → None 走启发式
fn config_main_file(root: &Path) -> Option<String> {
    let cfg = root.join(".ltex").join("config.json");
    let text = std::fs::read_to_string(cfg).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let mf = v.get("mainFile")?.as_str()?;
    if mf.trim().is_empty()
        || Path::new(mf).is_absolute()
        || mf.split(['/', '\\']).any(|s| s == "..")
    {
        return None;
    }
    let p = root.join(mf);
    p.is_file().then(|| to_str(&p))
}

/// 读 .ltex/config.json 的 engine（M0-9）；缺省/非法 → xelatex
fn config_engine(root: &Path) -> String {
    let fallback = "xelatex".to_string();
    let cfg = root.join(".ltex").join("config.json");
    let Ok(text) = std::fs::read_to_string(cfg) else {
        return fallback;
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return fallback;
    };
    match v.get("engine").and_then(|e| e.as_str()) {
        Some(e) if matches!(e, "xelatex" | "pdflatex" | "lualatex" | "latexmk") => e.to_string(),
        _ => fallback,
    }
}

/// 读 .ltex/config.json 的 imageDir（R5 拖拽导入）。
/// 缺省/缺失/非法（绝对路径或含 ..）→ None，前端回落 "figures"。
fn config_image_dir(root: &Path) -> Option<String> {
    let cfg = root.join(".ltex").join("config.json");
    let text = std::fs::read_to_string(cfg).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let d = v.get("imageDir")?.as_str()?.trim().to_string();
    if d.is_empty() || d.starts_with('/') || d.starts_with('\\') || d.contains("..") {
        return None;
    }
    Some(d)
}

/// 写回 .ltex/config.json 的 imageDir（R5 项目设置）。
/// 空串 = 删除该键（回落默认 "figures"）；仅允许相对项目根、禁止绝对路径与 .. 穿越。
#[tauri::command]
pub fn save_project_config(root: String, image_dir: String) -> Result<(), String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() {
        return Err(format!("项目根不存在: {}", root));
    }
    let d = image_dir.trim().to_string();
    if !d.is_empty() && (d.starts_with('/') || d.starts_with('\\') || d.contains("..")) {
        return Err("图片目录必须为相对项目根的路径（不允许绝对路径或 .. 穿越）".into());
    }
    let cfg_path = root_path.join(".ltex").join("config.json");
    let mut obj: Map<String, serde_json::Value> = if cfg_path.exists() {
        let text = std::fs::read_to_string(&cfg_path)
            .map_err(|e| format!("读取配置失败: {}", e))?;
        serde_json::from_str(&text).unwrap_or_else(|_| Map::new())
    } else {
        if let Some(parent) = cfg_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建 .ltex 失败: {}", e))?;
        }
        Map::new()
    };
    if d.is_empty() {
        obj.remove("imageDir");
    } else {
        obj.insert("imageDir".into(), serde_json::Value::String(d));
    }
    let out = serde_json::to_string_pretty(&obj)
        .map_err(|e| format!("序列化配置失败: {}", e))?;
    std::fs::write(&cfg_path, out).map_err(|e| format!("写入配置失败: {}", e))?;
    Ok(())
}

// ── M1-15c · 项目配置读写（.ltex/config.json 可视化设置） ────────────────

/// .ltex/config.json 的可视化字段（与 src/types/project.ts ProjectConfig 对齐；缺省/空=未设置）
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectConfigDoc {
    pub engine: Option<String>,
    pub main_file: Option<String>,
    pub output_dir: Option<String>,
    pub image_dir: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub project_type: Option<String>,
    pub exclude: Option<Vec<String>>,
}

pub(crate) fn project_json_path(root: &Path) -> PathBuf {
    root.join(".ltex").join("config.json")
}

/// 读 .ltex/config.json 为 JSON 对象（缺失/损坏返回空 Map）
pub(crate) fn read_project_obj(root: &Path) -> Map<String, serde_json::Value> {
    match std::fs::read_to_string(project_json_path(root)) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_else(|_| Map::new()),
        Err(_) => Map::new(),
    }
}

/// 读取项目可视化配置（设置面板回填用）
#[tauri::command]
pub fn get_project_config(root: String) -> Result<ProjectConfigDoc, String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() {
        return Err(format!("项目根不存在: {}", root));
    }
    let obj = read_project_obj(root_path);
    let s = |k: &str| obj.get(k).and_then(|v| v.as_str()).map(str::to_string);
    Ok(ProjectConfigDoc {
        engine: s("engine"),
        main_file: s("mainFile"),
        output_dir: s("outputDir"),
        image_dir: s("imageDir"),
        name: s("name"),
        description: s("description"),
        project_type: s("projectType"),
        exclude: obj.get("exclude").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(str::to_string)
                .collect()
        }),
    })
}

/// 合法编译引擎（与前端下拉一致）
const PROJECT_ENGINES: [&str; 4] = ["xelatex", "pdflatex", "lualatex", "latexmk"];
/// 合法项目类型
const PROJECT_TYPES: [&str; 5] = ["article", "thesis", "beamer", "resume", "custom"];

/// 相对路径校验：空 → None；绝对路径 / .. 穿越 → Err（M1-15f 起 compile.rs 复用校验 outputDir）
pub(crate) fn clean_rel(field: &str, s: Option<String>) -> Result<Option<String>, String> {
    let Some(v) = s else { return Ok(None) };
    let v = v.trim().to_string();
    if v.is_empty() {
        return Ok(None);
    }
    // Windows 盘符绝对路径（E:\x / E:/x）在这里也要拦：它既不以 / 也不以 \ 开头，
    // 漏过去后 Path::join 会丢掉前面的根（diff 精算就因此去编译真实工作区）。
    let b = v.as_bytes();
    let drive_abs = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/');
    if v.starts_with('/') || v.starts_with('\\') || v.contains("..") || drive_abs {
        return Err(format!(
            "{} 必须为相对项目根的路径（不允许绝对路径或 .. 穿越）",
            field
        ));
    }
    Ok(Some(v))
}

fn set_or_remove(obj: &mut Map<String, serde_json::Value>, key: &str, v: Option<String>) {
    match v {
        Some(x) => {
            obj.insert(key.to_string(), serde_json::Value::String(x));
        }
        None => {
            obj.remove(key);
        }
    }
}

/// 写回项目可视化配置（保留 templateId/modules 等未管理键；空值删除对应键）
#[tauri::command]
pub fn update_project_config(root: String, config: ProjectConfigDoc) -> Result<(), String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() {
        return Err(format!("项目根不存在: {}", root));
    }

    // 引擎白名单（空=删除，回落默认 xelatex）
    let engine = match config.engine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(e) => {
            if !PROJECT_ENGINES.contains(&e) {
                return Err(format!("未知编译引擎: {}", e));
            }
            Some(e.to_string())
        }
    };
    // 项目类型白名单
    let project_type = match config
        .project_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(t) => {
            if !PROJECT_TYPES.contains(&t) {
                return Err(format!("未知项目类型: {}", t));
            }
            Some(t.to_string())
        }
    };
    // 相对路径字段
    let main_file = clean_rel("主文件", config.main_file)?;
    if let Some(mf) = &main_file {
        if !root_path.join(mf).is_file() {
            return Err(format!("主文件不存在或不在项目内: {}", mf));
        }
    }
    let output_dir = clean_rel("输出目录", config.output_dir)?;
    let image_dir = clean_rel("图片目录", config.image_dir)?;
    // 排除规则：相对 glob，逐条校验
    let exclude = match config.exclude {
        None => None,
        Some(list) => {
            let mut out: Vec<String> = Vec::new();
            for raw in list {
                let pat = raw.trim().trim_start_matches("./").to_string();
                if pat.is_empty() {
                    continue;
                }
                if pat.starts_with('/')
                    || pat.starts_with('\\')
                    || pat.split(['/', '\\']).any(|seg| seg == "..")
                {
                    return Err(format!("排除规则必须为相对 glob: {}", pat));
                }
                out.push(pat);
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
    };
    let name = config
        .name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let description = config
        .description
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // 读改写（保留未管理键）
    let mut obj = read_project_obj(root_path);
    set_or_remove(&mut obj, "engine", engine);
    set_or_remove(&mut obj, "mainFile", main_file);
    set_or_remove(&mut obj, "outputDir", output_dir);
    set_or_remove(&mut obj, "imageDir", image_dir);
    set_or_remove(&mut obj, "name", name);
    set_or_remove(&mut obj, "description", description);
    set_or_remove(&mut obj, "projectType", project_type);
    match exclude {
        Some(list) => {
            obj.insert(
                "exclude".to_string(),
                serde_json::Value::Array(
                    list.into_iter().map(serde_json::Value::String).collect(),
                ),
            );
        }
        None => {
            obj.remove("exclude");
        }
    }

    let cfg_path = project_json_path(root_path);
    if let Some(parent) = cfg_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建 .ltex 失败: {}", e))?;
    }
    let out = serde_json::to_string_pretty(&obj).map_err(|e| format!("序列化配置失败: {}", e))?;
    std::fs::write(&cfg_path, out).map_err(|e| format!("写入配置失败: {}", e))?;
    Ok(())
}

/// 读取 exclude globs（.ltex/config.json 的 exclude 数组；非法项忽略）
pub(crate) fn load_exclude(root: &Path) -> Vec<String> {
    read_project_obj(root)
        .get("exclude")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(|s| s.trim().trim_start_matches("./").replace('\\', "/"))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn should_exclude(rel: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| glob_match(p, rel))
}

/// 极简 glob（`*` 不跨 `/`，`**` 跨 `/`，`**/` 可匹配 0 个目录，`?` 单字符）
fn glob_match(pattern: &str, text: &str) -> bool {
    fn rec(p: &[char], t: &[char]) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        // **/ 可匹配 0 个或多个目录
        if p.len() >= 3 && p[0] == '*' && p[1] == '*' && p[2] == '/' {
            if rec(&p[3..], t) {
                return true;
            }
            return (0..t.len()).any(|k| t[k] == '/' && rec(&p[3..], &t[k + 1..]));
        }
        match p[0] {
            '*' => {
                if p.len() >= 2 && p[1] == '*' {
                    let mut i = 0;
                    while i < p.len() && p[i] == '*' {
                        i += 1;
                    }
                    (0..=t.len()).any(|k| rec(&p[i..], &t[k..]))
                } else {
                    let mut k = 0;
                    loop {
                        if rec(&p[1..], &t[k..]) {
                            return true;
                        }
                        if k >= t.len() || t[k] == '/' {
                            return false;
                        }
                        k += 1;
                    }
                }
            }
            '?' => !t.is_empty() && t[0] != '/' && rec(&p[1..], &t[1..]),
            c => !t.is_empty() && t[0] == c && rec(&p[1..], &t[1..]),
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    rec(&p, &t)
}

// ── M1-15d · 项目生命周期（重命名 / 删除 / 导出 zip） ────────────────

/// 项目目录安全校验：非空、有目录名（拒绝盘符根）、必须是目录
fn guard_project_dir(path: &str) -> Result<PathBuf, String> {
    if path.trim().is_empty() {
        return Err("项目路径为空".into());
    }
    let p = PathBuf::from(path);
    if p.file_name().is_none() {
        return Err(format!("危险路径，已拒绝: {}", path));
    }
    if !p.is_dir() {
        return Err(format!("项目目录不存在: {}", path));
    }
    Ok(p)
}

/// 两个路径是否指向同一目录（优先 canonicalize；失败时忽略大小写字符串比较）
fn same_path(a: &str, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a.eq_ignore_ascii_case(&b.to_string_lossy()),
    }
}

fn is_active(active_root: &Option<String>, dir: &Path) -> bool {
    active_root
        .as_deref()
        .map(|a| same_path(a, dir))
        .unwrap_or(false)
}

/// 项目目录名合法性（名称级校验；路径级由 guard 兜底）
fn validate_project_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("项目名不能为空".into());
    }
    if name == "." || name == ".." {
        return Err("项目名不合法".into());
    }
    if name
        .chars()
        .any(|c| matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err("项目名不能包含 \\ / : * ? \" < > |".into());
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Err("项目名不能以空格或点结尾".into());
    }
    Ok(name.to_string())
}

/// 重命名项目目录（更新注册表 path / 展示名；拒绝活动 root）
fn rename_project_inner(
    src: &Path,
    new_name: &str,
    active_root: &Option<String>,
    cfg_path: &Path,
) -> Result<Vec<ProjectEntry>, String> {
    if is_active(active_root, src) {
        return Err("该项目正在打开中，无法重命名；请先关闭项目".into());
    }
    let name = validate_project_name(new_name)?;
    let parent = src
        .parent()
        .ok_or_else(|| "无法解析项目父目录".to_string())?;
    let dst = parent.join(&name);
    if dst.exists() {
        return Err(format!("目标已存在: {}", dst.display()));
    }

    let mut cfg: AppConfig = read_config(cfg_path);
    let idx = cfg.recent_projects.iter().position(|e| same_path(&e.path, src));
    let session_hit = cfg
        .session
        .last_project
        .as_deref()
        .map(|lp| same_path(lp, src) || lp.eq_ignore_ascii_case(&src.to_string_lossy()))
        .unwrap_or(false);

    std::fs::rename(src, &dst).map_err(|e| format!("重命名失败: {}", e))?;
    let new_path = dst.to_string_lossy().into_owned();

    // 展示名：优先项目配置里的显式 name，否则用新目录名
    let explicit_name = read_project_obj(&dst)
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(i) = idx {
        let e = &mut cfg.recent_projects[i];
        e.path = new_path.clone();
        e.name = explicit_name.unwrap_or_else(|| name.clone());
    }
    if session_hit {
        cfg.session.last_project = Some(new_path);
    }
    let cfg = normalize(cfg);
    write_config(cfg_path, &cfg)?;
    Ok(cfg.recent_projects)
}

/// 删除项目目录（清理注册表；拒绝活动 root）
fn delete_project_inner(
    dir: &Path,
    active_root: &Option<String>,
    cfg_path: &Path,
) -> Result<Vec<ProjectEntry>, String> {
    if is_active(active_root, dir) {
        return Err("该项目正在打开中，无法删除；请先关闭项目".into());
    }
    let mut cfg: AppConfig = read_config(cfg_path);
    // 删除前先记录命中的注册表条目（删除后无法 canonicalize）
    let matched: std::collections::HashSet<String> = cfg
        .recent_projects
        .iter()
        .filter(|e| same_path(&e.path, dir))
        .map(|e| e.path.clone())
        .collect();
    let session_hit = cfg
        .session
        .last_project
        .as_deref()
        .map(|lp| same_path(lp, dir) || lp.eq_ignore_ascii_case(&dir.to_string_lossy()))
        .unwrap_or(false);

    std::fs::remove_dir_all(dir).map_err(|e| format!("删除失败: {}", e))?;

    cfg.recent_projects.retain(|e| !matched.contains(&e.path));
    if session_hit {
        cfg.session.last_project = None;
    }
    let cfg = normalize(cfg);
    write_config(cfg_path, &cfg)?;
    Ok(cfg.recent_projects)
}

/// 需要从导出/另存模板中跳过的目录名
pub(crate) const EXPORT_SKIP_DIRS: [&str; 4] = ["node_modules", "target", "dist", ".git"];

/// 是否为 LaTeX 编译辅助文件（导出/另存模板时跳过）
pub(crate) fn is_aux_file(name: &str) -> bool {
    const SUFFIXES: [&str; 17] = [
        ".aux", ".log", ".bbl", ".blg", ".toc", ".out", ".lof", ".lot", ".idx", ".ilg",
        ".ind", ".fls", ".fdb_latexmk", ".synctex.gz", ".nav", ".snm", ".vrb",
    ];
    let n = name.to_ascii_lowercase();
    SUFFIXES.iter().any(|s| n.ends_with(s))
}

/// 导出项目为 zip（排除辅助文件与 node_modules/target/dist/.git；保留 .ltex/源/PDF）；返回文件数
fn export_project_inner(root: &Path, dest: &Path) -> Result<u32, String> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {}", e))?;
        }
    }
    let file = std::fs::File::create(dest).map_err(|e| format!("创建 zip 失败: {}", e))?;
    let mut zw = zip::ZipWriter::new(file);
    let dest_canon = std::fs::canonicalize(dest).ok();
    let mut count: u32 = 0;
    for entry in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            e.depth() == 0 || !EXPORT_SKIP_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d))
        })
    {
        let Ok(e) = entry else { continue };
        if e.depth() == 0 || e.file_type().is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy();
        if is_aux_file(&name) {
            continue;
        }
        let abs = e.path();
        // 跳过导出目标 zip 自身（若落在项目内）
        if let (Some(dc), Ok(ac)) = (dest_canon.as_ref(), std::fs::canonicalize(abs)) {
            if &ac == dc {
                continue;
            }
        }
        let rel = abs
            .strip_prefix(root)
            .map_err(|_| format!("无法计算相对路径: {}", abs.display()))?
            .to_string_lossy()
            .replace('\\', "/");
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(0o644);
        zw.start_file(rel, opts)
            .map_err(|e| format!("写入 zip 失败: {}", e))?;
        let mut f = std::fs::File::open(abs).map_err(|e| format!("读取文件失败: {}", e))?;
        std::io::copy(&mut f, &mut zw).map_err(|e| format!("写入 zip 失败: {}", e))?;
        count += 1;
    }
    zw.finish().map_err(|e| format!("完成 zip 失败: {}", e))?;
    Ok(count)
}

#[tauri::command]
pub fn rename_project(
    app: tauri::AppHandle,
    path: String,
    new_name: String,
    active_root: Option<String>,
) -> Result<Vec<ProjectEntry>, String> {
    let src = guard_project_dir(&path)?;
    let cfg_path = config_path(&app)?;
    rename_project_inner(&src, &new_name, &active_root, &cfg_path)
}

#[tauri::command]
pub fn delete_project(
    app: tauri::AppHandle,
    path: String,
    active_root: Option<String>,
) -> Result<Vec<ProjectEntry>, String> {
    let dir = guard_project_dir(&path)?;
    let cfg_path = config_path(&app)?;
    delete_project_inner(&dir, &active_root, &cfg_path)
}

#[tauri::command]
pub fn export_project(root: String, dest_zip: String) -> Result<u32, String> {
    let root_path = guard_project_dir(&root)?;
    if dest_zip.trim().is_empty() {
        return Err("导出路径为空".into());
    }
    export_project_inner(&root_path, Path::new(&dest_zip))
}

/// 主文件识别：根 main.tex → 按(深度, 名称)第一个含 \documentclass 的 .tex → 第一个 .tex
fn pick_main(root: &Path, entries: &[(PathBuf, bool)]) -> String {
    let main = root.join("main.tex");
    if main.is_file() {
        return to_str(&main);
    }
    let mut tex: Vec<&(PathBuf, bool)> = entries
        .iter()
        .filter(|(p, is_dir)| !*is_dir && is_tex(p))
        .collect();
    tex.sort_by(|a, b| {
        depth_from(root, &a.0)
            .cmp(&depth_from(root, &b.0))
            .then_with(|| {
                let na =
                    a.0.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase();
                let nb =
                    b.0.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase();
                na.cmp(&nb)
            })
    });
    if let Some((p, _)) = tex
        .iter()
        .find(|(p, _)| contains_bytes(p, b"\\documentclass"))
    {
        return to_str(p);
    }
    tex.first().map(|(p, _)| to_str(p)).unwrap_or_default()
}

fn sort_entries(v: &mut Vec<(PathBuf, bool)>) {
    v.sort_by(|a, b| {
        b.1.cmp(&a.1) // 目录在前
            .then_with(|| {
                let na =
                    a.0.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase();
                let nb =
                    b.0.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase();
                na.cmp(&nb)
            })
    });
}

/// 递归组装（children_map 消费式取用）
fn assemble(dir: &Path, map: &mut HashMap<PathBuf, Vec<(PathBuf, bool)>>) -> Vec<ProjectNode> {
    let Some(mut kids) = map.remove(dir) else {
        return Vec::new();
    };
    sort_entries(&mut kids);
    kids.into_iter()
        .map(|(p, is_dir)| {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| to_str(&p));
            if is_dir {
                let children = assemble(&p, map);
                ProjectNode {
                    name,
                    path: to_str(&p),
                    node_type: "dir".into(),
                    children: Some(children),
                    is_main: false,
                }
            } else {
                ProjectNode {
                    name,
                    path: to_str(&p),
                    node_type: "file".into(),
                    children: None,
                    is_main: false,
                }
            }
        })
        .collect()
}

fn flag_main(nodes: &mut [ProjectNode], main_file: &str) {
    for n in nodes.iter_mut() {
        if n.path == main_file {
            n.is_main = true;
        }
        if let Some(children) = n.children.as_mut() {
            flag_main(children, main_file);
        }
    }
}

// ── 扫描命令 ────────────────────────────────────────────────

#[derive(Serialize)]
pub struct WorkspaceFolders {
    manifest: String,
    exists: bool,
    articles: Vec<String>,
    materials: Vec<String>,
}

/// None asks the UI for a new child directory name; no files have been created yet.
#[tauri::command]
pub fn initialize_workspace(parent: String, name: Option<String>, article: Option<String>) -> Result<Option<String>, String> {
    use std::io::Write;
    let parent = Path::new(&parent);
    if !parent.is_absolute() { return Err("请选择工作区所在的文件夹".into()); }
    let dir = if let Some(name) = name.as_deref() {
        if name.trim().is_empty() || name.ends_with(['.', ' ']) || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
            || name.chars().any(char::is_control) {
            return Err("请输入有效的文件夹名称".into());
        }
        let child = parent.join(name);
        std::fs::create_dir(&child).map_err(|e| if e.kind() == std::io::ErrorKind::AlreadyExists {
            "已有同名文件或文件夹，请换一个名称".to_string()
        } else { e.to_string() })?;
        child
    } else {
        if std::fs::read_dir(parent).map_err(|e| e.to_string())?.next().transpose().map_err(|e| e.to_string())?.is_some() {
            return Ok(None);
        }
        parent.to_path_buf()
    };
    let result = (|| -> std::io::Result<_> {
        let stem = dir.file_name().and_then(|s| s.to_str()).unwrap_or("workspace");
        let manifest = dir.join(format!("{stem}.zetla-workspace"));
        let articles: Vec<_> = article.into_iter().collect();
        let data = serde_json::json!({"version": 2, "articles": articles, "materials": []});
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        serde_json::to_writer_pretty(&mut tmp, &data)?;
        writeln!(tmp)?;
        tmp.persist_noclobber(&manifest)?;
        Ok(Some(to_str(&manifest)))
    })();
    if result.is_err() && name.is_some() { let _ = std::fs::remove_dir(&dir); }
    result.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn workspace_folders(root: String) -> Result<WorkspaceFolders, String> {
    let root = Path::new(&root);
    let name = root.file_name().and_then(|s| s.to_str()).unwrap_or("workspace");
    let manifest = root.join(format!("{name}.zetla-workspace"));
    let mut result = WorkspaceFolders {
        manifest: to_str(&manifest), exists: manifest.try_exists().map_err(|e| e.to_string())?,
        articles: Vec::new(), materials: Vec::new(),
    };
    if !result.exists {
        let mut manifests = Vec::new();
        for entry in std::fs::read_dir(root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let path = entry.path();
            if kind.is_file() && path.extension().and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("zetla-workspace")) {
                manifests.push(path);
            }
            if !kind.is_dir()
                || entry.file_name().to_string_lossy().starts_with('.') { continue; }
            let dir = entry.path();
            if dir.join("main.tex").is_file() || dir.join(".ltex/config.json").is_file() {
                result.articles.push(to_str(&dir));
            } else {
                result.materials.push(to_str(&dir));
            }
        }
        match manifests.as_slice() {
            [path] => {
                result.manifest = to_str(path);
                result.exists = true;
            }
            [] => {}
            _ => return Err("此文件夹包含多个工作区清单，请使用「打开工作区」选择具体文件。".into()),
        }
        result.articles.sort();
        result.materials.sort();
    }
    Ok(result)
}

#[tauri::command]
pub fn scan_project(path: String, show_hidden: Option<bool>) -> Result<ProjectTree, String> {
    scan_project_inner_opts(&path, show_hidden.unwrap_or(false))
}

/// M1-39：构建产物条目（浅扫输出目录，不递归进子目录）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildArtifact {
    pub name: String,
    /// 绝对路径
    pub path: String,
    pub size: u64,
    /// 修改时间（Unix 毫秒；0=读取失败）
    pub modified: u64,
}

/// M1-39：列出编译产物。目录 = 显式 outputDir（相对项目根）否则主文件同目录；
/// 后缀来自设置 build.cleanAuxExtensions，PDF 恒列入。产物目录必须位于项目根内。
#[tauri::command]
pub fn list_build_artifacts(
    root: String,
    main_file: String,
    output_dir: Option<String>,
    extensions: Vec<String>,
) -> Result<Vec<BuildArtifact>, String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() {
        return Err(format!("不是有效目录: {}", root));
    }
    let rel = clean_rel("输出目录", output_dir)?;
    let dir = match rel {
        Some(r) => root_path.join(r.replace('\\', "/")),
        None => {
            let p = Path::new(&main_file);
            if p.as_os_str().is_empty() {
                return Ok(Vec::new());
            }
            p.parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| root_path.to_path_buf())
        }
    };
    if dir.strip_prefix(root_path).is_err() {
        return Err("构建产物目录必须位于项目根内".into());
    }

    let mut suffixes: Vec<String> = extensions
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
        .collect();
    if !suffixes.iter().any(|s| s == ".pdf") {
        suffixes.push(".pdf".to_string());
    }

    let mut out = Vec::new();
    if !dir.is_dir() {
        return Ok(out);
    }
    for item in std::fs::read_dir(&dir).map_err(|e| format!("读取产物目录失败: {}", e))? {
        let Ok(entry) = item else { continue };
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if !suffixes.iter().any(|s| lower.ends_with(s)) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(BuildArtifact {
            name,
            path: to_str(&entry.path()),
            size: meta.len(),
            modified,
        });
    }
    // M1-40：PDF 恒置顶，其余按修改时间倒序（与前端 sortArtifacts 同口径）
    out.sort_by(|a, b| {
        let rank = |n: &str| if n.to_ascii_lowercase().ends_with(".pdf") { 0 } else { 1 };
        rank(&a.name)
            .cmp(&rank(&b.name))
            .then_with(|| b.modified.cmp(&a.modified))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(out)
}

// ── 文件操作（项目树右键） ─────────────────────────────────

/// 基础防护：非空、非盘符根（无文件名 → 拒绝）
fn guard_path(path: &str) -> Result<PathBuf, String> {
    if path.trim().is_empty() {
        return Err("路径为空".into());
    }
    let p = PathBuf::from(path);
    if p.file_name().is_none() {
        return Err(format!("危险路径，已拒绝: {}", path));
    }
    Ok(p)
}

/// 新建文件/目录（kind: "tex" | "file" | "dir"），返回最终绝对路径
/// - kind=tex：无 .tex 后缀时自动补全；不覆盖已存在目标
#[tauri::command]
pub fn create_entry(path: String, kind: String) -> Result<String, String> {
    let mut p = guard_path(&path)?;
    match kind.as_str() {
        "tex" => {
            let has_tex = p
                .extension()
                .map(|e| e.to_string_lossy().eq_ignore_ascii_case("tex"))
                .unwrap_or(false);
            if !has_tex {
                p.set_extension("tex");
            }
        }
        "file" | "dir" => {}
        other => return Err(format!("未知类型 kind={}", other)),
    }
    let final_path = to_str(&p);
    if p.exists() {
        return Err(format!("已存在: {}", final_path));
    }
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建父目录失败 {}: {}", parent.display(), e))?;
        }
    }
    if kind == "dir" {
        std::fs::create_dir(&p).map_err(|e| format!("创建目录失败: {}", e))?;
    } else {
        std::fs::write(&p, b"").map_err(|e| format!("创建文件失败: {}", e))?;
    }
    Ok(final_path)
}

/// 删除文件/目录（MVP 直删不进回收站；盘符根等危险路径拒绝）
#[tauri::command]
pub fn remove_entry(path: String) -> Result<(), String> {
    let p = guard_path(&path)?;
    if !p.exists() {
        return Err(format!("不存在: {}", path));
    }
    if p.is_dir() {
        std::fs::remove_dir_all(&p).map_err(|e| format!("删除目录失败 {}: {}", p.display(), e))?;
    } else {
        std::fs::remove_file(&p).map_err(|e| format!("删除文件失败 {}: {}", p.display(), e))?;
    }
    Ok(())
}

/// 重命名/移动（目标必须唯一），返回新绝对路径
#[tauri::command]
pub fn rename_entry(from: String, to: String) -> Result<String, String> {
    let src = guard_path(&from)?;
    let dst = guard_path(&to)?;
    if !src.exists() {
        return Err(format!("源不存在: {}", from));
    }
    if src == dst {
        return Ok(to);
    }
    if dst.exists() {
        return Err(format!("目标已存在: {}", to));
    }
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目标目录失败 {}: {}", parent.display(), e))?;
        }
    }
    std::fs::rename(&src, &dst).map_err(|e| format!("重命名失败 {} → {}: {}", from, to, e))?;
    Ok(to_str(&dst))
}

// ── 复制（M0-6 补充：树复制粘贴） ──────────────────────────

const COPY_MAX_DEPTH: u32 = 32;
const COPY_MAX_ENTRIES: usize = 5000;

/// 复制文件/目录（目标已存在则报错，不覆盖、不自动改名）
#[tauri::command]
pub fn copy_entry(from: String, to: String) -> Result<String, String> {
    let src = guard_path(&from)?;
    let dst = guard_path(&to)?;
    if !src.exists() {
        return Err(format!("源不存在: {}", from));
    }
    if src == dst {
        return Err("源与目标相同".into());
    }
    if dst.exists() {
        return Err(format!("目标已存在: {}", to));
    }
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目标目录失败 {}: {}", parent.display(), e))?;
        }
    }
    if src.is_dir() {
        let mut count = 0usize;
        copy_dir(&src, &dst, 0, &mut count)?;
    } else {
        std::fs::copy(&src, &dst).map_err(|e| format!("复制失败 {}: {}", src.display(), e))?;
    }
    Ok(to_str(&dst))
}

/// 递归复制目录（深度/条目上限保护；单条目读取错误跳过）
fn copy_dir(src: &Path, dst: &Path, depth: u32, count: &mut usize) -> Result<(), String> {
    if depth > COPY_MAX_DEPTH {
        return Err("目录层级过深，已中止".into());
    }
    std::fs::create_dir_all(dst).map_err(|e| format!("创建目录失败 {}: {}", dst.display(), e))?;
    let read =
        std::fs::read_dir(src).map_err(|e| format!("读取目录失败 {}: {}", src.display(), e))?;
    for item in read {
        if *count >= COPY_MAX_ENTRIES {
            return Err("复制条目数超限，已中止".into());
        }
        let Ok(entry) = item else { continue };
        *count += 1;
        let from_p = entry.path();
        let to_p = dst.join(entry.file_name());
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            copy_dir(&from_p, &to_p, depth + 1, count)?;
        } else {
            std::fs::copy(&from_p, &to_p)
                .map_err(|e| format!("复制失败 {}: {}", from_p.display(), e))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个测试独立子目录，避免并行冲突
    fn tmp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zetla_project_test_{}", name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn initializes_empty_workspace_or_requires_fresh_child() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path();
        let init = |name: Option<&str>| initialize_workspace(to_str(parent), name.map(str::to_owned), None);
        std::fs::write(parent.join(".hidden"), "keep").unwrap();
        assert_eq!(init(None).unwrap(), None);
        assert_eq!(std::fs::read_dir(parent).unwrap().count(), 1);
        assert!(init(Some("../other")).is_err());
        let path = init(Some("文章")).unwrap().unwrap();
        let child_manifest = parent.join("文章/文章.zetla-workspace");
        assert_eq!(Path::new(&path), child_manifest);
        assert!(init(Some("文章")).is_err());
        assert_eq!(std::fs::read_to_string(parent.join(".hidden")).unwrap(), "keep");
        let empty = parent.join("空目录");
        std::fs::create_dir(&empty).unwrap();
        let result = initialize_workspace(to_str(&empty), None, None).unwrap().unwrap();
        assert_eq!(Path::new(&result), empty.join("空目录.zetla-workspace"));
        let data: serde_json::Value = serde_json::from_slice(&std::fs::read(result).unwrap()).unwrap();
        assert_eq!(data, serde_json::json!({"version": 2, "articles": [], "materials": []}));
    }

    #[test]
    fn workspace_classifies_only_direct_visible_folders() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        for path in ["journal", "research/.ltex", "assets", ".git"] {
            std::fs::create_dir_all(dir.join(path)).unwrap();
        }
        for path in ["journal/main.tex", "research/.ltex/config.json", "assets/snippet.tex"] {
            std::fs::write(dir.join(path), "").unwrap();
        }
        let found = workspace_folders(to_str(dir)).unwrap();
        assert_eq!(found.articles, vec![to_str(&dir.join("journal")), to_str(&dir.join("research"))]);
        assert_eq!(found.materials, vec![to_str(&dir.join("assets"))]);
        std::fs::write(&found.manifest, "{}").unwrap();
        assert!(workspace_folders(to_str(dir)).unwrap().exists);
        let custom = dir.join("我的文稿.zetla-workspace");
        std::fs::rename(&found.manifest, &custom).unwrap();
        assert_eq!(workspace_folders(to_str(dir)).unwrap().manifest, to_str(&custom));
        std::fs::write(dir.join("其他.zetla-workspace"), "{}").unwrap();
        assert!(workspace_folders(to_str(dir)).is_err());
    }

    #[test]
    fn scan_builds_tree_and_skips_hidden_and_heavy_dirs() {
        let root = tmp_root("scan");
        std::fs::create_dir_all(root.join("chapters")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join("main.tex"), "\\documentclass{article}").unwrap();
        std::fs::write(root.join("chapters/intro.tex"), "intro").unwrap();
        std::fs::write(root.join(".hidden.tex"), "x").unwrap();
        std::fs::write(root.join("node_modules/pkg/a.tex"), "x").unwrap();

        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        let names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"chapters"));
        assert!(names.contains(&"main.tex"));
        assert!(!names.contains(&".git"));
        assert!(!names.contains(&".hidden.tex"));
        assert!(!names.contains(&"node_modules"));

        let chapters = tree.nodes.iter().find(|n| n.name == "chapters").unwrap();
        assert_eq!(chapters.node_type, "dir");
        assert_eq!(chapters.children.as_ref().unwrap().len(), 1);

        // 根 main.tex 优先
        assert!(tree.main_file.ends_with("main.tex"));
        let main_node = tree
            .nodes
            .iter()
            .find(|n| n.path == tree.main_file)
            .unwrap();
        assert!(main_node.is_main);
    }

    #[test]
    fn scan_show_hidden_shows_everything_but_git() {
        let root = tmp_root("scan_hidden");
        std::fs::create_dir_all(root.join(".git/objects")).unwrap();
        std::fs::create_dir_all(root.join(".git/zetla/review/h1/after")).unwrap();
        std::fs::create_dir_all(root.join(".ltex")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join(".hidden.tex"), "x").unwrap();
        std::fs::write(root.join(".ltex/config.json"), "{}").unwrap();
        std::fs::write(root.join(".git/objects/junk"), "x").unwrap();
        std::fs::write(root.join(".git/zetla/review/h1/after/references.bib"), "x").unwrap();
        std::fs::write(root.join("references.bib"), "x").unwrap();
        std::fs::write(root.join("node_modules/pkg/a.tex"), "x").unwrap();

        let tree = scan_project_inner_opts(root.to_str().unwrap(), true).unwrap();
        let names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&".hidden.tex"), "点号文件应显示");
        assert!(names.contains(&".ltex"), "点号目录应显示");
        assert!(
            !names.contains(&".git"),
            ".git 恒跳过：其 Diff 审阅快照会让 references.bib 出现重复副本"
        );
        assert!(names.contains(&"node_modules"), "M1-40：重型目录全部放行");
        let nm = tree.nodes.iter().find(|n| n.name == "node_modules").unwrap();
        assert!(
            nm.children.as_ref().unwrap().iter().any(|n| n.name == "pkg"),
            "重型目录递归放行",
        );
        let ltex = tree.nodes.iter().find(|n| n.name == ".ltex").unwrap();
        assert!(ltex.children.as_ref().unwrap().iter().any(|n| n.name == "config.json"));

        // 全树只有项目根的一份 references.bib（快照副本不进来）
        let mut bib_count = 0;
        fn count_bib(nodes: &[ProjectNode], n: &mut usize) {
            for node in nodes {
                if node.node_type == "file" && node.name == "references.bib" {
                    *n += 1;
                }
                if let Some(ch) = &node.children {
                    count_bib(ch, n);
                }
            }
        }
        count_bib(&tree.nodes, &mut bib_count);
        assert_eq!(bib_count, 1, "references.bib 只应出现一次");
    }

    #[test]
    fn scan_hides_aux_when_output_dir_empty_and_restores_when_configured() {
        let root = tmp_root("scan_aux_hidden");
        std::fs::create_dir_all(root.join("chapters")).unwrap();
        std::fs::create_dir_all(root.join(".ltex")).unwrap();
        std::fs::write(root.join("main.tex"), "x").unwrap();
        std::fs::write(root.join("references.bib"), "x").unwrap();
        std::fs::write(root.join("main.pdf"), "pdf").unwrap();
        for name in ["main.aux", "main.log", "main.bcf", "main.run.xml", "main.synctex.gz"] {
            std::fs::write(root.join(name), "x").unwrap();
        }
        std::fs::write(root.join("chapters/intro.tex"), "x").unwrap();
        std::fs::write(root.join("chapters/intro.aux"), "x").unwrap();

        // outputDir 留空：中间文件从树中隐藏，PDF / 源文件保留
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        let names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"main.tex"));
        assert!(names.contains(&"references.bib"));
        assert!(names.contains(&"main.pdf"), "PDF 恒保留");
        for hidden in ["main.aux", "main.log", "main.bcf", "main.run.xml", "main.synctex.gz"] {
            assert!(!names.contains(&hidden), "{} 应被隐藏", hidden);
        }
        let chapters = tree.nodes.iter().find(|n| n.name == "chapters").unwrap();
        let kids: Vec<&str> = chapters
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|n| n.name.as_str())
            .collect();
        assert!(kids.contains(&"intro.tex"));
        assert!(!kids.contains(&"intro.aux"), "子目录中间文件也隐藏");

        // 配了 outputDir：中间文件不再额外隐藏
        std::fs::write(root.join(".ltex/config.json"), "{\"outputDir\":\"build\"}").unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        let names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"main.aux"), "outputDir 非空时不额外隐藏");
        assert_eq!(tree.output_dir.as_deref(), Some("build"));

        // 眼睛开启：即使 outputDir 留空也全部放行
        std::fs::remove_file(root.join(".ltex/config.json")).unwrap();
        let tree = scan_project_inner_opts(root.to_str().unwrap(), true).unwrap();
        let names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
        for shown in ["main.aux", "main.log", "main.bcf", "main.run.xml", "main.synctex.gz"] {
            assert!(names.contains(&shown), "显示所有文件时 {} 应出现", shown);
        }
    }

    #[test]
    fn list_build_artifacts_uses_output_dir_and_pdf_always() {
        let root = tmp_root("build_artifacts");
        let out = root.join("build/out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(root.join("main.tex"), "x").unwrap();
        std::fs::write(root.join("stray.aux"), "root").unwrap();
        std::fs::write(out.join("main.pdf"), "pdf").unwrap();
        std::fs::write(out.join("main.log"), "log").unwrap();
        std::fs::write(out.join("main.aux"), "aux").unwrap();
        std::fs::write(out.join("notes.md"), "md").unwrap();

        let tree = list_build_artifacts(
            root.to_str().unwrap().to_string(),
            root.join("main.tex").to_str().unwrap().to_string(),
            Some("build/out".to_string()),
            vec![".aux".to_string(), ".log".to_string()],
        )
        .unwrap();
        let names: Vec<&str> = tree.iter().map(|a| a.name.as_str()).collect();
        assert!(names.contains(&"main.pdf"), "PDF 恒列入");
        assert!(names.contains(&"main.log"));
        assert!(names.contains(&"main.aux"));
        assert!(!names.contains(&"notes.md"), "非构建后缀不列入");
        assert!(!names.contains(&"stray.aux"), "只扫输出目录，不扫项目根");
        assert!(tree.iter().all(|a| a.size > 0 && a.modified > 0));

        // 无 outputDir → 主文件同目录（浅扫）
        let flat = list_build_artifacts(
            root.to_str().unwrap().to_string(),
            root.join("main.tex").to_str().unwrap().to_string(),
            None,
            vec![".aux".to_string()],
        )
        .unwrap();
        let flat_names: Vec<&str> = flat.iter().map(|a| a.name.as_str()).collect();
        assert!(flat_names.contains(&"stray.aux"));
        assert!(!flat_names.contains(&"main.aux"), "不递归进 build/out");

        // 越界目录拒绝
        assert!(list_build_artifacts(
            root.to_str().unwrap().to_string(),
            root.join("main.tex").to_str().unwrap().to_string(),
            Some("../evil".to_string()),
            vec![],
        )
        .is_err());
    }

    #[test]
    fn main_file_heuristic_prefers_documentclass() {
        let root = tmp_root("heur");
        std::fs::write(root.join("aaa.tex"), "只有正文").unwrap();
        std::fs::write(root.join("zzz.tex"), "\\documentclass[12pt]{ctexart}").unwrap();

        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert!(tree.main_file.ends_with("zzz.tex"));
    }

    #[test]
    fn main_file_falls_back_to_first_tex_then_empty() {
        let root = tmp_root("fallback");
        std::fs::write(root.join("notes.tex"), "无 documentclass").unwrap();
        std::fs::write(root.join("a_only.md"), "md").unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert!(tree.main_file.ends_with("notes.tex"));

        let empty = tmp_root("no_tex");
        std::fs::write(empty.join("readme.md"), "md").unwrap();
        let tree = scan_project_inner(empty.to_str().unwrap()).unwrap();
        assert_eq!(tree.main_file, "");
        assert!(tree.nodes.iter().all(|n| !n.is_main));
    }

    #[test]
    fn create_entry_kinds_and_no_overwrite() {
        let root = tmp_root("create");
        let tex = root.join("chapter1").join("sec");
        let created = create_entry(tex.to_str().unwrap().to_string(), "tex".into()).unwrap();
        assert!(created.ends_with("sec.tex"));
        assert!(Path::new(&created).is_file());

        // 已存在 → 报错
        assert!(create_entry(created.clone(), "tex".into()).is_err());

        let dir = create_entry(
            root.join("figures").to_str().unwrap().to_string(),
            "dir".into(),
        )
        .unwrap();
        assert!(Path::new(&dir).is_dir());

        // 非法 kind / 空路径
        assert!(create_entry(root.join("x").to_str().unwrap().to_string(), "exe".into()).is_err());
        assert!(create_entry("".into(), "tex".into()).is_err());
    }

    #[test]
    fn rename_entry_moves_and_refuses_existing_target() {
        let root = tmp_root("rename");
        let src = root.join("old.tex");
        std::fs::write(&src, "content").unwrap();

        let to = root.join("new.tex");
        let got = rename_entry(
            src.to_str().unwrap().to_string(),
            to.to_str().unwrap().to_string(),
        )
        .unwrap();
        assert!(got.ends_with("new.tex"));
        assert!(!src.exists());
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "content");

        // 目标已存在 → 报错
        let other = root.join("other.tex");
        std::fs::write(&other, "x").unwrap();
        assert!(
            rename_entry(
                to.to_str().unwrap().to_string(),
                other.to_str().unwrap().to_string(),
            )
            .is_err()
        );
    }

    #[test]
    fn remove_entry_deletes_file_and_dir_and_guards_root() {
        let root = tmp_root("remove");
        let f = root.join("junk.tex");
        std::fs::write(&f, "x").unwrap();
        remove_entry(f.to_str().unwrap().to_string()).unwrap();
        assert!(!f.exists());

        let d = root.join("junkdir");
        std::fs::create_dir_all(d.join("inner")).unwrap();
        std::fs::write(d.join("inner/a.tex"), "x").unwrap();
        remove_entry(d.to_str().unwrap().to_string()).unwrap();
        assert!(!d.exists());

        // 危险路径（盘符根/无文件名）与不存在路径
        let danger = if cfg!(windows) {
            "C:\\".to_string()
        } else {
            "/".to_string()
        };
        assert!(remove_entry(danger).is_err());
        assert!(remove_entry(root.join("nope.tex").to_str().unwrap().to_string()).is_err());
    }

    #[test]
    fn rename_entry_guards_invalid_paths() {
        assert!(rename_entry("".into(), "x.tex".into()).is_err());
        assert!(rename_entry("x.tex".into(), "".into()).is_err());
        assert!(rename_entry("no_such_file.tex".into(), "y.tex".into()).is_err());
    }

    #[test]
    fn copy_entry_copies_file_with_content() {
        let root = tmp_root("copy_file");
        let src = root.join("a.tex");
        std::fs::write(&src, "hello copy").unwrap();
        let dst = root.join("sub").join("b.tex");
        let got = copy_entry(
            src.to_str().unwrap().to_string(),
            dst.to_str().unwrap().to_string(),
        )
        .unwrap();
        assert!(got.ends_with("b.tex"));
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "hello copy");
        // 源保留
        assert!(src.exists());
    }

    #[test]
    fn copy_entry_copies_dir_recursively() {
        let root = tmp_root("copy_dir");
        let src = root.join("pkg");
        std::fs::create_dir_all(src.join("inner")).unwrap();
        std::fs::write(src.join("main.tex"), "doc").unwrap();
        std::fs::write(src.join("inner/chap.tex"), "chap").unwrap();

        let dst = root.join("pkg_copy");
        copy_entry(
            src.to_str().unwrap().to_string(),
            dst.to_str().unwrap().to_string(),
        )
        .unwrap();
        assert!(dst.join("main.tex").is_file());
        assert!(dst.join("inner/chap.tex").is_file());
        assert_eq!(
            std::fs::read_to_string(dst.join("inner/chap.tex")).unwrap(),
            "chap"
        );
        // 源目录保留
        assert!(src.join("main.tex").is_file());
    }

    #[test]
    fn copy_entry_refuses_existing_target_and_same_path() {
        let root = tmp_root("copy_conflict");
        let src = root.join("a.tex");
        std::fs::write(&src, "x").unwrap();
        let dst = root.join("b.tex");
        std::fs::write(&dst, "old").unwrap();
        assert!(
            copy_entry(
                src.to_str().unwrap().to_string(),
                dst.to_str().unwrap().to_string()
            )
            .is_err()
        );
        // 冲突不覆盖
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "old");
        // 同源同目标
        assert!(
            copy_entry(
                src.to_str().unwrap().to_string(),
                src.to_str().unwrap().to_string()
            )
            .is_err()
        );
    }

    #[test]
    fn copy_entry_errors_on_missing_source() {
        let root = tmp_root("copy_missing");
        assert!(
            copy_entry(
                root.join("nope.tex").to_str().unwrap().to_string(),
                root.join("out.tex").to_str().unwrap().to_string(),
            )
            .is_err()
        );
        assert!(!root.join("out.tex").exists());
    }

    #[test]
    fn copy_entry_guards_invalid_paths() {
        assert!(copy_entry("".into(), "x.tex".into()).is_err());
        assert!(copy_entry("x.tex".into(), "".into()).is_err());
    }

    #[test]
    fn scan_project_prefers_config_main_file() {
        let root = tmp_root("cfg_main");
        std::fs::write(root.join("aaa.tex"), "无 documentclass").unwrap();
        std::fs::write(root.join("realmain.tex"), "\\documentclass{ctexart}").unwrap();
        let ltex = root.join(".ltex");
        std::fs::create_dir_all(&ltex).unwrap();
        // config 显式指定 aaa.tex（启发式会选 realmain.tex）→ 证明 config 优先
        std::fs::write(
            ltex.join("config.json"),
            r#"{"engine":"xelatex","mainFile":"aaa.tex"}"#,
        )
        .unwrap();

        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert!(tree.main_file.ends_with("aaa.tex"), "config 应优先于启发式");
        assert!(
            tree.nodes
                .iter()
                .any(|n| n.path == tree.main_file && n.is_main),
            "is_main 应标记 config 指定的主文件"
        );

        // 非法 config（目标不存在）→ 回退启发式（含 documentclass 的 realmain.tex）
        std::fs::write(ltex.join("config.json"), r#"{"mainFile":"missing.tex"}"#).unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert!(tree.main_file.ends_with("realmain.tex"));

        // 路径穿越 → 拒绝并回退
        std::fs::write(ltex.join("config.json"), r#"{"mainFile":"../evil.tex"}"#).unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert!(tree.main_file.ends_with("realmain.tex"), "路径穿越应被拒绝");

        // 绝对路径 → 拒绝并回退
        std::fs::write(ltex.join("config.json"), r#"{"mainFile":"C:/evil.tex"}"#).unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert!(tree.main_file.ends_with("realmain.tex"));
    }

    #[test]
    fn detects_latexmkrc_in_compile_working_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let book = root.join("book");
        std::fs::create_dir(&book).unwrap();
        std::fs::write(book.join("main.tex"), r"\documentclass{book}").unwrap();
        let scan = || scan_project_inner(root.to_str().unwrap()).unwrap().has_latexmkrc;
        std::fs::write(root.join(".latexmkrc"), "").unwrap();
        assert!(!scan());
        for name in [".latexmkrc", "latexmkrc"] {
            let rc = book.join(name);
            std::fs::write(&rc, "").unwrap();
            assert!(scan());
            std::fs::remove_file(rc).unwrap();
        }
    }

    #[test]
    fn scan_project_reports_engine_from_config() {
        let root = tmp_root("cfg_engine");
        std::fs::write(root.join("main.tex"), "\\documentclass{article}").unwrap();

        // 无 config → 默认 xelatex
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.engine, "xelatex");

        // config 指定 pdflatex → 读出真实引擎
        let ltex = root.join(".ltex");
        std::fs::create_dir_all(&ltex).unwrap();
        std::fs::write(
            ltex.join("config.json"),
            r#"{"engine":"pdflatex","mainFile":"main.tex"}"#,
        )
        .unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.engine, "pdflatex");

        // 非法引擎 → 回退 xelatex
        std::fs::write(
            ltex.join("config.json"),
            r#"{"engine":"tectonic","mainFile":"main.tex"}"#,
        )
        .unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.engine, "xelatex");
    }

    #[test]
    fn scan_project_reports_output_dir() {
        // M1-15f：合法 outputDir 进树；非法（绝对路径 / .. 穿越）→ None 回落主文件同目录
        let root = tmp_root("outdir");
        let ltex = root.join(".ltex");
        std::fs::create_dir_all(&ltex).unwrap();
        std::fs::write(root.join("main.tex"), "\\documentclass{article}").unwrap();

        // 未配置 → None
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.output_dir, None);

        // 合法相对路径
        std::fs::write(ltex.join("config.json"), r#"{"outputDir":"build/out"}"#).unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.output_dir.as_deref(), Some("build/out"));

        // 绝对路径 → None
        std::fs::write(
            ltex.join("config.json"),
            r#"{"outputDir":"C:\\evil"}"#,
        )
        .unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.output_dir, None);

        // .. 穿越 → None
        std::fs::write(ltex.join("config.json"), r#"{"outputDir":"../elsewhere"}"#).unwrap();
        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        assert_eq!(tree.output_dir, None);
    }

    #[test]
    fn glob_match_basics() {
        // 单 * 不跨分隔符
        assert!(glob_match("*.aux", "main.aux"));
        assert!(!glob_match("*.aux", "sub/main.aux"));
        // ** 跨分隔符；**/ 可匹配 0 个目录
        assert!(glob_match("**/*.aux", "main.aux"));
        assert!(glob_match("**/*.aux", "a/b/c.aux"));
        // 目录名精确匹配（供 filter_entry 剪枝）
        assert!(glob_match("build", "build"));
        assert!(!glob_match("build", "build2"));
        // ? 单字符且不跨分隔符
        assert!(glob_match("a?c.tex", "abc.tex"));
        assert!(!glob_match("a?c.tex", "a/c.tex"));
        // 精确
        assert!(glob_match("chapters/*", "chapters/intro.tex"));
        assert!(!glob_match("chapters/*", "chapters/sub/intro.tex"));
    }

    #[test]
    fn scan_project_applies_exclude_globs() {
        let root = tmp_root("exclude");
        std::fs::create_dir_all(root.join("build")).unwrap();
        std::fs::create_dir_all(root.join("chapters")).unwrap();
        std::fs::write(root.join("main.tex"), "\\documentclass{article}").unwrap();
        std::fs::write(root.join("scratch.tex"), "x").unwrap();
        std::fs::write(root.join("build/generated.tex"), "x").unwrap();
        std::fs::write(root.join("chapters/notes.aux"), "x").unwrap();
        let ltex = root.join(".ltex");
        std::fs::create_dir_all(&ltex).unwrap();
        std::fs::write(
            ltex.join("config.json"),
            r#"{"exclude":["build","**/*.aux","scratch.tex"]}"#,
        )
        .unwrap();

        let tree = scan_project_inner(root.to_str().unwrap()).unwrap();
        let names: Vec<&str> = tree.nodes.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"main.tex"));
        assert!(names.contains(&"chapters"));
        assert!(!names.contains(&"build"), "排除目录应隐藏");
        assert!(!names.contains(&"scratch.tex"), "排除文件应隐藏");
        // chapters 下的 .aux 被隐藏，目录保留
        let chapters = tree.nodes.iter().find(|n| n.name == "chapters").unwrap();
        let kids: Vec<&str> = chapters
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|n| n.name.as_str())
            .collect();
        assert!(kids.is_empty(), "chapters 下仅 .aux，应被隐藏: {:?}", kids);
    }

    #[test]
    fn update_project_config_validates_and_preserves_unknown_keys() {
        let root = tmp_root("proj_cfg_update");
        std::fs::write(root.join("main.tex"), "\\documentclass{article}").unwrap();
        std::fs::write(root.join("chapter.tex"), "x").unwrap();
        let ltex = root.join(".ltex");
        std::fs::create_dir_all(&ltex).unwrap();
        std::fs::write(
            ltex.join("config.json"),
            r#"{"templateId":"article-basic","modules":{"table":true}}"#,
        )
        .unwrap();

        // 正常写入：保存 name/engine/mainFile/exclude/imageDir
        update_project_config(
            root.to_str().unwrap().to_string(),
            ProjectConfigDoc {
                engine: Some("pdflatex".into()),
                main_file: Some("main.tex".into()),
                output_dir: Some("out".into()),
                image_dir: Some("figures".into()),
                name: Some("  我的论文  ".into()),
                description: Some("desc".into()),
                project_type: Some("article".into()),
                exclude: Some(vec!["build".into(), "**/*.aux".into()]),
            },
        )
        .unwrap();

        let v: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(ltex.join("config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(v["engine"], "pdflatex");
        assert_eq!(v["mainFile"], "main.tex");
        assert_eq!(v["outputDir"], "out");
        assert_eq!(v["imageDir"], "figures");
        assert_eq!(v["name"], "我的论文"); // trim
        assert_eq!(v["description"], "desc");
        assert_eq!(v["projectType"], "article");
        assert_eq!(v["exclude"][0], "build");
        // 未管理键保留
        assert_eq!(v["templateId"], "article-basic");
        assert_eq!(v["modules"]["table"], true);

        // 校验失败：非法引擎 / 主文件穿越 / 不存在主文件 / 非法 exclude
        let bad = |doc: ProjectConfigDoc| {
            update_project_config(root.to_str().unwrap().to_string(), doc).is_err()
        };
        assert!(bad(ProjectConfigDoc {
            engine: Some("tectonic".into()),
            ..Default::default()
        }));
        assert!(bad(ProjectConfigDoc {
            main_file: Some("../evil.tex".into()),
            ..Default::default()
        }));
        assert!(bad(ProjectConfigDoc {
            main_file: Some("missing.tex".into()),
            ..Default::default()
        }));
        assert!(bad(ProjectConfigDoc {
            exclude: Some(vec!["/abs".into()]),
            ..Default::default()
        }));

        // 清空：空串/空数组应删除对应键
        update_project_config(
            root.to_str().unwrap().to_string(),
            ProjectConfigDoc {
                engine: Some("  ".into()),
                main_file: Some("".into()),
                exclude: Some(vec![]),
                ..Default::default()
            },
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(ltex.join("config.json")).unwrap(),
        )
        .unwrap();
        assert!(v.get("engine").is_none());
        assert!(v.get("mainFile").is_none());
        assert!(v.get("exclude").is_none());
        // 仍未管理键保留
        assert_eq!(v["templateId"], "article-basic");
    }

    // ── M1-15d 生命周期 ──

    fn seed_registry(cfg_path: &Path, path: &Path, name: &str) {
        let mut cfg = AppConfig::default();
        cfg.recent_projects = vec![ProjectEntry {
            path: path.to_string_lossy().into_owned(),
            name: name.into(),
            template_id: None,
            pinned: false,
            archived: false,
            last_opened: Some("2026-01-01T00:00:00Z".into()),
        }];
        write_config(cfg_path, &cfg).unwrap();
    }

    #[test]
    fn rename_project_updates_registry_and_guards_active() {
        let base = tmp_root("proj_rename_mgmt");
        let proj = base.join("OldName");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("main.tex"), "x").unwrap();
        let cfg_path = base.join("config.json");
        seed_registry(&cfg_path, &proj, "OldName");

        // 活动 root → 拒绝
        let active = Some(proj.to_string_lossy().into_owned());
        assert!(rename_project_inner(&proj, "NewName", &active, &cfg_path).is_err());
        assert!(proj.is_dir(), "被拒时目录不应改动");

        // 正常重命名：目录改名 + 注册表 path/name 更新
        let list = rename_project_inner(&proj, "NewName", &None, &cfg_path).unwrap();
        let renamed = base.join("NewName");
        assert!(renamed.is_dir());
        assert!(!proj.exists());
        assert_eq!(list.len(), 1);
        assert_eq!(
            std::fs::canonicalize(&list[0].path).unwrap(),
            std::fs::canonicalize(&renamed).unwrap()
        );
        assert_eq!(list[0].name, "NewName");

        // 目标已存在 → 拒绝
        std::fs::create_dir_all(base.join("Taken")).unwrap();
        assert!(rename_project_inner(&renamed, "Taken", &None, &cfg_path).is_err());
        // 非法名称 → 拒绝
        assert!(rename_project_inner(&renamed, "a/b", &None, &cfg_path).is_err());
        assert!(rename_project_inner(&renamed, "  ", &None, &cfg_path).is_err());
    }

    #[test]
    fn delete_project_guards_active_and_cleans_registry() {
        let base = tmp_root("proj_delete_mgmt");
        let proj = base.join("ToDelete");
        std::fs::create_dir_all(&proj).unwrap();
        let cfg_path = base.join("config.json");
        seed_registry(&cfg_path, &proj, "ToDelete");

        // 活动 root → 拒绝
        let active = Some(proj.to_string_lossy().into_owned());
        assert!(delete_project_inner(&proj, &active, &cfg_path).is_err());
        assert!(proj.is_dir());

        // 正常删除：目录不存在 + 注册表清空
        let list = delete_project_inner(&proj, &None, &cfg_path).unwrap();
        assert!(!proj.exists());
        assert!(list.is_empty());

        // 重复删除（目录已不在）→ guard 拒绝
        assert!(delete_project_inner(&proj, &None, &cfg_path).is_err());
    }

    #[test]
    fn export_project_skips_aux_and_heavy_dirs() {
        let base = tmp_root("proj_export");
        let proj = base.join("Proj");
        std::fs::create_dir_all(proj.join("chapters")).unwrap();
        std::fs::create_dir_all(proj.join("node_modules/x")).unwrap();
        std::fs::create_dir_all(proj.join(".git")).unwrap();
        std::fs::write(proj.join("main.tex"), "\\documentclass{article}").unwrap();
        std::fs::write(proj.join("main.aux"), "aux").unwrap();
        std::fs::write(proj.join("main.log"), "log").unwrap();
        std::fs::write(proj.join("chapters/intro.tex"), "intro").unwrap();
        std::fs::write(proj.join("node_modules/x/a.tex"), "skip").unwrap();
        std::fs::write(proj.join(".git/config"), "skip").unwrap();
        std::fs::write(proj.join("doc.pdf"), "%PDF").unwrap();

        let dest = base.join("out.zip");
        let n = export_project_inner(&proj, &dest).unwrap();
        assert!(dest.is_file());
        // 应导出：main.tex / chapters/intro.tex / doc.pdf
        assert_eq!(n, 3, "应导出 3 个文件（排除 aux/log/node_modules/.git）");

        let file = std::fs::File::open(&dest).unwrap();
        let mut z = zip::ZipArchive::new(file).unwrap();
        let names: Vec<String> = (0..z.len())
            .map(|i| {
                z.by_index(i)
                    .unwrap()
                    .name()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert!(names.iter().any(|x| x == "main.tex"));
        assert!(names.iter().any(|x| x == "chapters/intro.tex"));
        assert!(names.iter().any(|x| x == "doc.pdf"));
        assert!(!names.iter().any(|x| x.ends_with(".aux")));
        assert!(!names.iter().any(|x| x.ends_with(".log")));
        assert!(!names.iter().any(|x| x.starts_with("node_modules/")));
        assert!(!names.iter().any(|x| x.starts_with(".git/")));
    }
}
