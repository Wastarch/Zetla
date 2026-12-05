// Diff 审阅 · D1 纯逻辑单测：折叠安全的行偏移映射 + 工具栏摘要
// 运行：node --experimental-strip-types scripts/diff-d1.test.ts
import {
  addedFileHunks,
  buildHunks,
  hunkLineOffsets,
  parseHunkRanges,
  summarizeHunks,
} from "../src/diff/hunkModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

const before = Array.from({ length: 30 }, (_, i) => `old ${i + 1}`);
const after = Array.from({ length: 30 }, (_, i) => `new ${i + 1}`);

// 三个 hunk：2 改 3（5 行）、纯插入 2 行、纯删除 1 行
const hunks = buildHunks(
  "main.tex",
  parseHunkRanges(["@@ -3,2 +3,3 @@", "@@ -12,0 +13,2 @@", "@@ -20,1 +18,0 @@"]),
  before,
  after,
);
check(hunks.length === 3, "三个 hunk 全部组装");
check(hunks[0].lines.length === 5 && hunks[1].lines.length === 2 && hunks[2].lines.length === 1, "行数 5/2/1");

const offsets = hunkLineOffsets(hunks);
check(offsets.get(hunks[0].id) === 0, "首个 hunk 偏移 0");
check(offsets.get(hunks[1].id) === 5, "第二个 hunk 偏移 = 前一个行数");
check(offsets.get(hunks[2].id) === 7, "第三个 hunk 偏移 = 前两者行数之和");
check(
  offsets.size === 3 && new Set(offsets.values()).size === 3,
  "偏移互不相同（折叠任一 hunk 都不会让后续着色错位）",
);
check(hunkLineOffsets([]).size === 0, "空 hunk 列表返回空映射");

// 折叠只影响渲染：偏移映射不因「谁被折叠」而变化（同一 hunks 多次调用结果一致）
const again = hunkLineOffsets(hunks);
check(
  hunks.every((h) => again.get(h.id) === offsets.get(h.id)),
  "同输入两次调用偏移一致（无隐式状态）",
);

const summary = summarizeHunks(hunks);
check(summary.hunks === 3, "摘要 hunk 数 3");
check(summary.added === 5, "新增行数：3（首 hunk 新增）+ 2（纯插入）");
check(summary.removed === 3, "删除行数：2（首 hunk 删除）+ 1（纯删除）");

const untracked = addedFileHunks("u.tex", ["a", "", "c"]);
const uSum = summarizeHunks(untracked);
check(uSum.hunks === 1 && uSum.added === 3 && uSum.removed === 0, "未跟踪文件摘要：1 处新增 · +3 −0");
check(hunkLineOffsets(untracked).get(untracked[0].id) === 0, "未跟踪 hunk 偏移 0");

const emptySum = summarizeHunks([]);
check(emptySum.hunks === 0 && emptySum.added === 0 && emptySum.removed === 0, "无差异摘要全 0（视图显示空态）");

// 折叠大 hunk 后仍能正确取到后续 hunk 的首行片段下标
const tail = hunks[2];
const tailOffset = offsets.get(tail.id) ?? -1;
check(tailOffset === 7, "末 hunk 首行下标");
check(tail.lines[0].kind === "removed" && tail.lines[0].oldNo === 20, "末 hunk 首行是删除行、旧行号 20");

console.log(`\nD1 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
