// Git 工作台 · U1 纯逻辑单测：分类 / 过滤 / numstat / 提交草稿 / 构建产物建议
// 运行：node --experimental-strip-types scripts/git-u1.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）
import {
  CHANGE_STATUS_LABEL,
  DEFAULT_CHANGE_FILTER,
  FILE_KIND_LABEL,
  classifyFile,
  commitDraft,
  commitSummaryText,
  filterActive,
  filterGroups,
  formatNumstat,
  gitignoreSuggestions,
  isBuildArtifact,
  middleEllipsis,
  normalizeFilter,
  numstatFor,
  numstatMaps,
  parseNumstat,
  renameLabel,
  stagedNumstatSum,
  subjectTooLong,
  sumNumstat,
  unstagedWarning,
} from "../src/modules/git/workbench/changesModel.ts";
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
function deepEq(got: unknown, want: unknown, msg: string) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(a === b, `${msg}（得到 ${a}，期望 ${b}）`);
}

function entry(path: string, over: Partial<GitStatusEntry> = {}): GitStatusEntry {
  return {
    path,
    oldPath: null,
    index: ".",
    worktree: "M",
    conflict: false,
    untracked: false,
    ...over,
  };
}

// ── 分类 / 构建产物 ───────────────────────────────────────────
console.log("\n[classifyFile / isBuildArtifact]");
eq(classifyFile("src/main.tex"), "latex", ".tex → LaTeX");
eq(classifyFile("style/cls.sty"), "latex", ".sty → LaTeX");
eq(classifyFile("refs.bib"), "bib", ".bib → BibTeX");
eq(classifyFile("fig/a.png"), "assets", ".png → 图片与绘图");
eq(classifyFile("fig/draw.tikz"), "assets", ".tikz → 图片与绘图");
eq(classifyFile("build/main.pdf"), "build", "build/** → 构建产物（优先于图片）");
eq(classifyFile("main.aux"), "build", ".aux → 构建产物");
eq(classifyFile("main.synctex.gz"), "build", ".synctex.gz → 构建产物");
eq(classifyFile(".gitignore"), "config", ".gitignore → 配置");
eq(classifyFile("tsconfig.json"), "config", ".json → 配置");
eq(classifyFile("notes.md"), "other", ".md → 其他");
eq(classifyFile("src\\sub\\main.TEX"), "latex", "反斜杠路径 + 大写扩展名也能分类");
eq(isBuildArtifact("build"), true, "build 目录本身");
eq(isBuildArtifact("./build/a.pdf"), true, "./ 前缀归一化");
eq(isBuildArtifact("main.log"), true, ".log");
eq(isBuildArtifact("main.fdb_latexmk"), true, ".fdb_latexmk");
eq(isBuildArtifact("main.tex"), false, "源码不是构建产物");
deepEq(
  gitignoreSuggestions([
    "build/main.pdf",
    "build/x",
    "main.aux",
    "chapter.log",
    "main.synctex.gz",
    "main.tex",
    "notes.md",
  ]),
  ["build/", "*.aux", "*.log", "*.synctex.gz"],
  "建议行去重排序且只含白名单规则",
);

// ── 过滤 ──────────────────────────────────────────────────────
console.log("\n[normalizeFilter / filterGroups]");
deepEq(normalizeFilter(null), DEFAULT_CHANGE_FILTER, "null → 默认过滤");
deepEq(
  normalizeFilter({ query: "x".repeat(500), kind: "evil", status: "../" }),
  { query: "x".repeat(300), kind: "all", status: "all" },
  "脏值收敛：查询截断 + 枚举白名单",
);
deepEq(
  normalizeFilter({ query: " main ", kind: "latex", status: "untracked" }),
  { query: " main ", kind: "latex", status: "untracked" },
  "合法值保留（查询不做 trim，交给过滤时处理）",
);
eq(filterActive(DEFAULT_CHANGE_FILTER), false, "默认过滤未激活");
eq(filterActive({ query: "   ", kind: "all", status: "staged" }), true, "状态过滤算激活");
eq(FILE_KIND_LABEL.latex, "LaTeX", "类型下拉文案");
eq(CHANGE_STATUS_LABEL.untracked, "仅未跟踪", "「仅未跟踪」口径");

const snapshot = {
  staged: [entry("main.tex", { index: "M", worktree: "." }), entry("refs.bib", { index: "A", worktree: "." })],
  changes: [entry("chapter.tex"), entry("fig/a.png")],
  conflicts: [entry("conflict.tex", { index: "U", worktree: "U", conflict: true })],
  untracked: [entry("build/main.pdf", { index: "?", worktree: "?", untracked: true }), entry("notes.md", { index: "?", worktree: "?", untracked: true })],
};
deepEq(
  filterGroups(snapshot, { query: "", kind: "latex", status: "all" }),
  {
    staged: [snapshot.staged[0]],
    changes: [snapshot.changes[0]],
    conflicts: [snapshot.conflicts[0]],
    untracked: [],
  },
  "LaTeX 过滤只剩 .tex（含冲突组）",
);
deepEq(
  filterGroups(snapshot, { query: "MAIN", kind: "all", status: "all" }),
  { staged: [snapshot.staged[0]], changes: [], conflicts: [], untracked: [snapshot.untracked[0]] },
  "路径搜索大小写不敏感（build/main.pdf 也命中 main）",
);
deepEq(
  filterGroups(snapshot, { query: "", kind: "all", status: "untracked" }),
  { staged: [], changes: [], conflicts: [], untracked: snapshot.untracked },
  "仅未跟踪 → 只留未跟踪组",
);
deepEq(
  filterGroups(snapshot, { query: "", kind: "build", status: "all" }),
  { staged: [], changes: [], conflicts: [], untracked: [snapshot.untracked[0]] },
  "构建产物过滤只留 build/**",
);
const renamed = entry("new.tex", { oldPath: "old.tex", index: "R", worktree: "." });
eq(
  filterGroups({ ...snapshot, staged: [renamed] }, { query: "old.tex", kind: "all", status: "all" }).staged.length,
  1,
  "搜索命中重命名前的路径",
);
eq(renameLabel(renamed), "new.tex ← old.tex", "重命名展示 new ← old");
eq(middleEllipsis("a".repeat(60), 20).length, 20, "中间省略后长度恰为上限");
eq(middleEllipsis("short/path.tex", 40), "short/path.tex", "短路径不省略");

// ── numstat ───────────────────────────────────────────────────
console.log("\n[parseNumstat / numstatFor / sumNumstat]");
const stagedRaw = "12\t3\tmain.tex\u0000-\t-\tfig/a.png\u00004\t0\trefs.bib\u0000";
const worktreeRaw = "1\t2\tmain.tex\0";
const maps = numstatMaps(stagedRaw, worktreeRaw);
deepEq(parseNumstat("-\t-\tmain.tex\0"), [{ path: "main.tex", added: null, deleted: null, binary: true }], "二进制 -/- 解析");
eq(parseNumstat("bad-record\0").length, 0, "残缺记录跳过");
deepEq(numstatFor(maps, entry("main.tex"), true), { added: 12, deleted: 3, binary: false }, "暂存侧统计");
deepEq(numstatFor(maps, entry("main.tex"), false), { added: 1, deleted: 2, binary: false }, "工作区侧统计");
deepEq(numstatFor(maps, entry("fig/a.png"), true), { added: null, deleted: null, binary: true }, "二进制记录");
eq(numstatFor(maps, entry("unknown.tex"), true), null, "无记录返回 null");
deepEq(
  numstatFor(maps, entry("renamed.tex", { oldPath: "main.tex" }), true),
  { added: 12, deleted: 3, binary: false },
  "重命名回退 oldPath",
);
eq(formatNumstat(numstatFor(maps, entry("main.tex"), true)), "+12 −3", "行内统计文案");
eq(formatNumstat(numstatFor(maps, entry("fig/a.png"), true)), "bin", "二进制行显示 bin");
eq(formatNumstat(null), "", "无记录不显示");
deepEq(sumNumstat([{ added: 12, deleted: 3, binary: false }, { added: null, deleted: null, binary: true }]), { added: 12, deleted: 3 }, "二进制不计入增删");
deepEq(
  stagedNumstatSum(snapshot.staged, maps),
  { added: 16, deleted: 3 },
  "已暂存合计（二进制 0，另一文件 4/0）",
);

// ── 提交抽屉 ──────────────────────────────────────────────────
console.log("\n[commit draft / summary]");
eq(commitSummaryText(3, { added: 42, deleted: 7 }), "已暂存 3 个文件 · +42 −7", "提交摘要文案");
eq(commitSummaryText(0, { added: 0, deleted: 0 }), "已暂存 0 个文件", "无增删时不显示 +0 −0");
eq(unstagedWarning(2, 1), "另有 3 个未暂存改动不会进入本次提交", "未暂存警示");
eq(unstagedWarning(0, 0), null, "干净时无警示");
eq(commitDraft([], maps), "", "无暂存文件不生成草稿");
const draft = commitDraft(snapshot.staged, maps);
check(draft.startsWith("更新 main.tex 等 2 个文件\n\n"), "单/多文件草稿首行");
check(draft.includes("- M main.tex (+12 −3)") && draft.includes("- A refs.bib (+4 −0)"), "草稿正文含状态码与增删");
eq(subjectTooLong("a".repeat(73)), true, "subject 73 字符软提示");
eq(subjectTooLong("标题\n" + "b".repeat(100)), false, "只看首行，正文长不提示");

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}: ${total - failures}/${total}`);
if (failures > 0) process.exit(1);
