// Git 工作台 · U0 纯逻辑单测：仓库状态摘要 + 页面元数据 + 右栏 auto-follow 规则
// 运行：node --experimental-strip-types scripts/git-u0.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）
import {
  branchLabel,
  changeCounts,
  changeSummaryText,
  statusCode,
  syncLabel,
} from "../src/modules/git/workbench/repoSummary.ts";
import {
  GIT_PAGES,
  contextKeyOf,
  defaultContextTab,
  detailsPlaceholder,
  gitPageIcon,
  gitPageLabel,
  isGitPage,
} from "../src/modules/git/workbench/pageModel.ts";
import type { GitStatusEntry } from "../src/types/git.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}
function eq<T>(got: T, want: T, msg: string) {
  check(Object.is(got, want), `${msg}（得到 ${String(got)}，期望 ${String(want)}）`);
}

function entry(over: Partial<GitStatusEntry>): GitStatusEntry {
  return {
    path: "main.tex",
    oldPath: null,
    index: ".",
    worktree: ".",
    conflict: false,
    untracked: false,
    ...over,
  };
}

// ── statusCode ─────────────────────────────────────────────
console.log("\n[statusCode]");
eq(statusCode(entry({ untracked: true, index: "?", worktree: "?" })), "U", "未跟踪 → U");
eq(statusCode(entry({ conflict: true, index: "U", worktree: "U" })), "UU", "冲突 → XY 原样");
eq(statusCode(entry({ index: "M", worktree: "." })), "M", "仅索引改动取 X");
eq(statusCode(entry({ index: ".", worktree: "M" })), "M", "仅工作区改动取 Y");
eq(statusCode(entry({ index: "M", worktree: "M" })), "M", "两侧都改优先取 X");

// ── changeCounts / changeSummaryText ───────────────────────
console.log("\n[changeCounts]");
const snapshot = {
  staged: [entry({ path: "a.tex", index: "M" })],
  changes: [entry({ path: "b.tex", worktree: "M" }), entry({ path: "c.tex", worktree: "M" })],
  conflicts: [entry({ path: "d.tex", conflict: true, index: "U", worktree: "U" })],
  untracked: [entry({ path: "e.tex", untracked: true })],
};
const counts = changeCounts(snapshot);
eq(counts.staged, 1, "已暂存计数");
eq(counts.changes, 2, "未暂存计数");
eq(counts.conflicts, 1, "冲突计数");
eq(counts.untracked, 1, "未跟踪计数");
eq(counts.total, 5, "总数 = 四组之和");
eq(changeCounts(null).total, 0, "空快照总数 0");
eq(changeSummaryText(counts), "冲突 1 · 已暂存 1 · 未暂存 2 · 未跟踪 1", "摘要文案按固定顺序");
eq(changeSummaryText(changeCounts(null)), "工作区干净，没有待提交的变更", "干净文案");

// ── branchLabel / syncLabel ────────────────────────────────
console.log("\n[branchLabel / syncLabel]");
eq(branchLabel({ branch: "main", detached: false, oid: "abc1234def" }), "main", "普通分支显示分支名");
eq(branchLabel({ branch: null, detached: true, oid: "abc1234def" }), "HEAD@abc1234", "detached 显示短哈希");
eq(branchLabel({ branch: null, detached: true, oid: null }), "分离 HEAD", "detached 无 oid 兜底");
eq(branchLabel({ branch: null, detached: false, oid: null }), "未知分支", "无分支无 detached 兜底");

eq(syncLabel({ detached: true, upstream: "origin/main", ahead: 1, behind: 2 }), "分离 HEAD", "detached 优先");
eq(syncLabel({ detached: false, upstream: null, ahead: 0, behind: 0 }), "未设置上游", "无上游");
eq(syncLabel({ detached: false, upstream: "origin/main", ahead: 0, behind: 0 }), "已同步", "无差异");
eq(syncLabel({ detached: false, upstream: "origin/main", ahead: 2, behind: 1 }), "↑2 ↓1", "有差异");

// ── 页面元数据 ─────────────────────────────────────────────
console.log("\n[pageModel]");
eq(GIT_PAGES.length, 6, "六个页面（V0 起图谱并入工作台）");
check(GIT_PAGES.every((p) => isGitPage(p)), "GIT_PAGES 全部通过 isGitPage");
check(isGitPage("graph") && !isGitPage("nope") && !isGitPage(null) && !isGitPage(1), "非法页面名被拒绝");
eq(gitPageLabel("changes"), "更改", "changes 标题");
eq(gitPageLabel("graph"), "图谱", "graph 标题");
eq(gitPageLabel("history"), "历史", "history 标题");
eq(gitPageIcon("changes"), "file-text", "changes 图标");
eq(gitPageIcon("remotes"), "cloud", "remotes 图标（U0 新增符号）");
eq(gitPageIcon("stashes"), "archive", "stashes 图标（U0 新增符号）");
eq(gitPageIcon("history"), "history", "history 图标（U0 新增符号）");

// ── 右栏 auto-follow ───────────────────────────────────────
console.log("\n[defaultContextTab]");
eq(defaultContextTab("text"), "pdf", "源码编辑器 → PDF");
eq(defaultContextTab("diff"), "pdf", "差异审阅 → PDF");
eq(defaultContextTab("git-workbench", "graph"), "details", "图谱 → 详情");
eq(defaultContextTab("git-workbench", "changes"), "pdf", "更改 → 审阅");
eq(defaultContextTab("git-workbench", "branches"), "details", "分支页 → 详情");
eq(defaultContextTab("git-workbench", "remotes"), "details", "远程页 → 详情");
eq(defaultContextTab("git-workbench", "stashes"), "details", "储藏页 → 详情");
eq(defaultContextTab("git-workbench", "history"), "details", "历史页 → 详情");
eq(defaultContextTab(null), "pdf", "无缓冲 → PDF");

eq(contextKeyOf("git-workbench", "changes"), "git-workbench:changes", "页面 key = kind:page");
eq(contextKeyOf("git-workbench"), "git-workbench:", "无 page 时 key 尾部为空");
eq(contextKeyOf(null), "none:", "无缓冲 key");
check(
  contextKeyOf("git-workbench", "changes") !== contextKeyOf("git-workbench", "branches"),
  "换页必须换 key",
);

console.log("\n[detailsPlaceholder]");
const graph = detailsPlaceholder("git-workbench", "graph");
eq(graph.title, "提交详情", "图谱详情标题");
eq(graph.note, null, "提交详情已接通，不再标注切片");
const branches = detailsPlaceholder("git-workbench", "branches");
eq(branches.title, "分支详情", "分支详情标题");
// 分支/远程/储藏/历史详情均已接通（各自组件内含空态）→ note 为 null
eq(branches.note, null, "分支详情已接通，不再标注切片");
eq(detailsPlaceholder("git-workbench", "remotes").note, null, "远程详情已接通");
eq(detailsPlaceholder("git-workbench", "stashes").note, null, "储藏详情已接通");
eq(detailsPlaceholder("git-workbench", "history").note, null, "历史详情已接通");
eq(detailsPlaceholder("text").note, null, "已接通页面不标注切片");

console.log(`\n${total - failures}/${total} 通过`);
if (failures > 0) {
  console.error(`✗ ${failures} 项失败`);
  process.exit(1);
}
