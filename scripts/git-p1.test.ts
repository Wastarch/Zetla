// Git 客户端集成 · G1 纯逻辑单测：统一 diff 解析 + 未跟踪文件合成
// 运行：node --experimental-strip-types scripts/git-p1.test.ts
import { parseUnifiedDiff, syntheticUntrackedDiff } from "../src/diff/diffModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

const raw = [
  "diff --git a/main.tex b/main.tex",
  "index 123..456 100644",
  "--- a/main.tex",
  "+++ b/main.tex",
  "@@ -1,3 +1,3 @@",
  " unchanged",
  "-old line",
  "+new line",
  "+中文行",
].join("\n");
const lines = parseUnifiedDiff(raw);
check(lines.length === 9, "9 行全部解析");
check(lines.filter((l) => l.kind === "meta").length === 4, "diff/index/---/+++ 归为 meta");
check(lines.filter((l) => l.kind === "hunk").length === 1, "hunk 头识别");
check(lines.filter((l) => l.kind === "add").length === 2, "新增行 2 条");
check(lines.find((l) => l.kind === "add")?.text === "new line", "新增行去掉 + 前缀");
check(lines.find((l) => l.kind === "del")?.text === "old line", "删除行去掉 - 前缀");
check(lines.filter((l) => l.kind === "ctx").length === 1, "上下文行识别");
check(parseUnifiedDiff("").length === 0, "空 diff → 空");

const synthetic = syntheticUntrackedDiff("new.tex", "第一行\n第二行\n");
const synLines = parseUnifiedDiff(synthetic);
check(synthetic.includes("--- /dev/null") && synthetic.includes("+++ b/new.tex"), "合成头含 /dev/null 与 b/ 路径");
check(synthetic.includes("@@ -0,0 +1,2 @@"), "合成 hunk 行数正确；尾随换行不产生空行");
check(synLines.filter((l) => l.kind === "add").length === 2, "未跟踪全文作为新增行");
check(synLines.find((l) => l.kind === "add")?.text === "第一行", "中文内容保留");
check(parseUnifiedDiff(syntheticUntrackedDiff("empty.tex", "")).filter((l) => l.kind === "add").length === 0, "空文件不产生新增行");

console.log(`\n${failures === 0 ? "全部通过" : `${failures} 项失败`}（共 ${total} 项）`);
if (failures > 0) process.exit(1);
