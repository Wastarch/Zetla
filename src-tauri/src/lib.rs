// LaTeX 工作台 · Rust 内核入口
// 职责：编译引擎 / 模板引擎 / 项目管理 / 文件IO / 事件分发（见 docs/开发文档.md §3）
mod commands;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // M1-13：清掉上次残留的临时安装包
    commands::updater::cleanup_update_temp();

    tauri::Builder::default()
        .manage(commands::chat::ChatState::default())
        .plugin(tauri_plugin_opener::init())
        // M0-4：文件对话框（打开 .tex / 选项目文件夹）
        .plugin(tauri_plugin_dialog::init())
        // M0-9：编译任务状态（单并发 + 取消句柄）
        .manage(std::sync::Arc::new(
            commands::compile::CompileState::default(),
        ))
        // M0-15b：TeX 自动安装状态（单并发 + 取消句柄）
        .manage(std::sync::Arc::new(
            commands::envsetup::TexInstallState::default(),
        ))
        // M0-9a：项目目录监听（资源树自动刷新）
        .manage(std::sync::Arc::new(commands::watch::WatchState::default()))
        // Zotero 联动 · P1：受管 .bib 多路径监听（与项目树 watcher 相互独立）
        .manage(std::sync::Arc::new(
            commands::zotero_watch::ZoteroWatchState::default(),
        ))
        // M1-4：SyncTeX 索引缓存（正/反向跳转查询）
        .manage(std::sync::Arc::new(
            commands::synctex::SyncTexState::default(),
        ))
        // 日志面板内置终端（feat/terminal）：PTY 会话表
        .manage(std::sync::Arc::new(
            commands::terminal::TerminalState::default(),
        ))
        // M1-41：手动清理构建产物的预览快照表（token → 待删清单）
        .manage(std::sync::Arc::new(commands::fsdoc::CleanState::default()))
        // D2：diff 精算编译状态（每 session/side 一条独立任务位 + 全局串行队列）
        .manage(std::sync::Arc::new(
            commands::git_diff::DiffCompileState::default(),
        ))
    // M-macos-menu：macOS 原生菜单栏（中文菜单镜像自绘菜单，事件桥到前端 menuActions）
    .setup(|_app| {
        // 语句级 #[cfg]（稳定）；非 macOS 平台此语句整体不编译，
        // 故参数用下划线前缀，避免 Windows/Linux 下 unused_variables 警告。
        #[cfg(target_os = "macos")]
        commands::native_menu::install(_app.handle())?;
        Ok(())
    })
    .invoke_handler(tauri::generate_handler![
            // 基础设施（M0-1）
            commands::core::ping,
            commands::chat::list_chat_agents,
            commands::chat::ask_chat,
            commands::chat::stop_chat,
            // 应用配置/偏好设置（M0-14a）
            commands::config::load_app_config,
            commands::config::save_app_config,
            commands::config::get_app_config_path,
            // N4 · 主题包导入通道（用户主题扫描 / 导入 / 移除）
            commands::theme::list_user_themes,
            commands::theme::import_theme,
            commands::theme::remove_theme,
            // 持久层（M0-2）
            commands::fsdoc::read_file,
            commands::fsdoc::write_file,
            commands::fsdoc::revert_file,
            // M1-9：清理 LaTeX 辅助文件（仅自动清理路径使用，PDF 受保护）
            commands::fsdoc::clean_aux,
            // M1-41：菜单手动清理 —— 预览 + 按 token 清除全部编译产物
            commands::fsdoc::preview_build_outputs,
            commands::fsdoc::clean_build_outputs,
            // 编译引擎（M0-3a）
            commands::compile::detect_tex_distribution,
            // TeX 自动安装（M0-15b/c）
            commands::envsetup::install_tex,
            commands::envsetup::cancel_tex_install,
            commands::envsetup::switch_tex_mirror,
            commands::envsetup::get_default_tex_install_dir,
            commands::envsetup::adopt_tex_install,
            // 多遍编译（M0-9）
            commands::compile::compile_project,
            commands::compile::cancel_compile,
            // M2 · 绘图模块 F1-6：XeLaTeX 只编译 TikZ 片段（精确预览内核）
            commands::tikz_export::tikz_preview,
            // M2 · 绘图模块 F5-1：把片段编译后导出 PNG / SVG / PDF 并落盘（复用同一内核）
            commands::tikz_export::tikz_export,
            // M2 · 绘图模块：扫描项目内已有 TikZ 来源（.tikz / .tex / .ltx）
            commands::tikz_source::scan_tikz_sources,
            // M2 · 绘图模块：解析用户从项目外手动导入的单个 TikZ 文件
            commands::tikz_source::parse_tikz_file,
            // M2：编译流程（Recipe）枚举（设置页展示 / 选择）
            commands::compile::list_recipes,
            // 日志解析（M0-11）
            commands::logparse::parse_tex_log,
            // SyncTeX 双向跳转（M1-4）
            commands::synctex::synctex_view,
            commands::synctex::synctex_edit,
            commands::synctex::synctex_batch_view,
            // 模板引擎（M0-7）
            commands::template::list_templates,
            commands::template::get_template,
            commands::template::create_project,
            // M1-15e：模板库管理（导入 / 删除）
            commands::template::import_template,
            commands::template::delete_template,
            // M1-16：根据项目制作模板（分析 / 制作）
            commands::template::analyze_project,
            commands::template::make_template,
            // 项目管理（M0-6）
            commands::project::initialize_workspace,
            commands::project::workspace_folders,
            commands::project::scan_project,
            // M1-39：构建产物列表（资源管理器底部折叠面板）
            commands::project::list_build_artifacts,
            commands::project::create_entry,
            commands::project::remove_entry,
            commands::project::rename_entry,
            commands::project::copy_entry,
            // 资源管理器 · 系统剪贴板互操作（外部文件复制/剪切后粘贴进树、树内复制后可粘到资源管理器）
            commands::clipboard_fs::read_clipboard_files,
            commands::clipboard_fs::write_clipboard_files,
            // 资源管理器 · 从项目树拖出到系统（OLE 拖放源，结束后推 drag_out_done）
            commands::drag_out::start_drag_out,
            // R5 图片目录设置（M1-7）
            commands::project::save_project_config,
            // M1-15c：项目配置读写（可视化设置面板）
            commands::project::get_project_config,
            commands::project::update_project_config,
            // M1-15d：项目生命周期（重命名 / 删除 / 导出 zip）
            commands::project::rename_project,
            commands::project::delete_project,
            commands::project::export_project,
            // M1-15a：项目注册表（最近/置顶/归档）
            commands::project_mgmt::register_recent_project,
            commands::project_mgmt::list_recent_projects,
            commands::project_mgmt::recent_workspace_manifests,
            commands::project_mgmt::pin_project,
            commands::project_mgmt::archive_project,
            // M2-5a：用户自定义快捷输入片段（独立 snippets.json）
            commands::snippets::load_user_snippets,
            commands::snippets::save_user_snippets,
            // R5 拖拽图片导入（M1-7）
            commands::image::import_image,
            commands::image::import_image_from_path,
            commands::image::image_exists,
            // M2 · 图片插入 TikZ · P2：暂存图登记 / 转正 / 安静清理 / 启动扫描
            commands::image_staging::stage_image,
            commands::image_staging::list_staged_images,
            commands::image_staging::promote_staged_images,
            commands::image_staging::discard_staged_images,
            commands::image_staging::sweep_staged_images,
            // 项目目录监听（M0-9a）
            commands::watch::watch_project,
            commands::watch::unwatch_project,
            // Zotero 联动 · P0：连接自检 / BBT 探测（只读，全部请求从 Rust 发出）
            commands::zotero::zotero_health,
            commands::zotero::zotero_probe_bbt,
            // Zotero 联动 · P1：自动同步（只读 HTTP / 受管 .bib 写盘 / 绑定与映射缓存 / 多路径监听）
            commands::zotero::zotero_fetch_collections,
            commands::zotero::zotero_fetch_items,
            commands::zotero::zotero_fetch_bbt_export,
            commands::zotero::zotero_read_bib,
            commands::zotero::zotero_write_bib,
            commands::zotero::zotero_get_bindings,
            commands::zotero::zotero_set_bindings,
            commands::zotero::zotero_get_bib_format,
            commands::zotero::zotero_set_bib_format,
            commands::zotero::zotero_load_map,
            commands::zotero::zotero_save_map,
            commands::zotero_watch::zotero_watch_bibs,
            commands::zotero_watch::zotero_unwatch_bibs,
            // Zotero 联动 · P2：Citation Picker 全库搜索（只读、分页、显式 limit）
            commands::zotero::zotero_search,
            // Zotero 联动 · P3-1b：打开目标下拉所需的附件清单（只读 /children）
            commands::zotero::zotero_fetch_children,
            // Zotero 联动 · P3-2：附件本地路径（只读 /file/view/url → file:// 转路径）
            commands::zotero::zotero_attachment_path,
            // Zotero 联动 · P3-3：CSL 格式化引文（只读 include=bib,citation）
            commands::zotero::zotero_citation,
            // Zotero 联动 · P3-6：回收站清单（只读；判定映射条目是否已被删除）
            commands::zotero::zotero_trash_items,
            // Zotero 联动 · P4：单条题录（只读）+ on-demand 幂等追加受管 .bib
            commands::zotero::zotero_fetch_item,
            commands::zotero::zotero_append_entries,
            // Zotero 联动 · P5：主窗口当前选中目标 + 分类树（connector 端点，只读）
            commands::zotero::zotero_selected_collection,
            // M1-13：自动更新（自下载安装包 + 拉起安装向导）
            // U1：清单协议 v2 —— 由 Rust 判定本机平台与能否自更新
            commands::updater::update_env_info,
            commands::updater::download_app_update,
            commands::updater::fetch_latest_json,
            commands::updater::apply_update_and_exit,
            // U4：deb/rpm 引导 —— 交给系统安装器打开已下载的包（不提权、不退出）
            commands::updater::open_downloaded_package,
            // Git 客户端集成 · G0：能力探测 / porcelain v2 状态 / 暂存 / 丢弃 / 提交
            commands::git::git_detect,
            commands::git::git_repository_root,
            commands::git::git_status,
            commands::git::git_numstat,
            commands::git::git_gitignore_append,
            commands::git::git_stage,
            commands::git::git_unstage,
            commands::git::git_discard,
            commands::git::git_commit,
            // E1：初始化仓库（仅创建 .git，不改工作区、不建提交）
            commands::git::git_init,
            // E2：按平台拉起 Git 安装器（日志走 git:install-log）
            commands::git_bootstrap::git_install,
            // G1：单文件 diff / 提交身份探测 / 中止合并
            commands::git::git_diff_file,
            commands::git::git_identity,
            commands::git::git_abort_merge,
            // G2：Git Graph 提交历史 / 详情 / 提交视角 diff
            commands::git::git_log_page,
            commands::git::git_show_commit,
            commands::git::git_diff_commit,
            // Git 客户端集成 · G3：分支列表 / checkout / 新建分支
            commands::git::git_branches,
            commands::git::git_checkout_ref,
            commands::git::git_branch_create,
            // U2：从指定提交建分支（不切换）/ Revert（冲突结构化回执）
            commands::git::git_branch_create_at,
            commands::git::git_revert,
            // U3：分支富列表 / 重命名 / 删除 / 合并 / 变基 / 中止操作
            commands::git::git_branch_list,
            commands::git::git_branch_rename,
            commands::git::git_branch_delete,
            commands::git::git_branch_merge,
            commands::git::git_branch_rebase,
            commands::git::git_abort_operation,
            // U3：远程管理与网络命令（exec_net；只允许 --force-with-lease）
            commands::git_sync::git_remotes,
            commands::git_sync::git_remote_add,
            commands::git_sync::git_remote_set_url,
            commands::git_sync::git_remote_remove,
            commands::git_sync::git_fetch,
            commands::git_sync::git_pull,
            commands::git_sync::git_push,
            commands::git_sync::git_sync_preview,
            // U3：储藏
            commands::git_stash::git_stash_list,
            commands::git_stash::git_stash_push,
            commands::git_stash::git_stash_apply,
            commands::git_stash::git_stash_pop,
            commands::git_stash::git_stash_drop,
            commands::git_stash::git_stash_branch,
            commands::git_stash::git_stash_show,
            // U4：文件历史 / Blame / 历史版本
            commands::git_history::git_log_file,
            commands::git_history::git_blame_file,
            commands::git_history::git_show_file_at,
            commands::git_history::git_restore_path_at,
            // H：平台账号登录（GitHub Device Flow / GitLab PKCE / Gitee 授权码）与远程建仓
            commands::git_hosting::git_hosting_providers,
            commands::git_hosting::git_hosting_credentials,
            commands::git_hosting::git_hosting_set_credentials,
            commands::git_hosting::git_hosting_cancel_login,
            commands::git_hosting::git_hosting_open_url,
            commands::git_hosting::git_hosting_login_begin,
            commands::git_hosting::git_hosting_login_poll,
            commands::git_hosting::git_hosting_account,
            commands::git_hosting::git_hosting_logout,
            commands::git_hosting::git_hosting_list_owners,
            commands::git_hosting::git_hosting_create_repo,
            // G4：Graph 按任意引用（本地/远程/标签）过滤
            commands::git::git_refs,
            // D0：Diff 审阅 · 结构化 hunk（@@ 头 + 两侧全文，行号组装在前端）
            commands::git::git_diff_hunks,
            // D5：hunk 级暂存 / 还原 + AI 落盘协议占位（恒拒）
            commands::git::git_stage_hunk,
            commands::git::git_restore_hunk,
            commands::git::review_action,
            // D2：diff 精算内容层（两侧物化 / 独立编译通道 / 会话清理）
            commands::git_diff::git_materialize,
            commands::git_diff::diff_compile,
            commands::git_diff::cancel_diff_compile,
            commands::git_diff::diff_review_cleanup,
            // 日志面板内置终端（feat/terminal）
            commands::terminal::terminal_create,
            commands::terminal::terminal_write,
            commands::terminal::terminal_resize,
            commands::terminal::terminal_kill,
            // M0-2+ 逐步注册：
            // list_templates, get_template, create_project, import_template,
            // scan_project, read_file, write_file, revert_file
            // — clean_aux（自动清理）与 preview/clean_build_outputs（M1-41 手动清理）均已注册
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
