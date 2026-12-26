// Tauri 命令模块集合 —— 按域拆分（后续：compile / template / project / fsdoc / symbols / config）
// 资源管理器 · 外部文件互操作：系统剪贴板文件列表读写（Windows CF_HDROP）
pub mod chat;
pub mod clipboard_fs;
pub mod compile;
pub mod config;
pub mod placeholders;
pub mod core;
// 资源管理器 · 外部文件互操作：从项目树拖出到系统（Windows OLE 拖放源）
pub mod drag_out;
pub mod envsetup;
pub mod fsdoc;
// Git 客户端集成 · G0：git CLI 命令层（porcelain v2 / 参数数组 / stdin message）
pub mod git;
// E2：Git 安装引导（winget / xcode-select / 全平台降级 + 逐行安装日志）
pub mod git_bootstrap;
// D2：diff 精算内容层（双向物化 + 内容寻址缓存 + 独立编译通道）
pub mod git_diff;
// U3：远程网络命令（exec_net + fetch/pull/push/远程管理）
pub mod git_sync;
// U3：储藏命令
pub mod git_stash;
// U4：文件历史 / Blame / 历史版本读取与恢复
pub mod git_history;
// H：平台账号登录（OAuth + 系统钥匙串）与远程建仓
pub mod git_hosting;
pub mod image;
// M2 · 图片插入 TikZ · P2：暂存图 manifest / 转正 / 安静清理
pub mod image_staging;
pub mod logparse;
// macOS 原生菜单栏（M-macos-menu）：模块内全部代码 cfg(target_os="macos") 隔离
#[cfg(target_os = "macos")]
pub mod native_menu;
pub mod perl;
pub mod project_mgmt;
pub mod project;
pub mod snippets;
pub mod synctex;
pub mod template;
pub mod terminal;
// N4 · 主题包导入通道（用户主题包静态校验 + zip slip 防护）
pub mod theme;
pub mod tikz_export;
// M2 · 绘图模块：项目内 TikZ 来源扫描（v1：.tikz / .tex / .ltx）
pub mod tikz_source;
pub mod updater;
pub mod watch;
// Zotero 联动 · P0：本地 API 只读客户端 / 能力探测；P1：同步 HTTP / 受管 .bib 写盘
pub mod zotero;
// Zotero 联动 · P1：受管 .bib 多路径 watcher
pub mod zotero_watch;
