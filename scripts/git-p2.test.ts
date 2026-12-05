// Git 客户端集成 · G2 纯逻辑单测：log/show 解析 + DAG lane 分配
// 运行：node --experimental-strip-types scripts/git-p2.test.ts
import {
  parseCommitDetail,
  parseDecorations,
  parseLog,
  parseNumstat,
} from "../src/modules/git/logModel.ts";
import { laneColor, layoutGraph } from "../src/modules/git/graphLayout.ts";
import type { GitLogEntry } from "../src/types/git.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

// ── logModel ──────────────────────────────────────────────
const logRaw = [
  "1111111111111111111111111111111111111111\x00 2222222222222222222222222222222222222222\x00张三\x001795769448\x00HEAD -> refs/heads/main, refs/remotes/origin/main\x00首提交 \x1e",
  "\n3333333333333333333333333333333333333333\x00\x00李四\x001795769447\x00tag: refs/tags/v1.0\x00第二 提交\x1e\n",
].join("");
const entries = parseLog(logRaw);
check(entries.length === 2, "RS 分隔的两条记录都解析出来");
check(entries[0]?.oid === "1111111111111111111111111111111111111111", "完整 oid");
check(entries[0]?.parents.length === 1 && entries[0].parents[0] === "2222222222222222222222222222222222222222", "父提交列表");
check(entries[0]?.author === "张三" && entries[1]?.author === "李四", "中文作者");
check(entries[0]?.timestamp === 1795769448, "时间戳转 number");
check(entries[1]?.parents.length === 0, "根提交空父列表");
check(entries[1]?.subject === "第二 提交", "subject 含空格不截断");
check(parseLog("").length === 0, "空原文 → 空数组");

const badges = parseDecorations("HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1.0");
check(badges.length === 4, "四个装饰徽章");
check(badges[0]?.kind === "head" && badges[1]?.kind === "branch" && badges[1]?.name === "main", "HEAD -> 展开为 head + 本地分支");
check(badges[2]?.kind === "remote" && badges[2]?.name === "origin/main", "远程分支去 refs/remotes/ 前缀");
check(badges[3]?.kind === "tag" && badges[3]?.name === "v1.0", "标签去 tag: refs/tags/ 前缀");
check(parseDecorations("").length === 0, "空装饰");

const numstat = parseNumstat("3\t1\tmain.tex\x00-\t-\timages/a.png\x00");
check(numstat.length === 2, "numstat 两条");
check(numstat[0]?.added === 3 && numstat[0]?.deleted === 1 && numstat[0]?.path === "main.tex", "增删行统计");
check(numstat[1]?.binary === true && numstat[1]?.added === null, "二进制文件标记");

const detail = parseCommitDetail({
  root: "",
  meta: ["aaaabbbbcccc", "张三", "z@e.com", "1795769448", "修复标题\n\n正文第二行\n"].join("\n"),
  numstat: "2\t0\tsrc/a.tex\x00",
});
check(detail.oid === "aaaabbbbcccc" && detail.email === "z@e.com", "meta 前四行定长解析");
check(detail.message === "修复标题\n\n正文第二行", "完整多行消息，去尾部换行");
check(detail.files.length === 1, "详情文件列表");

// ── graphLayout ───────────────────────────────────────────
function e(oid: string, parents: string[] = [], decorations = ""): GitLogEntry {
  return { oid, parents, author: "t", timestamp: 0, decorations, subject: oid };
}

const linear = layoutGraph([e("c", ["b"]), e("b", ["a"]), e("a")]);
check(linear.every((r) => r.lane === 0 && r.colorIndex === 0), "长链全在 lane 0");
check(linear[0]?.parentLanes[0] === 0 && linear[2]?.activeAfter[0] === null, "线性父复用同 lane，末端释放");

const mergeRows = layoutGraph([
  e("m", ["b", "d"]),
  e("b", ["a"]),
  e("d", ["a"]),
  e("a"),
]);
check(mergeRows[0]?.lane === 0 && mergeRows[0]?.parentLanes.join(",") === "0,1", "合并节点第二父新开 lane 1");
check(mergeRows[2]?.lane === 1 && mergeRows[2]?.parentLanes[0] === 0, "分支末端汇入主 lane");
check(mergeRows[3]?.activeAfter.every((v) => v === null) === true, "全部收束后无残留轨道");

const fork = layoutGraph([
  e("d", ["c"]),
  e("f", ["c"]),
  e("c", ["b"]),
  e("g", ["b"]),
  e("b", ["a"]),
  e("a"),
]);
check(fork[1]?.lane === 1 && fork[3]?.lane === 1, "分叉与后续侧支复用 lane 1");
check(fork.every((r) => r.lane <= 1), "lane 不膨胀（无串线/无多余轨道）");

const withHead = layoutGraph([
  e("x", [], "HEAD -> refs/heads/main"),
  e("y"),
  e("z"),
]);
check(withHead[0]?.isHead === true && withHead[1]?.isHead === false, "HEAD 行定位正确");
check(laneColor(0) !== laneColor(1) && laneColor(6) === laneColor(0), "调色板按 lane 循环");

const base = [e("c", ["b"]), e("b", ["a"]), e("a")];
const extended = [e("c", ["b"]), e("b", ["a"]), e("a"), e("old"), e("older")];
const prefix = JSON.stringify(layoutGraph(base));
check(JSON.stringify(layoutGraph(extended).slice(0, 3)) === prefix, "分页追加不改变已显示行的 lane（拓扑序前缀稳定）");

console.log(`\nG2 纯逻辑单测：${total - failures}/${total} 通过`);
if (failures > 0) process.exit(1);
