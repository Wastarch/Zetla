// Diff 审阅 · D6 全文对齐纯逻辑单测：token 化 / 唯一锚点 / 缺口差分 / moved / 页包对齐 / 标记归因
// 运行：node --experimental-strip-types scripts/diff-d6.test.ts
import {
  alignDocTokens,
  bagWords,
  changedTokens,
  marksFromAlignment,
  tokenizePageWords,
  tokenizePages,
  uniqueAnchors,
  type DocToken,
} from "../src/diff/docAlignModel.ts";
import { alignPageBags } from "../src/diff/pageAlign.ts";
import type { PdfRegion } from "../src/types/diff.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}
function near(a: number, b: number, eps = 0.05): boolean {
  return Math.abs(a - b) <= eps;
}

function token(key: string, x = 0, y = 100, w = 10, page = 1): DocToken {
  const alnum = Array.from(key).filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length;
  return { text: key, key, page, x, y, w, h: 10, alnum };
}

console.log("=== token 化 ===");
{
  const tokens = tokenizePageWords(3, [
    { text: "算法alpha=1", x: 100, y: 50, w: 80, h: 10 },
    { text: "ab\u00adc", x: 200, y: 50, w: 20, h: 10 },
  ]);
  check(tokens.map((t) => t.key).join("|") === "算|法|alpha|=|1|abc",
    `CJK 按字、拉丁按词、符号单独、软连字去掉（实际 ${tokens.map((t) => t.key).join("|")}）`);
  check(tokens.every((t) => t.page === 3 && t.y === 50 && t.h === 10), "页码与行高随词盒");
  check(tokens[0]!.x < tokens[1]!.x && tokens[1]!.x < tokens[2]!.x, "子 token 沿词盒横向递进");
  check(tokens[3]!.alnum === 0 && tokens[2]!.alnum === 5, "字母数字计数（moved 判定用）");
  const pages = tokenizePages([
    [{ text: "第一页", x: 0, y: 0, w: 30, h: 10 }],
    [{ text: "第二页", x: 0, y: 0, w: 30, h: 10 }],
  ]);
  check(pages.filter((t) => t.page === 1).length === 3 && pages.filter((t) => t.page === 2).length === 3,
    "整本 token 流按页序编号");
  check(bagWords([{ text: "Hello 世界，World", x: 0, y: 0, w: 90, h: 10 }]).join(",") === "hello,世界,world",
    "页包只取小写字母数字词");
}

console.log("=== 唯一锚点 + LIS ===");
{
  const p = Array.from({ length: 8 }, (_, i) => `p${i}`);
  const q = Array.from({ length: 8 }, (_, i) => `q${i}`);
  const before = [...p, "old", ...q];
  const after = [...p, "new", ...q];
  const anchors = uniqueAnchors(before, after, 8);
  check(anchors.length === 2, `前缀/后缀各自唯一 → 两个锚点（实际 ${anchors.length}）`);
  check(anchors[0]!.before === 0 && anchors[0]!.after === 0, "首锚点在两端开头");
  check(anchors[1]!.before === 9 && anchors[1]!.after === 9, "第二锚点在改动之后");

  // 重复 k-gram 不参与锚定
  const repeated = Array.from({ length: 16 }, () => "x");
  check(uniqueAnchors(repeated, repeated, 8).length === 0, "重复 8-gram 不产生锚点");
}

console.log("=== 缺口差分 ===");
{
  const p = Array.from({ length: 8 }, (_, i) => `p${i}`);
  const q = Array.from({ length: 8 }, (_, i) => `q${i}`);
  const before = [...p, "old", ...q].map((key, i) => token(key, i * 10));
  const after = [...p, "new", ...q].map((key, i) => token(key, i * 10));
  const result = alignDocTokens(before, after, 8);
  check(result.anchors === 2, "两处锚点都参与");
  check(result.before[8] === 1 && result.after[8] === 1, "缺口里的 old/new 标为 changed");
  check(result.before.filter((k) => k !== 0).length === 1 && result.after.filter((k) => k !== 0).length === 1,
    "共同骨架不误标");
}

console.log("=== moved（≥20 字母数字） ===");
{
  const p = Array.from({ length: 8 }, (_, i) => `p${i}`);
  const q = Array.from({ length: 8 }, (_, i) => `q${i}`);
  const moved = ["moved", "passage", "with", "thirty", "letters", "now"];
  const before = [...p, ...moved, ...q].map((key, i) => token(key, i * 10));
  const after = [...p, ...q, ...moved].map((key, i) => token(key, i * 10));
  const result = alignDocTokens(before, after, 8);
  const beforeMoved = [...result.before].map((k, i) => (k === 2 ? i : -1)).filter((i) => i >= 0);
  const afterMoved = [...result.after].map((k, i) => (k === 2 ? i : -1)).filter((i) => i >= 0);
  check(beforeMoved.length === moved.length && afterMoved.length === moved.length, "两侧整段都标 moved");
  check(beforeMoved.every((i) => before[i]!.key === moved[i - 8]), "旧位置 moved 区间正确");
  check(afterMoved.every((i, k) => after[i]!.key === moved[k]), "新位置 moved 区间正确");
  check(![...result.before].includes(1) && ![...result.after].includes(1), "moved 取代 changed，不重复标红");
}

console.log("=== 单侧增删不误判 moved ===");
{
  const p = Array.from({ length: 8 }, (_, i) => `p${i}`);
  const q = Array.from({ length: 8 }, (_, i) => `q${i}`);
  const deleted = ["only", "deleted", "here"];
  const before = [...p, ...deleted, ...q].map((key, i) => token(key, i * 10));
  const after = [...p, ...q].map((key, i) => token(key, i * 10));
  const result = alignDocTokens(before, after, 8);
  check([...result.before].filter((k) => k === 1).length === deleted.length, "删除段标 changed");
  check([...result.before].every((k) => k !== 2) && [...result.after].every((k) => k !== 2), "没有对侧的插入段 → 不算 moved");
}

console.log("=== 超大缺口兜底 ===");
{
  const before = Array.from({ length: 3500 }, (_, i) => token(`b${i}`, i));
  const after = Array.from({ length: 3500 }, (_, i) => token(`a${i}`, i));
  const result = alignDocTokens(before, after, 8);
  check(result.capped, "无锚点且超过 GAP_LIMIT → capped");
  check([...result.before].every((k) => k === 1) && [...result.after].every((k) => k === 1),
    "超大缺口整段标改动，不跑 Myers");
}

console.log("=== 页包对齐 ===");
{
  const pairs = alignPageBags(
    [["a", "b", "c"], ["d", "e"]],
    [["a", "b", "c"], ["x", "y"], ["d", "e"]],
  );
  const text = pairs.map((p) => `${p.beforePage ?? "-"}>${p.afterPage ?? "-"}`).join(" ");
  check(text === "1>1 ->2 2>3", `插入页左右留空、后页继续配对（实际 ${text}）`);
  const modified = alignPageBags([["a", "b"], ["c", "d"]], [["a", "b", "x"], ["c", "d"]]);
  check(modified.length === 2 && modified[0]!.beforePage === 1 && modified[0]!.afterPage === 1,
    "改过的页仍按词包重合度配对");
}

console.log("=== 标记归因 ===");
{
  const tokens: DocToken[] = [
    token("changed-a", 60, 100, 20),
    token("context", 90, 100, 20),
    token("changed-b", 82, 100, 20),
    token("moved-word", 140, 100, 20),
    token("outside", 500, 100, 20),
  ];
  const kinds = new Uint8Array([1, 0, 1, 2, 1]);
  const changed = changedTokens(tokens, kinds);
  check(changed.get(1)!.length === 4, "只留 changed/moved（context 不标记）");
  check(changed.get(1)!.filter((m) => m.kind === "moved").length === 1, "moved 归因保留");

  const region: PdfRegion = {
    id: "h",
    hunkId: "h",
    kind: "modified",
    before: { page: 1, x: 50, y: 95, width: 200, height: 20 },
    after: null,
    typeset: true,
    sourceHint: null,
  };
  const marks = marksFromAlignment(
    [region],
    changed,
    new Map(),
    () => ({ w: 595, h: 842 }),
  )["h:before"];
  check(!!marks && marks.length === 2, `相邻 changed 合并、moved 独立（实际 ${marks?.length}）`);
  check(marks![0]!.kind === "changed" && near(marks![0]!.left, ((60 - 47) / 206) * 100),
    "changed 标记按裁图百分比定位");
  check(marks![1]!.kind === "moved" && near(marks![1]!.left, ((140 - 47) / 206) * 100),
    "moved 标记单独保留 kind");
  check(marks!.every((m) => m.left >= 0 && m.left + m.width <= 100), "标记夹在裁图内");
}

console.log(`\nD6 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
