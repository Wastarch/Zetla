// Git 客户端集成 · U4：文件历史 / Blame / 单文件历史版本读取与恢复。
// 只读命令走 git.rs 的 exec / exec_bytes（120s 超时 + 参数数组 + 无交互）；
// 恢复版本改盘，但不动引用，回执 mutating=true 让前端按 paths 重读缓冲。
// 路径校验复用 git.rs 的 validate_paths：允许文件当前不存在（改名/删除后仍能查历史），
// 仍拒绝对路径、`..`、NUL 与符号链接越界。
use super::git::{
    exec, exec_bytes, trim_log_records, validate_oid, validate_paths, GitError, GitLogRaw,
    GitMutation,
};
use crate::commands::fsdoc::detect_encoding;
use serde::Serialize;
use std::fs;
use std::path::Path;
use tauri::AppHandle;

/// Blame 大文件阈值：超过先回 `tooLarge`，由前端提示后再带 force=true 重试。
/// 2 MiB 是「行数 × 逐行 porcelain 元信息」的体感临界点，不是安全阈值。
const BLAME_WARN_BYTES: u64 = 2 * 1024 * 1024;

/// `git blame --line-porcelain` 原文（解析在 blameModel.ts）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameRaw {
    pub root: String,
    pub path: String,
    /// 工作区文件字节数（文件不存在时为 0，例如刚删除）
    pub size: u64,
    /// 超过阈值且调用方没带 force → raw 为空，前端给「仍然加载」
    pub too_large: bool,
    pub raw: String,
}

/// 某一提交下的单文件内容（`git show <oid>:<path>` 解码后）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileAtRaw {
    pub root: String,
    pub path: String,
    pub oid: String,
    /// 原始字节数（解码前的 blob 长度）
    pub size: u64,
    /// 前 8 KiB 含 NUL → 视为二进制，content 为空
    pub binary: bool,
    pub content: String,
}

/// `git log --follow` 参数：字段格式与全仓 log 一致，前端可复用 parseLog。
/// 注意 `--follow` 只接受单个 pathspec，且未跟踪文件返回空（不报错）。
fn history_log_args(path: &str, skip: usize, limit: usize) -> Vec<String> {
    vec![
        "log".to_string(),
        "--follow".to_string(),
        "--decorate=full".to_string(),
        "--format=%H%x00%P%x00%an%x00%at%x00%D%x00%s%x1e".to_string(),
        "--skip".to_string(),
        skip.to_string(),
        "--max-count".to_string(),
        (limit + 1).to_string(),
        "--".to_string(),
        path.to_string(),
    ]
}

/// 是否需要先提示再跑 blame（大文件且调用方未确认）
fn blame_needs_confirm(size: u64, force: bool) -> bool {
    size > BLAME_WARN_BYTES && !force
}

/// blob 是否为二进制：只看前 8 KiB 的 NUL（与 git 自身判定口径近似，足够避免渲染乱码）
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0)
}

/// 解码提示字节：优先工作区文件，其次 HEAD blob；都取不到按 UTF-8。
fn encoding_hint(app: &AppHandle, root: &Path, path: &str) -> Vec<u8> {
    if let Ok(bytes) = fs::read(root.join(path)) {
        if !bytes.is_empty() {
            return bytes;
        }
    }
    exec_bytes(app, root, &["show", &format!("HEAD:{path}")], None).unwrap_or_default()
}

/// 单文件提交历史（分页）。改名前的提交通过 `--follow` 保留。
#[tauri::command(async)]
pub async fn git_log_file(
    app: AppHandle,
    root: String,
    path: String,
    skip: usize,
    limit: usize,
) -> Result<GitLogRaw, GitError> {
    let limit = limit.clamp(1, 200);
    let paths = validate_paths(Path::new(&root), &[path])?;
    let args = history_log_args(&paths[0], skip, limit);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let raw = exec(&app, Path::new(&root), &refs, None)?;
    let (raw, has_more) = trim_log_records(&raw, limit);
    Ok(GitLogRaw {
        root,
        raw,
        has_more,
    })
}

/// `git blame --line-porcelain` 原文。超过 2 MiB 且未确认时先回 tooLarge（不跑 blame）。
#[tauri::command(async)]
pub async fn git_blame_file(
    app: AppHandle,
    root: String,
    path: String,
    force: bool,
) -> Result<GitBlameRaw, GitError> {
    let paths = validate_paths(Path::new(&root), &[path])?;
    let rel = paths[0].clone();
    let root_path = Path::new(&root);
    let size = fs::metadata(root_path.join(&rel))
        .map(|m| m.len())
        .unwrap_or(0);
    if blame_needs_confirm(size, force) {
        return Ok(GitBlameRaw {
            root,
            path: rel,
            size,
            too_large: true,
            raw: String::new(),
        });
    }
    let bytes = exec_bytes(&app, root_path, &["blame", "--line-porcelain", "--", &rel], None)?;
    let hint = encoding_hint(&app, root_path, &rel);
    let enc = if hint.is_empty() {
        encoding_rs::UTF_8
    } else {
        detect_encoding(&hint)
    };
    let (raw, _, _) = enc.decode(&bytes);
    Ok(GitBlameRaw {
        root,
        path: rel,
        size,
        too_large: false,
        raw: raw.into_owned(),
    })
}

/// 读取某提交下的文件内容（只读预览用）。二进制返回 binary=true、content 为空。
#[tauri::command(async)]
pub async fn git_show_file_at(
    app: AppHandle,
    root: String,
    path: String,
    oid: String,
) -> Result<GitFileAtRaw, GitError> {
    validate_oid(&oid)?;
    let paths = validate_paths(Path::new(&root), &[path])?;
    let rel = paths[0].clone();
    let root_path = Path::new(&root);
    let spec = format!("{oid}:{rel}");
    let bytes = exec_bytes(&app, root_path, &["show", &spec], None)?;
    if looks_binary(&bytes) {
        return Ok(GitFileAtRaw {
            root,
            path: rel,
            oid,
            size: bytes.len() as u64,
            binary: true,
            content: String::new(),
        });
    }
    let enc = if bytes.is_empty() {
        encoding_rs::UTF_8
    } else {
        detect_encoding(&bytes)
    };
    let (content, _, _) = enc.decode(&bytes);
    Ok(GitFileAtRaw {
        root,
        path: rel,
        oid,
        size: bytes.len() as u64,
        binary: false,
        content: content.into_owned(),
    })
}

/// 把文件恢复到某提交的版本（`git checkout <oid> -- <path>`）。
/// 会覆盖工作区内容，前端必须二次确认并提示未保存改动；不动 HEAD、不动暂存区以外的引用。
#[tauri::command(async)]
pub async fn git_restore_path_at(
    app: AppHandle,
    root: String,
    path: String,
    oid: String,
) -> Result<GitMutation, GitError> {
    validate_oid(&oid)?;
    let paths = validate_paths(Path::new(&root), &[path])?;
    exec(
        &app,
        Path::new(&root),
        &["checkout", &oid, "--", &paths[0]],
        None,
    )?;
    Ok(GitMutation {
        root,
        paths,
        mutating: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_args_use_follow_and_single_pathspec() {
        let args = history_log_args("chapters/intro.tex", 40, 50);
        assert!(args.iter().any(|a| a == "--follow"));
        assert!(args.iter().any(|a| a == "--decorate=full"));
        assert!(args.iter().any(|a| a == "51"), "limit+1 判 hasMore");
        let skip_at = args.iter().position(|a| a == "--skip").expect("有 --skip");
        assert_eq!(args[skip_at + 1], "40");
        let sep = args.iter().position(|a| a == "--").expect("有 -- 分隔");
        assert_eq!(args[sep + 1], "chapters/intro.tex");
        assert_eq!(args.len(), sep + 2, "只允许单个 pathspec");
        assert!(!args.iter().any(|a| a == "HEAD"), "文件历史不显式带 HEAD");
    }

    #[test]
    fn blame_confirm_only_for_large_files_without_force() {
        assert!(!blame_needs_confirm(1024, false));
        assert!(!blame_needs_confirm(BLAME_WARN_BYTES, false));
        assert!(blame_needs_confirm(BLAME_WARN_BYTES + 1, false));
        assert!(!blame_needs_confirm(BLAME_WARN_BYTES * 4, true));
    }

    #[test]
    fn binary_detection_stops_at_first_nul() {
        assert!(!looks_binary(b"plain text\n"));
        assert!(!looks_binary(b""));
        assert!(looks_binary(b"abc\0def"));
        assert!(!looks_binary(&vec![b'a'; 9000]), "只扫前 8 KiB");
        let mut late = vec![b'a'; 9000];
        late.push(0);
        assert!(!looks_binary(&late));
    }
}
