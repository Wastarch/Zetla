// Diff 审阅 · D0 纯逻辑单测：`@@` 头解析 + 两侧全文组装 hunk（行号/类型/id）
// 运行：node --experimental-strip-types scripts/diff-d0.test.ts
import {
  addedFileHunks,
  buildHunks,
  countHunks,
  hunkId,
  hunkKind,
  hunkSpan,
  parseHunkHeader,
  parseHunkRanges,
  splitTextLines,
} from "../src/diff/hunkModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

// ── parseHunkHeader：git 头行的三种写法 ────────────────────
const full = parseHunkHeader("@@ -12,3 +14,4 @@");
check(!!full && full.oldStart === 12 && full.oldCount === 3 && full.newStart === 14 && full.newCount === 4, "标准头行四个数全解析");
const bare = parseHunkHeader("@@ -5 +5 @@");
check(!!bare && bare.oldCount === 1 && bare.newCount === 1, "省略 count 记为 1");
const insert = parseHunkHeader("@@ -0,0 +1,120 @@");
check(!!insert && insert.oldStart === 0 && insert.oldCount === 0 && insert.newCount === 120, "新文件：oldStart=0 / oldCount=0");
const pureDel = parseHunkHeader("@@ -7,2 +6,0 @@");
check(!!pureDel && pureDel.oldCount === 2 && pureDel.newCount === 0, "纯删除：newCount=0");
const trailing = parseHunkHeader("  @@ -1,2 +1,3 @@ \\section{引言}");
check(!!trailing && trailing.oldCount === 2 && trailing.newCount === 3, "尾部函数上下文不影响解析（Rust 侧已截断，前端仍容忍）");
const longLine = parseHunkHeader("@@ -1000000,2 +1000003,2 @@");
check(!!longLine && longLine.newStart === 1000003, "六位以上行号");
check(parseHunkHeader("--- a/main.tex") === null, "元信息行不误判");
check(parseHunkHeader("@@ -1 +1") === null, "缺尾部 @@ 不解析（宁缺勿错）");
check(parseHunkHeader("@@" + " -x +y @@") === null, "非数字不解析");
check(parseHunkHeader("") === null, "空串不解析");

const ranges = parseHunkRanges(["@@ -1 +1 @@", "garbage", "@@ -3,2 +3,3 @@"]);
check(ranges.length === 2, "批量解析跳过无法识别的行且保序");
check(ranges[0].newStart === 1 && ranges[1].newStart === 3, "保序：先 1 后 3");

// ── 类型判定与 id ─────────────────────────────────────────
check(hunkKind({ oldStart: 1, oldCount: 0, newStart: 1, newCount: 3 }) === "added", "oldCount=0 → added");
check(hunkKind({ oldStart: 1, oldCount: 3, newStart: 1, newCount: 0 }) === "removed", "newCount=0 → removed");
check(hunkKind({ oldStart: 1, oldCount: 2, newStart: 1, newCount: 3 }) === "modified", "两侧都有 → modified");
check(hunkKind({ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }) === "modified", "1 改 1 仍是 modified");
check(hunkId("src/main.tex", { oldStart: 4, oldCount: 1, newStart: 5, newCount: 1 }) === "src/main.tex:4-5", "id = file:oldStart-newStart");

// ── buildHunks：行号填充（git 风格先删除后新增）─────────────
const before = Array.from({ length: 20 }, (_, i) => `old ${i + 1}`);
const after = Array.from({ length: 20 }, (_, i) => `new ${i + 1}`);
const modified = buildHunks("main.tex", [{ oldStart: 3, oldCount: 2, newStart: 3, newCount: 3 }], before, after);
check(modified.length === 1, "一个范围产出一个 hunk");
check(modified[0].oldRange[0] === 3 && modified[0].oldRange[1] === 2, "oldRange = [start,count]");
check(modified[0].newRange[0] === 3 && modified[0].newRange[1] === 3, "newRange = [start,count]");
check(modified[0].lines.length === 5, "2 删 + 3 增 = 5 行");
check(modified[0].lines[0].kind === "removed" && modified[0].lines[0].oldNo === 3 && modified[0].lines[0].newNo === null, "首行是删除且只有旧行号");
check(modified[0].lines[0].oldText === "old 3" && modified[0].lines[0].newText === null, "删除行只带旧文本");
check(modified[0].lines[1].oldNo === 4, "删除行号递增");
check(modified[0].lines[2].kind === "added" && modified[0].lines[2].newNo === 3 && modified[0].lines[2].oldNo === null, "新增段从新起始行号开始");
check(modified[0].lines[4].newNo === 5 && modified[0].lines[4].newText === "new 5", "新增段末行号与文本");
check(modified[0].kind === "modified" && modified[0].file === "main.tex", "hunk 携带 kind/file");

// 纯新增（插入点行号不影响新增行号）
const ins = buildHunks("a.tex", [{ oldStart: 7, oldCount: 0, newStart: 8, newCount: 2 }], before, after);
check(ins[0].lines.length === 2 && ins[0].lines[0].newNo === 8, "纯新增不产删除行，行号从 newStart 起");
check(ins[0].kind === "added", "纯新增 kind=added");

// 纯删除
const del = buildHunks("a.tex", [{ oldStart: 2, oldCount: 3, newStart: 1, newCount: 0 }], before, after);
check(del[0].lines.length === 3 && del[0].lines[2].oldNo === 4 && del[0].lines.every((l) => l.newNo === null), "纯删除三行旧行号连续");

// 文件首行改动（oldStart=1）
const first = buildHunks("a.tex", [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }], ["旧首行"], ["新首行"]);
check(first[0].lines[0].oldText === "旧首行" && first[0].lines[1].newText === "新首行", "首行改动按下标 0 取文");

// ── 文本缺失 / 越界：只有行号，不能崩 ───────────────────────
const missing = buildHunks("a.tex", [{ oldStart: 1, oldCount: 2, newStart: 1, newCount: 2 }], null, null);
check(missing[0].lines.length === 4, "两侧文本缺失仍产出 4 行（2 删 + 2 增）");
check(missing[0].lines.every((l) => l.oldText === null && l.newText === null), "文本为 null（超上限/不可得时只渲染行号）");
check(missing[0].lines[0].oldNo === 1 && missing[0].lines[3].newNo === 2, "行号照常填充");

const short = buildHunks("a.tex", [{ oldStart: 5, oldCount: 1, newStart: 5, newCount: 1 }], ["only"], ["only"]);
check(short[0].lines[0].oldText === null && short[0].lines[0].oldNo === 5, "旧侧短于声明行数 → 文本 null、行号保留");

const empty = buildHunks("a.tex", [], before, after);
check(empty.length === 0, "无范围 → 空数组（视图显示「无差异」）");

// ── 未跟踪文件：整文件按一个新增 hunk ───────────────────────
const untracked = addedFileHunks("src/新文件.tex", ["\\documentclass{article}", "", "正文"]);
check(untracked.length === 1, "未跟踪文件整体一个 hunk");
check(untracked[0].kind === "added" && untracked[0].id === "src/新文件.tex:0-1", "id 用 0 作为旧侧起点");
check(untracked[0].lines.length === 3 && untracked[0].lines[2].newText === "正文", "中文内容与行号正确");
check(untracked[0].lines[1].newText === "", "空行保留（不是被 pop 掉）");
check(addedFileHunks("a.tex", []).length === 0, "空文件不产生 hunk");

// ── 文本切行：与 git 行号口径一致 ───────────────────────────
check(splitTextLines("").length === 0, "空文本 0 行");
check(splitTextLines("a").length === 1, "无末尾换行仍是 1 行");
check(splitTextLines("a\n").length === 1, "末尾换行不产生空行");
check(splitTextLines("a\n\n").length === 2, "末尾空行是真实行");
check(splitTextLines("a\r\nb\r\n").join("|") === "a|b", "CRLF 去掉 \\r");
check(splitTextLines("a\rb").length === 1, "孤立 \\r 不切行（与 Rust lines() 一致）");

// ── Synctex 请求区间 ──────────────────────────────────────
const span = hunkSpan({ oldStart: 3, oldCount: 2, newStart: 4, newCount: 1 });
check(span.old?.[0] === 3 && span.old?.[1] === 4, "旧侧闭区间 [start, start+count-1]");
check(span.next?.[0] === 4 && span.next?.[1] === 4, "新侧闭区间");
const zeroSpan = hunkSpan({ oldStart: 7, oldCount: 0, newStart: 8, newCount: 2 });
check(zeroSpan.old === null && zeroSpan.next !== null, "count=0 的一侧无区间");

// ── 摘要计数 ──────────────────────────────────────────────
const counts = countHunks([
  ...modified,
  ...addedFileHunks("u.tex", ["x"]),
  ...buildHunks("d.tex", [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 0 }], ["y"], []),
]);
check(counts.modified === 1 && counts.added === 1 && counts.removed === 1, "三类计数正确");

console.log(`\nD0 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
