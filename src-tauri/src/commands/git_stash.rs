// Git 客户端集成 · U3：储藏（stash）命令。
// 只做本地操作（不碰网络），统一走 git.rs 的 exec：120s 超时 + 参数数组 + 无交互。
// stash 下标由前端传 u32，后端自己拼 `stash@{n}`，绝不接受前端传任意 ref（防选项/引用注入）。
use super::git::{exec, git_error, unmerged_paths, validate_branch_name, GitError, GitMutation};
use serde::Serialize;
use std::path::Path;
use tauri::AppHandle;

/// `git stash list --format=%gd%x00%ct%x00%gs%x1e` 原文（解析在 stashModel.ts）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashListRaw {
    pub root: String,
    pub raw: String,
}

/// `git stash show --numstat -z` 原文（文件数/增删懒加载）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashFilesRaw {
    pub root: String,
    pub index: u32,
    pub raw: String,
}

/// 下标上限：只是防御性边界，正常 stash 不会接近这个数量
const MAX_STASH_INDEX: u32 = 999;

fn stash_selector(index: u32) -> Result<String, GitError> {
    if index > MAX_STASH_INDEX {
        return Err(git_error(
            format!("储藏下标超出范围：{index}"),
            "stash_selector",
        ));
    }
    Ok(format!("stash@{{{index}}}"))
}

fn validate_stash_message(message: &str) -> Result<(), GitError> {
    if message.contains('\0') || message.contains('\n') || message.contains('\r') {
        return Err(git_error(
            "储藏消息不能包含换行或控制字符",
            "validate_stash_message",
        ));
    }
    if message.chars().count() > 500 {
        return Err(git_error("储藏消息过长（最多 500 字）", "validate_stash_message"));
    }
    Ok(())
}

/// 储藏列表（含时间与消息；分支/文件数由前端解析 / 懒加载）
#[tauri::command(async)]
pub async fn git_stash_list(app: AppHandle, root: String) -> Result<GitStashListRaw, GitError> {
    let raw = exec(
        &app,
        Path::new(&root),
        &["stash", "list", "--format=%gd%x00%ct%x00%gs%x1e"],
        None,
    )?;
    Ok(GitStashListRaw { root, raw })
}

/// 创建储藏。message 可空；include_untracked 对应 `-u`（未跟踪文件一并收起）。
#[tauri::command(async)]
pub async fn git_stash_push(
    app: AppHandle,
    root: String,
    message: Option<String>,
    include_untracked: bool,
) -> Result<GitMutation, GitError> {
    let msg = message.unwrap_or_default().trim().to_string();
    validate_stash_message(&msg)?;
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked {
        args.push("-u");
    }
    if !msg.is_empty() {
        args.push("-m");
        args.push(&msg);
    }
    exec(&app, Path::new(&root), &args, None)?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: true,
    })
}

/// 应用储藏（保留条目）。冲突时保留 stash，把未合并文件结构化回错误。
#[tauri::command(async)]
pub async fn git_stash_apply(
    app: AppHandle,
    root: String,
    index: u32,
) -> Result<GitMutation, GitError> {
    let selector = stash_selector(index)?;
    let root_path = Path::new(&root);
    match exec(&app, root_path, &["stash", "apply", &selector], None) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(mut err) => {
            let conflicts = unmerged_paths(&app, root_path);
            if !conflicts.is_empty() {
                err.message = format!("应用储藏冲突：{}", conflicts.join("、"));
                if !err.stderr.is_empty() {
                    err.stderr.push('\n');
                }
                err.stderr.push_str(&format!("冲突文件：{}", conflicts.join("、")));
                err.conflicts = conflicts;
            }
            Err(err)
        }
    }
}

/// 应用并删除（`stash pop`）。冲突时 git 会保留 stash，UI 不应自行 drop。
#[tauri::command(async)]
pub async fn git_stash_pop(
    app: AppHandle,
    root: String,
    index: u32,
) -> Result<GitMutation, GitError> {
    let selector = stash_selector(index)?;
    let root_path = Path::new(&root);
    match exec(&app, root_path, &["stash", "pop", &selector], None) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(mut err) => {
            let conflicts = unmerged_paths(&app, root_path);
            if !conflicts.is_empty() {
                err.message = format!("弹出储藏冲突：{}", conflicts.join("、"));
                if !err.stderr.is_empty() {
                    err.stderr.push('\n');
                }
                err.stderr.push_str(&format!("冲突文件：{}", conflicts.join("、")));
                err.conflicts = conflicts;
            }
            Err(err)
        }
    }
}

#[tauri::command(async)]
pub async fn git_stash_drop(
    app: AppHandle,
    root: String,
    index: u32,
) -> Result<GitMutation, GitError> {
    let selector = stash_selector(index)?;
    exec(
        &app,
        Path::new(&root),
        &["stash", "drop", &selector],
        None,
    )?;
    Ok(GitMutation {
        root,
        paths: Vec::new(),
        mutating: false,
    })
}

/// 从储藏建分支（`git stash branch`）：切到新分支并应用，成功后 stash 条目消失。
#[tauri::command(async)]
pub async fn git_stash_branch(
    app: AppHandle,
    root: String,
    name: String,
    index: u32,
) -> Result<GitMutation, GitError> {
    validate_branch_name(&name)?;
    let selector = stash_selector(index)?;
    let root_path = Path::new(&root);
    exec(&app, root_path, &["check-ref-format", "--branch", &name], None)?;
    match exec(
        &app,
        root_path,
        &["stash", "branch", &name, &selector],
        None,
    ) {
        Ok(_) => Ok(GitMutation {
            root,
            paths: Vec::new(),
            mutating: true,
        }),
        Err(mut err) => {
            let conflicts = unmerged_paths(&app, root_path);
            if !conflicts.is_empty() {
                err.message = format!("从储藏建分支冲突：{}", conflicts.join("、"));
                if !err.stderr.is_empty() {
                    err.stderr.push('\n');
                }
                err.stderr.push_str(&format!("冲突文件：{}", conflicts.join("、")));
                err.conflicts = conflicts;
            }
            Err(err)
        }
    }
}

/// 储藏的变更文件（numstat 原文，懒加载）
#[tauri::command(async)]
pub async fn git_stash_show(
    app: AppHandle,
    root: String,
    index: u32,
) -> Result<GitStashFilesRaw, GitError> {
    let selector = stash_selector(index)?;
    let raw = exec(
        &app,
        Path::new(&root),
        &[
            "stash",
            "show",
            "--numstat",
            "-z",
            "--no-renames",
            &selector,
        ],
        None,
    )?;
    Ok(GitStashFilesRaw { root, index, raw })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stash_selector_formats_and_bounds_index() {
        assert_eq!(stash_selector(0).unwrap(), "stash@{0}");
        assert_eq!(stash_selector(42).unwrap(), "stash@{42}");
        assert!(stash_selector(1000).is_err());
    }

    #[test]
    fn stash_message_rejects_control_chars_and_overlong_text() {
        assert!(validate_stash_message("").is_ok());
        assert!(validate_stash_message("改了一半的公式").is_ok());
        assert!(validate_stash_message("a\nb").is_err());
        assert!(validate_stash_message("a\0b").is_err());
        let long = "字".repeat(501);
        assert!(validate_stash_message(&long).is_err());
    }
}
