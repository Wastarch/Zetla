// Git 工作台 · U4 纯逻辑单测：blame porcelain 解析 / 分组着色 / 历史分页合并 / 空态与确认文案。
// 运行：node --experimental-strip-types scripts/git-u4.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）。
import {
  assignBlameTones,
  blameCommitAt,
  blameStats,
  blameToneClass,
  groupBlame,
  parseBlame,
  shortOid,
} from "../src/modules/git/blameModel.ts";
import {
  HISTORY_PAGE_SIZE,
  baseName,
  blameTooLargeHint,
  dirName,
  formatBytes,
  historyEmptyHint,
  historyFileStat,
  historyTitle,
  mergeHistory,
  relativeToRoot,
  restoreConfirmText,
} from "../src/modules/git/historyModel.ts";
import { detailsPlaceholder, gitPageLabel } from "../src/modules/git/workbench/pageModel.ts";
import type { GitLogEntry } from "../src/types/git.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string): void {
  total++;
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}
function eq<T>(got: T, want: T, msg: string): void {
  check(Object.is(got, want), `${msg}（得到 ${String(got)}，期望 ${String(want)}）`);
}
function deepEq(got: unknown, want: unknown, msg: string): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(a === b, `${msg}（得到 ${a}，期望 ${b}）`);
}

// ── Blame porcelain：真实 git 输出的两种形态 ──────────────────
// 提交 A 首次出现带完整元信息；提交 A 的后续行、提交 B 的行只重复三字段头。
const RAW = [
  "1111111111111111111111111111111111111111 1 1 2",
  "author Alice",
  "author-mail <alice@example.com>",
  "author-time 1700000000",
  "author-tz +0800",
  "committer Alice",
  "committer-mail <alice@example.com>",
  "committer-time 1700000000",
  "committer-tz +0800",
  "summary 初始提交",
  "filename chapters/intro.tex",
  "\t\\section{引言}",
  "1111111111111111111111111111111111111111 2 2",
  "\t",
  "2222222222222222222222222222222222222222 3 3 1",
  "author Bob",
  "author-mail <bob@example.com>",
  "author-time 1700003600",
  "summary 补充公式",
  "previous 1111111111111111111111111111111111111111 chapters/intro.tex",
  "filename chapters/intro.tex",
  "\t  $E = mc^2$  ",
].join("\n");

const lines = parseBlame(RAW);
eq(lines.length, 3, "三行正文");
deepEq(
  lines.map((l) => l.line),
  [1, 2, 3],
  "行号取 final line",
);
eq(lines[0]!.content, "\\section{引言}", "首行内容去掉前导 tab");
eq(lines[1]!.content, "", "空内容行保留为空串");
eq(lines[2]!.content, "  $E = mc^2$  ", "内容的首尾空格不被裁掉");

eq(lines[0]!.commit.author, "Alice", "首行作者");
eq(lines[0]!.commit.email, "alice@example.com", "邮箱去掉尖括号");
eq(lines[0]!.commit.time, 1700000000, "author-time 取秒");
eq(lines[0]!.commit.summary, "初始提交", "summary");

// 关键回归：同提交后续行不再吐元信息，必须复用已见过的元信息
eq(lines[1]!.oid, "1111111111111111111111111111111111111111", "第二行同提交");
eq(lines[1]!.commit.author, "Alice", "第二行复用元信息而不是空");
eq(lines[2]!.commit.author, "Bob", "换提交后作者切换");
eq(lines[2]!.commit.time, 1700003600, "换提交后时间切换");

eq(parseBlame("").length, 0, "空输入");
eq(parseBlame("\n\n").length, 0, "纯空白输入");
// boundary / previous / filename 这些行不能被当正文
check(!lines.some((l) => l.content.includes("previous")), "previous 行被忽略");
check(!lines.some((l) => l.content.includes("filename")), "filename 行被忽略");

// 截断输出（元信息缺 author）也要能解析出行，不抛异常
const broken = parseBlame("3333333333333333333333333333333333333333 1 1 1\n\tcode");
eq(broken.length, 1, "缺元信息仍出行");
eq(broken[0]!.commit.author, "", "缺元信息作者为空");
eq(broken[0]!.commit.time, 0, "缺元信息时间为 0");

// ── 分组与着色 ───────────────────────────────────────────────
const groups = groupBlame(lines);
eq(groups.length, 2, "连续同提交合并成块");
eq(groups[0]!.start, 1, "首块起始行");
eq(groups[0]!.count, 2, "首块两行");
eq(groups[1]!.start, 3, "第二块起始行");
eq(groups[1]!.count, 1, "第二块一行");

// 同一提交改了两段（中间夹别的提交）→ 两个块，不合并
const interleaved = parseBlame(
  [
    "aaaaaaa 1 1 1",
    "author A",
    "author-time 1",
    "summary s",
    "\ta",
    "bbbbbbb 2 2 1",
    "author B",
    "author-time 2",
    "summary s",
    "\tb",
    "aaaaaaa 3 3 1",
    "\tc",
  ].join("\n"),
);
eq(interleaved.length, 3, "交错三行");
eq(groupBlame(interleaved).length, 3, "交错同提交不合并");

const tones = assignBlameTones(interleaved);
eq(tones.size, 2, "两个提交两个色号");
eq(tones.get("aaaaaaa"), 0, "首次出现分配 0");
eq(tones.get("bbbbbbb"), 1, "第二次出现分配 1");
eq(blameToneClass(tones, "aaaaaaa"), "blame-tone-0", "色号类名");
eq(blameToneClass(tones, "unknown"), "blame-tone-0", "未知提交回落 0 号色");
// 同一 oid 恒定同色（即使又出现一次）
eq(blameToneClass(tones, "aaaaaaa"), blameToneClass(tones, "aaaaaaa"), "同提交同色");

// 桶数用尽后循环，不越界（.blame-tone-0..5）
const many = Array.from({ length: 9 }, (_, i) => ({
  line: i + 1,
  oid: `oid${i}`,
  content: "",
  commit: { oid: `oid${i}`, author: "", email: "", time: 0, summary: "" },
}));
const manyTones = assignBlameTones(many);
deepEq(
  many.map((l) => manyTones.get(l.oid)),
  [0, 1, 2, 3, 4, 5, 0, 1, 2],
  "超过 6 个提交循环取色",
);

const stats = blameStats(lines);
eq(stats.lines, 3, "统计行数");
eq(stats.commits, 2, "统计提交数");
eq(stats.authors, 2, "统计作者数");
eq(blameCommitAt(lines, 3)?.oid.slice(0, 7), "2222222", "按行号取提交");
eq(blameCommitAt(lines, 99), null, "越界行号返回 null");
eq(shortOid("1234567890abcdef"), "1234567", "短哈希 7 位");

// ── 历史分页合并 ─────────────────────────────────────────────
const entry = (oid: string, subject = "s"): GitLogEntry => ({
  oid,
  parents: [],
  author: "a",
  timestamp: 0,
  decorations: "",
  subject,
});
const first = [entry("a"), entry("b")];
const merged = mergeHistory(first, [entry("b"), entry("c")]);
deepEq(
  merged.map((e) => e.oid),
  ["a", "b", "c"],
  "分页合并按 oid 去重并保序",
);
eq(mergeHistory(first, []).length, 2, "空页不改动");
check(mergeHistory(first, []) !== first, "返回新数组（不原地改状态）");
eq(HISTORY_PAGE_SIZE, 50, "页大小 50");

// ── 路径与文案 ───────────────────────────────────────────────
eq(baseName("chapters/intro.tex"), "intro.tex", "正斜杠取文件名");
eq(baseName("chapters\\intro.tex"), "intro.tex", "反斜杠取文件名");
eq(baseName("main.tex"), "main.tex", "根目录文件名");
eq(dirName("chapters/intro.tex"), "chapters", "取目录");
eq(dirName("chapters/sub/intro.tex"), "chapters/sub", "多级目录");
eq(dirName("main.tex"), null, "根目录文件没有目录部分");
eq(historyTitle("chapters/intro.tex"), "文件历史 · intro.tex", "标题带文件名");
eq(historyTitle(null), "文件历史", "无目标时的标题");

check(historyEmptyHint(false, true, false).includes("右键"), "无目标提示右键入口");
check(historyEmptyHint(true, false, false).includes("不是 Git 仓库"), "非仓库提示");
check(historyEmptyHint(true, true, true).includes("正在读取"), "加载中提示");
check(historyEmptyHint(true, true, false).includes("没有提交记录"), "无提交提示");

eq(relativeToRoot("E:\\proj", "E:\\proj\\chapters\\intro.tex"), "chapters/intro.tex", "反斜杠绝对路径");
eq(relativeToRoot("/home/u/p", "/home/u/p/main.tex"), "main.tex", "正斜杠绝对路径");
eq(relativeToRoot("E:/proj/", "E:/proj/a.tex"), "a.tex", "根尾斜杠归一");
eq(relativeToRoot("E:\\proj", "E:\\proj2\\a.tex"), null, "同前缀的兄弟目录不算项目内");
eq(relativeToRoot("E:\\proj", "E:\\other\\a.tex"), null, "项目外返回 null");
eq(relativeToRoot("E:\\proj", "E:\\proj"), "", "等于根返回空串");

const confirmText = restoreConfirmText("chapters/intro.tex", "abcdef1234567", "Alice", 1700000000);
check(confirmText.includes("intro.tex"), "确认语含文件名");
check(confirmText.includes("abcdef1"), "确认语含短哈希");
check(confirmText.includes("Alice"), "确认语含作者");
check(confirmText.includes("覆盖"), "确认语说明会覆盖工作区");
check(confirmText.includes("未保存"), "确认语提示未保存改动");
// 时间未知时不出现 NaN
check(!restoreConfirmText("a.tex", "abcdef1", "", 0).includes("NaN"), "时间缺失不出 NaN");
check(restoreConfirmText("a.tex", "abcdef1", "", 0).includes("未知作者"), "作者缺失兜底");

eq(formatBytes(0), "0 B", "0 字节");
eq(formatBytes(512), "512 B", "字节级");
eq(formatBytes(2048), "2.0 KB", "KB 级");
eq(formatBytes(3 * 1024 * 1024), "3.0 MB", "MB 级");
check(blameTooLargeHint(3 * 1024 * 1024).includes("3.0 MB"), "大文件提示带体积");
check(blameTooLargeHint(3 * 1024 * 1024).includes("较慢"), "大文件提示说明代价");

// ── 提交内文件增删 ───────────────────────────────────────────
deepEq(
  historyFileStat(
    [
      { path: "a.tex", added: 3, deleted: 1 },
      { path: "img.png", binary: true },
    ],
    "a.tex",
  ),
  { added: 3, deleted: 1, binary: false },
  "文本文件增删",
);
deepEq(historyFileStat([{ path: "img.png", binary: true }], "img.png"), {
  added: null,
  deleted: null,
  binary: true,
}, "二进制不给增删");
eq(historyFileStat([{ path: "a.tex", added: 1, deleted: 1 }], "b.tex"), null, "该提交没改此文件返回 null");

// ── pageModel：文件历史已接通 ────────────────────────────────
eq(gitPageLabel("history"), "历史", "页面标题（V0 起统一为两字导航）");
const historyDetails = detailsPlaceholder("git-workbench", "history");
eq(historyDetails.title, "历史详情", "详情标题");
eq(historyDetails.note, null, "U4 已接通，不再标未接通");
eq(detailsPlaceholder("git-workbench", "branches").note, null, "分支页同样无标注");
check(detailsPlaceholder("git-workbench").title === "变更摘要", "changes 页保持摘要占位");

if (failures > 0) {
  console.error(`\n${failures}/${total} 项断言失败`);
  process.exit(1);
}
console.log(`git-u4: ${total} 项断言全部通过`);
