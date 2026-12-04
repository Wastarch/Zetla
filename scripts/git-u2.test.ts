// Git 工作台 · U2 纯逻辑单测：Graph 搜索 / 引用树 / 键盘 / 提交动作可用性 / 文案
// 运行：node --experimental-strip-types scripts/git-u2.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）
import {
  branchFromCommitHint,
  commitActionsAvailable,
  conflictHint,
  groupRefsForRail,
  moveSelection,
  parentLabels,
  relativeTime,
  revertConfirm,
  searchLoadedCommits,
} from "../src/modules/git/workbench/commitActionModel.ts";
import type { GitCommitDetail, GitLogEntry } from "../src/types/git.ts";
import type { GitRefItem } from "../src/modules/git/refModel.ts";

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
function deepEq(got: unknown, want: unknown, msg: string) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(a === b, `${msg}（得到 ${a}，期望 ${b}）`);
}

const oid = "0123456789abcdef0123456789abcdef01234567";
const log = (over: Partial<GitLogEntry> = {}): GitLogEntry => ({
  oid,
  parents: [oid],
  author: "Alice",
  timestamp: 1700000000,
  decorations: "",
  subject: "fix: 修复编译",
  ...over,
});
const entries: GitLogEntry[] = [
  log(),
  log({ oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", subject: "docs: 更新说明", author: "Bob" }),
  log({ oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", subject: "fix: 修复路径", author: "Carol" }),
];
const detail: GitCommitDetail = {
  oid,
  author: "Alice",
  email: "alice@example.com",
  timestamp: 1700000000,
  message: "fix: 修复编译\n\n正文第二行",
  files: [
    { path: "main.tex", added: 3, deleted: 1, binary: false },
    { path: "fig/a.png", added: null, deleted: null, binary: true },
  ],
};

console.log("U2 · Graph 搜索（仅已加载页）");
const emptyQuery = searchLoadedCommits(entries, "  ");
eq(emptyQuery.active, false, "空白查询不算过滤");
eq(emptyQuery.total, 3, "总数=已加载条数");
eq(emptyQuery.entries.length, 3, "空白查询返回全部已加载条目");
const bySubject = searchLoadedCommits(entries, "FIX");
eq(bySubject.entries.length, 2, "subject 大小写不敏感");
eq(bySubject.total, 3, "提示用加载总数而非命中数");
eq(searchLoadedCommits(entries, "bob").entries.length, 1, "按作者命中");
eq(searchLoadedCommits(entries, "aaaaaaa").entries.length, 1, "按短哈希命中");
eq(searchLoadedCommits(entries, oid).entries.length, 1, "按完整哈希命中");
eq(searchLoadedCommits(entries, "不存在").entries.length, 0, "无命中返回空数组");
check(searchLoadedCommits(entries, "fix").entries !== entries, "过滤不修改原数组");

console.log("U2 · 左 rail 引用树");
const refs: GitRefItem[] = [
  { kind: "tag", full: "refs/tags/v2", name: "v2" },
  { kind: "remote", full: "refs/remotes/origin/main", name: "origin/main" },
  { kind: "branch", full: "refs/heads/main", name: "main" },
  { kind: "branch", full: "refs/heads/dev", name: "dev" },
  { kind: "tag", full: "refs/tags/v1", name: "v1" },
];
const groups = groupRefsForRail(refs, true);
deepEq(groups.map((g) => g.key), ["branch", "tag", "remote"], "分组顺序：本地→标签→远程");
deepEq(groups[0]!.items.map((r) => r.name), ["dev", "main"], "组内按名称排序");
eq(groupRefsForRail(refs, false).length, 2, "关远程开关后不出现远程组");
deepEq(groupRefsForRail([], true).map((g) => g.items.length), [0, 0, 0], "空引用仍有空组");

console.log("U2 · 键盘与可用性");
eq(moveSelection(-1, 1, 3), 0, "未选中时向下到第一条");
eq(moveSelection(-1, -1, 3), -1, "未选中时向上仍为未选中");
eq(moveSelection(1, 1, 3), 2, "向下移动");
eq(moveSelection(2, 1, 3), 2, "底部钳住不回绕");
eq(moveSelection(0, -1, 3), 0, "顶部钳住不回绕");
eq(moveSelection(0, 1, 0), -1, "空列表返回 -1");

const avail = commitActionsAvailable(detail, false);
eq(avail.sourceDiff, true, "有文件时可看源码 Diff");
eq(avail.pdfDiff, true, "U2b：提交里有 main.tex 时可看 PDF Diff");
eq(avail.branch, true, "可从提交建分支");
eq(avail.revert, true, "可 Revert");
eq(commitActionsAvailable({ ...detail, files: [] }, false).sourceDiff, false, "无文件变更时禁用源码 Diff");
eq(
  commitActionsAvailable(
    { ...detail, files: [{ path: "refs.bib", added: 1, deleted: 0, binary: false }] },
    false,
  ).pdfDiff,
  false,
  "没有 TeX 文件时 PDF Diff 置灰（不放假入口）",
);
const busy = commitActionsAvailable(detail, true);
eq(busy.branch, false, "忙碌态禁用建分支");
eq(busy.copyOid, false, "忙碌态禁用复制哈希");
eq(commitActionsAvailable(null, false).revert, false, "未选中提交时禁用 Revert");

console.log("U2 · 文案与时间");
const now = 1700000000000;
eq(relativeTime(1700000000 - 30, now), "刚刚", "1 分钟内");
eq(relativeTime(1700000000 - 3600, now), "1 小时前", "小时档");
eq(relativeTime(1700000000 - 2 * 86400, now), "2 天前", "天档");
const confirm = revertConfirm(oid, "修复编译");
check(confirm.title.includes("撤销") && confirm.message.includes("0123456"), "确认文案含短哈希");
check(confirm.message.includes("工作区必须干净"), "确认文案说明前置条件");
eq(confirm.okLabel, "撤销提交", "确认按钮文案");
check(branchFromCommitHint(oid, "修复编译").includes("0123456"), "建分支提示含起点短哈希");
check(branchFromCommitHint(oid, "x".repeat(80)).includes("…"), "长标题截断");
deepEq(parentLabels([]), ["根提交（无父提交）"], "根提交显示说明");
deepEq(parentLabels([oid, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]), ["0123456", "bbbbbbb"], "多父提交短哈希");

console.log("U2 · 冲突错误文案");
eq(conflictHint({ conflicts: ["main.tex", "fig/a.png"], stderr: "boom" }), "冲突文件：main.tex、fig/a.png", "优先结构化冲突路径");
eq(conflictHint({ stderr: "error: first line\nsecond" }), "error: first line", "无冲突时取 stderr 首行");
eq(conflictHint({ message: "失败" }), "失败", "再退回 message");
eq(conflictHint(null), "操作失败", "空错误兜底");
eq(conflictHint({ conflicts: [] }), "操作失败", "空冲突数组不当文案");

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}: ${total - failures}/${total}`);
if (failures > 0) process.exit(1);
