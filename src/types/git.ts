// Git 客户端集成 · G0：与 Rust commands/git.rs 一一对应的协议类型（camelCase）。
// 解析后的视图模型由 modules/git/statusModel.ts 纯函数产出，不在这里塞 UI 状态。

/** git_detect 的结果；未安装 git 时以 available=false + error 返回，不抛异常 */
export interface GitDetect {
  available: boolean;
  /** "git version 2.47.0.windows.1" 原文 */
  version: string | null;
  /** 实际命中的可执行文件路径 */
  path: string | null;
  /** 未检测到时的引导文案 */
  error: string | null;
  /** E0：ok / missing / version-failed，显式原因（不靠文案猜） */
  reason: "ok" | "missing" | "version-failed";
  /** E2：windows / macos / linux / other，Rust 侧判定 */
  platform: "windows" | "macos" | "linux" | "other";
}

/** git_status：`git status --porcelain=v2 --branch -z` 原文（NUL 分隔记录） */
export interface GitStatusRaw {
  root: string;
  porcelain: string;
}

/** U1：`git diff --numstat -z [--cached] --no-renames` 原文（TAB 分隔，NUL 分隔记录） */
export interface GitNumstatRaw {
  root: string;
  /** true=暂存区（index vs HEAD），false=工作区（worktree vs index） */
  staged: boolean;
  /** `added\tdeleted\tpath\0` 连续记录；二进制为 `-\t-\tpath\0` */
  raw: string;
}

/** 改盘/暂存类命令的回执；mutating=true 时前端应发 git:mutated 触发外部重读 */
export interface GitMutation {
  root: string;
  paths: string[];
  mutating: boolean;
}

/** Rust 命令失败时 Tauri 抛出的结构化错误对象 */
export interface GitErrorPayload {
  message: string;
  command: string;
  exitCode: number | null;
  stderr: string;
  /** U2：未合并（冲突）路径；仅 revert / merge / rebase 失败时可能出现 */
  conflicts?: string[];
  /** U2：冲突所在操作，供 UI 选择中止入口 */
  operation?: string | null;
  /** U3：网络命令超时（180s 被杀），UI 给「检查网络/代理」文案 */
  timedOut?: boolean;
  /** E0："not-repo" = 项目尚未初始化（中性状态，不是错误） */
  kind?: string | null;
}

/** E2：git_install 回执；started=false 表示已降级为官网 + 复制命令引导 */
export interface GitInstallResult {
  started: boolean;
  url: string;
  command: string;
  note: string;
}

/** porcelain v2 单条变更记录（XY 两位状态码原样保留） */
export interface GitStatusEntry {
  path: string;
  /** 重命名/复制的原路径（仅 2 类记录） */
  oldPath: string | null;
  /** 索引状态字符（X） */
  index: string;
  /** 工作区状态字符（Y） */
  worktree: string;
  /** 是否 unmerged 冲突（XY 见 git 文档：DD/AU/UD/UA/DU/AA/UU） */
  conflict: boolean;
  /** 是否未跟踪（? 记录） */
  untracked: boolean;
}

/** 分支与 ahead/behind（来自 # branch.* 头行） */
export interface GitBranchInfo {
  branch: string | null;
  /** "HEAD detached at <sha>" 时为 true，branch 为短哈希或 null */
  detached: boolean;
  oid: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

/** 提交身份探测（git config --get user.name / user.email） */
export interface GitIdentity {
  name: string | null;
  email: string | null;
}

/** Git 工作台页面标识（V0 起合并为单一伪 buffer，图谱与各管理页共用一个 Tab） */
export type GitPage = "changes" | "graph" | "branches" | "remotes" | "stashes" | "history";

/**
 * 改盘动作类别。前 7 个是 G1–G3 已有命令发出的动作；
 * 其余为 U0 起预留的动作名（命令在 U2–U4 接通），前端据此决定刷新粒度：
 * 全量重读 / 按 paths 重读 / 只刷引用。
 */
export type GitMutationAction =
  | "stage"
  | "unstage"
  | "discard"
  | "commit"
  | "resolve"
  | "abort"
  | "checkout"
  | "branch"
  | "merge"
  | "rebase"
  | "revert"
  | "restore"
  | "fetch"
  | "pull"
  | "push"
  | "stash"
  /** U1：追加 .gitignore 建议行（工作区元数据变化，不触碰已有文本缓冲） */
  | "gitignore"
  /** U3：远程增删改（只动 refs/config，不碰工作区） */
  | "remote"
  /** E1：初始化仓库（只创建 .git，不改工作区文件） */
  | "init";

/** git:mutated 总线负载（改盘时前端走 externalReload / 项目树刷新） */
export interface GitMutatedPayload {
  root: string;
  action: GitMutationAction;
  mutating: boolean;
  paths: string[];
}

/** G3：git_branches 原文（`%(HEAD) %(refname:short)` 行分隔；解析在 branchModel.ts） */
export interface GitBranchesRaw {
  root: string;
  raw: string;
}

/** G4：git_refs 原文（`%(refname)` 行分隔，完整 ref；前端 refModel.ts 解析分类） */
export interface GitRefsRaw {
  root: string;
  raw: string;
}

/** G3：解析后的一个本地分支 */
export interface GitBranchItem {
  name: string;
  current: boolean;
  /** 名称是否为 detached HEAD 伪分支（不列入可切换项） */
  detached: boolean;
}

/** G2：git_log_page 原文（RS 分隔记录、NUL 分隔字段；解析见 modules/git/logModel.ts） */
export interface GitLogRaw {
  root: string;
  raw: string;
  hasMore: boolean;
}

/** 一条提交（Graph 行） */
export interface GitLogEntry {
  oid: string;
  /** 父提交 oid 列表（顺序敏感：第一个是第一父，决定 lane 复用） */
  parents: string[];
  author: string;
  /** Unix 秒 */
  timestamp: number;
  /** 原始装饰串（`HEAD -> refs/heads/main, tag: refs/tags/v1`），由 parseDecorations 拆分 */
  decorations: string;
  subject: string;
}

/** G2：git_show_commit 原文 */
export interface GitShowRaw {
  root: string;
  /** `<oid>\n<author>\n<email>\n<ts>\n<完整消息>` */
  meta: string;
  /** `added\tdeleted\tpath\0` 连续记录 */
  numstat: string;
}

/** commit 详情中的变更文件 */
export interface GitCommitFile {
  path: string;
  /** 二进制文件为 null */
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

/** commit 详情（logModel 解析产物） */
export interface GitCommitDetail {
  oid: string;
  author: string;
  email: string;
  timestamp: number;
  message: string;
  files: GitCommitFile[];
}

/** 装饰徽章（HEAD / 本地分支 / 远程分支 / 标签） */
export interface GitRefBadge {
  kind: "head" | "branch" | "remote" | "tag";
  name: string;
}

// ── U3：分支富列表 / 远程 / 同步预检 / 储藏 ─────────────────────

/** U3：git_branch_list 原文（for-each-ref；RS 记录、NUL 字段，解析在 branchListModel.ts） */
export interface GitBranchListRaw {
  root: string;
  raw: string;
}

/** U3：git_remotes 两段原文（`remote -v` + `refs/remotes` 的 symref；解析在 remoteModel.ts） */
export interface GitRemotesRaw {
  root: string;
  remotes: string;
  refs: string;
}

/** U3：同步预检（upstream / ahead / behind / incoming / outgoing 前 20 条） */
export interface GitSyncPreview {
  root: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** 与 git_log_page 同格式的 log 原文，前端 parseLog 解析 */
  incoming: string;
  outgoing: string;
  incomingTotal: number;
  outgoingTotal: number;
}

/** U3：git_stash_list 原文（%gd / %ct / %gs，解析在 stashModel.ts） */
export interface GitStashListRaw {
  root: string;
  raw: string;
}

/** U3：git_stash_show 的 numstat 原文 */
export interface GitStashFilesRaw {
  root: string;
  index: number;
  raw: string;
}

/** U3：git:net-log 推送到前端的一行网络日志 */
export interface NetLogPayload {
  /** 同一次网络操作的 id；前端丢弃过期行 */
  opId: string;
  line: string;
  stream: "stdout" | "stderr";
}

/** U4：git_blame_file 原文（`--line-porcelain`；解析在 blameModel.ts） */
export interface GitBlameRaw {
  root: string;
  path: string;
  /** 工作区文件字节数（文件已删除时为 0） */
  size: number;
  /** 超过 2 MiB 且未带 force → 未真正执行 blame，raw 为空 */
  tooLarge: boolean;
  raw: string;
}

/** U4：某一提交下的单文件内容（`git show <oid>:<path>` 解码后） */
export interface GitFileAtRaw {
  root: string;
  path: string;
  oid: string;
  /** 原始字节数 */
  size: number;
  /** 二进制（前 8 KiB 含 NUL），此时 content 为空 */
  binary: boolean;
  content: string;
}

/** 前端消费的完整状态快照 */
export interface GitStatusSnapshot extends GitBranchInfo {
  root: string;
  staged: GitStatusEntry[];
  changes: GitStatusEntry[];
  conflicts: GitStatusEntry[];
  untracked: GitStatusEntry[];
  clean: boolean;
}
