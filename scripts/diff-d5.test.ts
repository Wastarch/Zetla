// Diff 审阅 · D5 纯逻辑单测：页指纹对齐 / 像素兜底 / 操作条判定 / 跨页区域组装
// 运行：node --experimental-strip-types scripts/diff-d5.test.ts
import {
  alignPages,
  EMPTY_PAGE_FP,
  identityPairs,
  pairForPage,
  pageFingerprint,
  relevantPairs,
  type PagePair,
} from "../src/diff/pageAlign.ts";
import {
  nearestPixelBox,
  pixelBoxToPt,
  pixelDiffBoxes,
  PIXEL_BLOCK,
  PIXEL_THRESHOLD,
} from "../src/diff/pixelDiff.ts";
import { actionDoneText, actionKey, hunkActions } from "../src/diff/actionModel.ts";
import { buildRegions, regionRect, type ChangeGroup, type WordBox } from "../src/diff/wordDiffModel.ts";
import type { PdfAnchor, SourceHunk } from "../src/types/diff.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

function near(a: number, b: number, eps = 0.01): boolean {
  return Math.abs(a - b) <= eps;
}

function word(text: string, x: number, y = 100, w?: number): WordBox {
  return { text, x, y, w: w ?? Math.max(6, text.length * 5), h: 10 };
}

function anchorAt(y: number, h = 10, page = 1): PdfAnchor {
  return { page, x: 10, y, w: 50, h };
}

function hunk(over: Partial<SourceHunk> = {}): SourceHunk {
  return {
    id: "main.tex:2-2",
    file: "main.tex",
    oldRange: [2, 1],
    newRange: [2, 1],
    kind: "modified",
    lines: [],
    ...over,
  };
}

/** 拼页序列：一组词的指纹（用于伪造「第几页有哪几个词」） */
function fp(...texts: string[]): string {
  return pageFingerprint(texts.map((t, i) => word(t, i * 10)));
}

console.log("D5 · 页指纹对齐");

// ── 页指纹 ───────────────────────────────────────────────────
{
  check(fp("a", "b") === fp("a", "b"), "同样内容的页 → 同一指纹");
  check(fp("a", "b") !== fp("b", "a"), "词序不同 → 指纹不同");
  check(fp("a", "b") !== fp("a", "c"), "改一个词 → 指纹不同");
  check(
    pageFingerprint([word("  a\u00a0 b  ", 10)]) === pageFingerprint([word("a b", 10)]),
    "空白归一：NBSP/多空格不影响指纹",
  );
  check(
    pageFingerprint([word("ab", 10), word("c", 50)]) !== pageFingerprint([word("a", 10), word("bc", 50)]),
    "词边界参与指纹（ab+c 不等于 a+bc）",
  );
  check(pageFingerprint([]) === EMPTY_PAGE_FP, "没有词 → 空页标记");
  check(pageFingerprint([word("   ", 10)]) === EMPTY_PAGE_FP, "只有空白项也算空页");
  check(fp("中文一页") !== fp("中文二页"), "CJK 内容同样可区分");
}

// ── 对齐：恒等 / 插页 / 删页 / 改页 ───────────────────────────
{
  const a = [fp("a"), fp("b"), fp("c")];
  const same = alignPages(a, a);
  check(
    same.length === 3 && same.every((p, i) => p.beforePage === i + 1 && p.afterPage === i + 1),
    "内容一致 → 逐页对齐",
  );
}

{
  // after 在第 2 页前插入一页 X
  const before = [fp("a"), fp("b"), fp("c")];
  const after = [fp("a"), fp("x"), fp("b"), fp("c")];
  const align = alignPages(before, after);
  check(align.length === 4, "插页后对齐表有 4 行");
  check(align[0].beforePage === 1 && align[0].afterPage === 1, "第 1 页仍对齐");
  check(align[1].beforePage === null && align[1].afterPage === 2, "插入页只有 after 侧");
  check(align[2].beforePage === 2 && align[2].afterPage === 3, "原第 2 页被推到 after 第 3 页");
  check(align[3].beforePage === 3 && align[3].afterPage === 4, "后续页整体后移一页");
}

{
  const before = [fp("a"), fp("b")];
  const after = [fp("x"), fp("a"), fp("b")];
  const align = alignPages(before, after);
  check(align[0].beforePage === null && align[0].afterPage === 1, "开头插页：第一行是纯 after");
  check(align[1].beforePage === 1 && align[1].afterPage === 2, "原第 1 页 → after 第 2 页");
}

{
  const before = [fp("a"), fp("b"), fp("c")];
  const after = [fp("a"), fp("c")];
  const align = alignPages(before, after);
  check(
    align.some((p) => p.beforePage === 2 && p.afterPage === null),
    "删掉一页 → 该页只有 before 侧",
  );
  check(
    align.some((p) => p.beforePage === 3 && p.afterPage === 2),
    "删页后后续页前移",
  );
}

{
  // 第 2 页被改（指纹不同）：夹在 A、C 两个未变页之间，按顺序配对
  const before = [fp("a"), fp("old"), fp("c")];
  const after = [fp("a"), fp("new"), fp("c")];
  const align = alignPages(before, after);
  check(align.length === 3, "改页不产生多余行");
  check(align[1].beforePage === 2 && align[1].afterPage === 2, "改动页按位置配对");
  check(align.every((p, i) => p.beforePage === i + 1 && p.afterPage === i + 1), "改页仍逐页配对");
}

{
  // 连续改两页 + 页数不变
  const before = [fp("a"), fp("b1"), fp("c1"), fp("d")];
  const after = [fp("a"), fp("b2"), fp("c2"), fp("d")];
  const align = alignPages(before, after);
  check(
    align[1].beforePage === 2 && align[1].afterPage === 2 && align[2].beforePage === 3 && align[2].afterPage === 3,
    "连续两页都改了 → 仍然逐页配对",
  );
}

{
  // 插页 + 改页同时发生
  const before = [fp("a"), fp("b1"), fp("c")];
  const after = [fp("a"), fp("b2"), fp("x"), fp("c")];
  const align = alignPages(before, after);
  const b1 = align.find((p) => p.beforePage === 2);
  check(!!b1 && b1.afterPage === 2, "改动页先配对（2→2）");
  check(
    align.filter((p) => p.afterPage === 3).every((p) => p.beforePage === null),
    "多出来的一页（X）记成插入页",
  );
  check(align.some((p) => p.beforePage === 3 && p.afterPage === 4), "最后一页被推到 after 第 4 页");
}

{
  check(alignPages([], []).length === 0, "两侧都空 → 无页对");
  const onlyAfter = alignPages([], [fp("a"), fp("b")]);
  check(
    onlyAfter.length === 2 && onlyAfter.every((p) => p.beforePage === null),
    "只有 after 有内容 → 全部记为插入页",
  );
  const onlyBefore = alignPages([fp("a")], []);
  check(onlyBefore.length === 1 && onlyBefore[0].afterPage === null, "只有 before 有内容 → 删除页");
}

// ── 只挑锚点相关的页对 ────────────────────────────────────────
{
  const align: PagePair[] = [
    { beforePage: 1, afterPage: 1 },
    { beforePage: 2, afterPage: 3 },
    { beforePage: null, afterPage: 4 },
    { beforePage: 3, afterPage: 5 },
  ];
  const picked = relevantPairs(align, new Set([2]), new Set());
  check(picked.length === 1 && picked[0].beforePage === 2 && picked[0].afterPage === 3, "锚点在 before 第 2 页 → 挑出 (2,3)");
  const pickedByAfter = relevantPairs(align, new Set(), new Set([5]));
  check(pickedByAfter.length === 1 && pickedByAfter[0].afterPage === 5, "锚点在 after 第 5 页 → 挑出 (3,5)");
  check(
    relevantPairs(align, new Set([9]), new Set()).length === 0,
    "锚点页没有对齐对象 → 不挑（该侧没有可比的页）",
  );
  check(relevantPairs(align, new Set([1]), new Set([1])).length === 1, "两侧都提到同一对只出现一次");

  check(pairForPage(align, "after", 3)?.beforePage === 2, "按 after 页码反查页对");
  check(pairForPage(align, "before", 3)?.afterPage === 5, "按 before 页码反查页对");
  check(pairForPage(align, "before", 99) === null, "找不到 → null");
}

{
  const pairs = identityPairs(3, 2);
  check(pairs.length === 3, "恒等对齐覆盖较长的一侧");
  check(pairs[2].beforePage === 3 && pairs[2].afterPage === null, "多出来的 before 页记为删除页");
  check(identityPairs(2, 2).every((p, i) => p.beforePage === i + 1 && p.afterPage === i + 1), "页数相同 → 逐页 1:1");
}

console.log("\nD5 · 像素兜底");

/** 白底位图 */
function blank(w: number, h: number): Uint8ClampedArray {
  const a = new Uint8ClampedArray(w * h * 4);
  a.fill(255);
  return a;
}

/** 在 (x0,y0) 抹一块深色（模拟公式/插图的变化） */
function paint(
  a: Uint8ClampedArray,
  w: number,
  x0: number,
  y0: number,
  bw: number,
  bh: number,
  v = 0,
): void {
  for (let y = y0; y < y0 + bh; y++) {
    for (let x = x0; x < x0 + bw; x++) {
      const i = (y * w + x) * 4;
      a[i] = v;
      a[i + 1] = v;
      a[i + 2] = v;
      a[i + 3] = 255;
    }
  }
}

{
  const w = 64;
  const h = 64;
  const a = blank(w, h);
  const b = blank(w, h);
  check(pixelDiffBoxes(a, b, w, h).length === 0, "两张相同的页 → 没有变化块");

  paint(b, w, 16, 24, PIXEL_BLOCK, PIXEL_BLOCK);
  const boxes = pixelDiffBoxes(a, b, w, h);
  check(boxes.length === 1, "一处变化 → 一个块");
  check(near(boxes[0].x, 16) && near(boxes[0].y, 24), "块位置就是被改的那一格");
}

{
  const w = 64;
  const h = 96;
  const a = blank(w, h);
  const b = blank(w, h);
  paint(b, w, 8, 8, PIXEL_BLOCK, PIXEL_BLOCK);
  paint(b, w, 8, 80, PIXEL_BLOCK, PIXEL_BLOCK);
  const boxes = pixelDiffBoxes(a, b, w, h);
  check(boxes.length === 2, "两处远隔的变化 → 两块（页脚页码变化不会被并进正文框）");
}

{
  // 相邻两行块会被并成一个（公式跨行时不该碎成两条）
  const w = 48;
  const h = 48;
  const a = blank(w, h);
  const b = blank(w, h);
  paint(b, w, 8, 8, PIXEL_BLOCK, PIXEL_BLOCK);
  paint(b, w, 8, 8 + PIXEL_BLOCK, PIXEL_BLOCK, PIXEL_BLOCK);
  check(pixelDiffBoxes(a, b, w, h).length === 1, "上下相邻的块并成一块");
}

{
  const w = 32;
  const h = 32;
  const a = blank(w, h);
  const b = blank(w, h);
  // 极小的灰度抖动（抗锯齿噪声）不该被判成改动
  b[0] = 255 - (PIXEL_THRESHOLD - 2);
  b[1] = 255 - (PIXEL_THRESHOLD - 2);
  b[2] = 255 - (PIXEL_THRESHOLD - 2);
  check(pixelDiffBoxes(a, b, w, h).length === 0, "低于阈值的差异视为噪声");
}

{
  check(pixelDiffBoxes(new Uint8ClampedArray(0), new Uint8ClampedArray(0), 0, 0).length === 0, "空位图 → 空结果");
  check(
    pixelDiffBoxes(new Uint8ClampedArray(16), new Uint8ClampedArray(16), 8, 8).length === 0,
    "位图长度不足（尺寸不匹配）→ 什么都不判",
  );
}

{
  const pt = pixelBoxToPt({ x: 8, y: 8, w: 8, h: 8 }, 0.5, 595, 842);
  check(near(pt.x, 16) && near(pt.y, 16) && near(pt.w, 16) && near(pt.h, 16), "像素 → pt 按渲染倍率换算");
  const clamped = pixelBoxToPt({ x: 590, y: 840, w: 40, h: 40 }, 0.5, 595, 842);
  check(near(clamped.x, 595) && near(clamped.y, 842) && clamped.w >= 1, "越界部分夹进纸张（不留负尺寸）");
}

{
  const boxes = [
    { x: 0, y: 100, w: 20, h: 10 },
    { x: 0, y: 400, w: 20, h: 10 },
  ];
  check(nearestPixelBox(boxes, { y: 102, h: 10 })?.y === 100, "挑离锚点最近的那一块");
  check(nearestPixelBox(boxes, { y: 700, h: 10 }) === null, "都太远 → null（更可能是页脚变化）");
  check(nearestPixelBox([], { y: 0, h: 10 }) === null, "没有块 → null");
}

console.log("\nD5 · 操作条判定");

{
  const worktree = hunkActions({ source: "git", endpoint: "worktree-vs-head", untracked: false });
  check(worktree.stage && worktree.restore, "未暂存视角：暂存与还原都可用");
  check(worktree.reason === null, "可用时没有阻塞原因");
  check(worktree.restoreHint.includes("丢弃"), "未暂存视角的还原 = 丢弃这一块");

  const index = hunkActions({ source: "git", endpoint: "index-vs-head", untracked: false });
  check(!index.stage && index.restore, "已暂存视角：只能取消暂存");
  check(index.reason !== null && index.reason.includes("暂存区"), "给出阻塞原因");
  check(index.restoreHint.includes("取消暂存"), "已暂存视角的提示文案");

  const untracked = hunkActions({ source: "git", endpoint: "worktree-vs-head", untracked: true });
  check(!untracked.stage && !untracked.restore, "未跟踪文件：两个动作都不可用");
  check(untracked.reason !== null && untracked.reason.includes("整文件"), "原因说明按块操作没有语义");

  const ai = hunkActions({ source: "ai", endpoint: "worktree-vs-head", untracked: false });
  check(!ai.stage && !ai.restore, "AI 会话：不走 git 动作");
  check(ai.reason !== null && ai.reason.includes("not supported"), "AI 原因里点明 not supported");
}

{
  check(actionKey("accept") === "accept", "字符串动作原样传给后端");
  check(actionKey({ acceptPartial: ["a", "b"] }) === "acceptPartial:a,b", "部分接受折叠成一个字符串");
  check(actionKey({ acceptPartial: [] }) === "acceptPartial:", "空列表也是合法协议（后端仍会拒绝）");
  check(actionDoneText("stage", "worktree-vs-head") === "已暂存这一块改动", "暂存提示");
  check(actionDoneText("restore", "worktree-vs-head") === "已丢弃这一块改动", "未暂存还原提示");
  check(actionDoneText("restore", "index-vs-head") === "已取消暂存这一块", "已暂存还原提示");
}

console.log("\nD5 · 跨页区域组装");

{
  // 插页后：before 第 3 页 → after 第 4 页
  const h = hunk({ id: "main.tex:9-9", oldRange: [9, 1], newRange: [9, 1] });
  const anchors = {
    "main.tex:9-9:before": anchorAt(100, 10, 3),
    "main.tex:9-9:after": anchorAt(100, 10, 4),
  };
  const group: ChangeGroup[] = [
    { kind: "modified", before: { x: 10, y: 100, w: 60, h: 12 }, after: { x: 10, y: 100, w: 70, h: 12 } },
  ];
  const regions = buildRegions([h], anchors, new Map([[3, group]]), new Map([[4, group]]));
  check(regions.length === 1 && regions[0].typeset, "两侧锚点都在、且有近邻块 → typeset");
  check(regionRect(regions[0], "before")!.page === 3, "before 矩形记在旧文档第 3 页");
  check(regionRect(regions[0], "after")!.page === 4, "after 矩形记在新文档第 4 页");
}

{
  // 两侧分组分开索引：3→4 与 4→5 同时存在时不能互相覆盖
  const h1 = hunk({ id: "a:3-4", oldRange: [3, 1], newRange: [4, 1] });
  const h2 = hunk({ id: "b:4-5", oldRange: [4, 1], newRange: [5, 1] });
  const anchors = {
    "a:3-4:before": anchorAt(100, 10, 3),
    "a:3-4:after": anchorAt(100, 10, 4),
    "b:4-5:before": anchorAt(300, 10, 4),
    "b:4-5:after": anchorAt(300, 10, 5),
  };
  const g1: ChangeGroup[] = [{ kind: "modified", before: { x: 10, y: 100, w: 40, h: 10 }, after: { x: 10, y: 100, w: 40, h: 10 } }];
  const g2: ChangeGroup[] = [{ kind: "modified", before: { x: 10, y: 300, w: 40, h: 10 }, after: { x: 10, y: 300, w: 40, h: 10 } }];
  const beforeGroups = new Map([[3, g1], [4, g2]]);
  const afterGroups = new Map([[4, g1], [5, g2]]);
  const regions = buildRegions([h1, h2], anchors, beforeGroups, afterGroups);
  const r1 = regions.find((r) => r.id === "a:3-4")!;
  const r2 = regions.find((r) => r.id === "b:4-5")!;
  check(near(regionRect(r1, "before")!.y, 100) && near(regionRect(r1, "after")!.y, 100), "3→4 用自己那一对页的改动块");
  check(near(regionRect(r2, "after")!.y, 300), "4→5 没有被 3→4 的 key=4 覆盖");
  check(regionRect(r2, "after")!.page === 5, "第二处 region 的 after 页是 5");
}

console.log(`\nD5 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
