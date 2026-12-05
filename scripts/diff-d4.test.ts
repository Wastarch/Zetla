// Diff 审阅 · D4 纯逻辑单测：词级差分 / 矩形合并 / 近邻选择 / 区域组装 / 卡头导航
// 运行：node --experimental-strip-types scripts/diff-d4.test.ts
import {
  boxOf,
  buildRegions,
  buildWordMarks,
  cleanWords,
  cropBounds,
  anchorRegionBox,
  cropJobsForRegions,
  cropKey,
  diffPageWords,
  diffRuns,
  hasCrop,
  mergeBoxes,
  pickNearBox,
  refineRegions,
  regionRect,
  tokenKey,
  wordsToLines,
  type ChangeGroup,
  type PdfRegion,
  type WordBox,
} from "../src/diff/wordDiffModel.ts";
import { hunkIndex, neighborHunkId } from "../src/diff/hunkModel.ts";
import { anchorMark, cardPlacement, mergeSyncHits, rectMark, syncLines } from "../src/diff/pdfStageModel.ts";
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

/** 词盒工厂：行高 10pt，按 x 顺序排在一行上 */
function word(text: string, x: number, y = 100, w?: number): WordBox {
  return { text, x, y, w: w ?? Math.max(6, text.length * 5), h: 10 };
}

function hunk(over: Partial<SourceHunk> = {}): SourceHunk {
  return {
    id: "main.tex:2-2",
    file: "main.tex",
    oldRange: [2, 2],
    newRange: [2, 2],
    kind: "modified",
    lines: [],
    ...over,
  };
}

console.log("D4 · 词级比对");

// ── 词键归一 ─────────────────────────────────────────────────
check(tokenKey("  a\u00a0 b  ") === "a b", "NBSP 当空格、折叠空白、去首尾");
check(tokenKey("Alpha") === "Alpha", "大小写不折叠（\\alpha → \\Alpha 是真实改动）");
check(tokenKey("   ") === "", "纯空白 → 空键");
check(cleanWords([word("a", 0), word("  ", 10), word("b", 20)]).length === 2, "cleanWords 丢掉空白项");

// ── Myers 改动段 ─────────────────────────────────────────────
check(diffRuns(["a", "b"], ["a", "b"]).length === 0, "完全相同 → 无改动段");
check(
  (() => {
    const r = diffRuns(["a", "b"], ["a", "b", "c"]);
    return r.length === 1 && r[0].deleted.length === 0 && r[0].inserted.length === 1 && r[0].inserted[0] === 2;
  })(),
  "纯插入 → 一段、只记 b 侧下标",
);
check(
  (() => {
    const r = diffRuns(["a", "b", "c"], ["a", "c"]);
    return r.length === 1 && r[0].deleted.length === 1 && r[0].deleted[0] === 1 && r[0].inserted.length === 0;
  })(),
  "纯删除 → 一段、只记 a 侧下标",
);
check(
  (() => {
    const r = diffRuns(["a", "b"], ["a", "c"]);
    return r.length === 1 && r[0].deleted[0] === 1 && r[0].inserted[0] === 1;
  })(),
  "替换 → 同一段里既有删又有增",
);
check(
  (() => {
    const r = diffRuns(["x", "a", "b", "c", "y"], ["x", "a", "b2", "c", "y"]);
    return r.length === 1 && r[0].deleted.length === 1;
  })(),
  "中间单点替换 → 只产生一段",
);
check(
  (() => {
    // 移动词：头部删除 + 尾部插入 = 两段互不相连
    const r = diffRuns(["p", "a", "b", "q"], ["a", "b", "q", "p"]);
    return r.length === 2;
  })(),
  "词被搬到另一处 → 两段（不硬凑成一整块）",
);
check(diffRuns([], []).length === 0, "两侧皆空 → 无改动");
check(
  (() => {
    const r = diffRuns([], ["a", "b"]);
    return r.length === 1 && r[0].inserted.length === 2;
  })(),
  "空侧 → 整段新增",
);
check(
  (() => {
    const r = diffRuns(["a", "b", "a"], ["a", "a"]);
    return r.length === 1 && r[0].deleted[0] === 1;
  })(),
  "重复词（a b a → a a）只删中间那个",
);

// ── 矩形合并 ─────────────────────────────────────────────────
check(
  (() => {
    const m = mergeBoxes([
      { x: 10, y: 100, w: 20, h: 10 },
      { x: 40, y: 100, w: 20, h: 10 },
    ]);
    return m.length === 1 && near(m[0].x, 10) && near(m[0].w, 50);
  })(),
  "同一行的两块并成一个行盒",
);
check(
  (() => {
    const m = mergeBoxes([
      { x: 10, y: 100, w: 100, h: 10 },
      { x: 10, y: 113, w: 100, h: 10 },
    ]);
    return m.length === 1 && near(m[0].h, 23);
  })(),
  "上下紧邻且横向重叠 → 并成块",
);
check(
  (() => {
    const m = mergeBoxes([
      { x: 10, y: 100, w: 100, h: 10 },
      { x: 10, y: 300, w: 100, h: 10 },
    ]);
    return m.length === 2;
  })(),
  "相距很远的行不合并",
);
check(mergeBoxes([{ x: 0, y: 0, w: 0, h: 10 }]).length === 0, "零宽盒子被丢掉");

// ── 单页比对 ─────────────────────────────────────────────────
check(diffPageWords([word("a", 10)], [word("a", 10)]).length === 0, "同页一致 → 无改动块");

{
  const groups = diffPageWords([word("alpha", 10), word("beta", 45)], [word("alpha", 10), word("gamma", 45)]);
  check(groups.length === 1 && groups[0].kind === "modified", "单词替换 → 一处修改");
  check(
    !!groups[0].before && near(groups[0].before.x, 45) && !!groups[0].after && near(groups[0].after.x, 45),
    "修改块的 before/after 各自落在对应侧的那个词上",
  );
}

{
  const groups = diffPageWords([word("a", 10)], [word("a", 10), word("b", 30, 100, 12)]);
  check(groups.length === 1 && groups[0].kind === "added", "插入词 → 新增");
  check(groups[0].before === null && !!groups[0].after, "新增没有 before 框");
}

{
  const groups = diffPageWords([word("a", 10), word("b", 30, 100, 12)], [word("a", 10)]);
  check(groups.length === 1 && groups[0].kind === "removed", "删除词 → 删除");
  check(!!groups[0].before && groups[0].after === null, "删除没有 after 框");
}

check(
  diffPageWords([word("a", 10), word("  ", 30)], [word("a", 10)]).length === 0,
  "只差空白 → 不算改动（PDF 里的空白 item 不进比对）",
);

{
  // 整段删除：两行都删、横向重叠 → 合成一个块
  const before = [word("a", 10, 100, 20), word("bbb", 10, 115, 100), word("ccc", 10, 130, 90)];
  const after = [word("a", 10, 100, 20)];
  const groups = diffPageWords(before, after);
  check(groups.length === 1 && groups[0].kind === "removed", "跨两行连续删除 → 一处");
  check(!!groups[0].before && near(groups[0].before.y, 115) && near(groups[0].before.h, 25), "块覆盖两行高度");
}

{
  // 两处相距很远（不同段落）的改动不能并成一个大框
  const before = [word("a", 10, 100), word("b", 100, 400)];
  const after = [word("x", 10, 100), word("y", 100, 400)];
  const groups = diffPageWords(before, after);
  check(groups.length === 2, "两处远隔的修改 → 两块");
}

// ── 行聚合（超大页的退化路径会用到）──────────────────────────
{
  const lines = wordsToLines([word("a", 10, 100, 20), word("b", 40, 100, 20), word("c", 10, 120, 20)]);
  check(lines.length === 2, "按垂直重叠聚行");
  check(lines[0].text === "a b", "同一行的词用空格拼回文本");
  check(near(lines[0].box.w, 50), "行盒是整行并集");
}

// ── 近邻选择（hunk 锚点 → 该页改动块）─────────────────────────
const nearGroups: ChangeGroup[] = [
  { kind: "modified", before: { x: 10, y: 100, w: 50, h: 10 }, after: { x: 10, y: 100, w: 50, h: 10 } },
  { kind: "added", before: null, after: { x: 10, y: 400, w: 50, h: 10 } },
];
const anchorAt = (y: number, h = 10): PdfAnchor => ({ page: 1, x: 10, y, w: 50, h });

check(!!pickNearBox(nearGroups, "after", anchorAt(100)), "锚点在同一行 → 命中该块");
check(pickNearBox(nearGroups, "after", anchorAt(100))!.y === 100, "挑的是距离最近的那块");
check(pickNearBox(nearGroups, "before", anchorAt(400)) === null, "该侧没有框的块不参与（纯新增无修改前）");
check(pickNearBox(nearGroups, "after", anchorAt(260)) === null, "超出容差不猜（260 距两块都远）");
check(pickNearBox([], "after", anchorAt(100)) === null, "该页没有改动块 → null");
check(boxOf(nearGroups[1], "before") === null && !!boxOf(nearGroups[1], "after"), "boxOf 按侧取值");

{
  // 整段新增：Synctex 锚点跨 6 行，词盒只框到中间一个词。
  // 真机截图里卡片跑到右边缘、绿带只剩一个 `3` 就是这里退化了。
  const anchor: PdfAnchor = { page: 1, x: 72, y: 300, w: 420, h: 72 };
  const word = { x: 370, y: 330, w: 9, h: 11 };
  const box = anchorRegionBox(anchor, [word]);
  check(box.x === 72 && box.y === 300, "多行锚点：卡片左/上缘回到整段起点");
  check(near(box.w, 420) && near(box.h, 72), "多行锚点：裁图覆盖整段而不是单个词");
  check(anchorRegionBox(anchor, []).x === 72, "多行无词盒时退回锚点框");
  // 一个很长的源码行在 PDF 里折成多行时，Synctex 只给单行锚点；仍要保留整行上下文
  const single = anchorRegionBox({ page: 1, x: 72, y: 300, w: 420, h: 11 }, [word]);
  check(single.x === 72 && near(single.w, 420), "单行锚点也不被单个词盒带偏");
}

{
  // 近邻词盒的纵向失控：页面另一头的误归因词盒（整页重复填充文本最容易触发）
  // 不允许把裁剪区撑成大半页 —— 真机上「绿带裁出整页截图」就是它。
  const anchor: PdfAnchor = { page: 1, x: 72, y: 300, w: 420, h: 14 };
  const farWord = { x: 72, y: 700, w: 300, h: 12 };
  const box = anchorRegionBox(anchor, [farWord]);
  check(near(box.y, 300) && near(box.h, 14), "行带之外的近邻词盒不参与裁剪区");
  // 与行带只沾边（≤2pt）的也不算证据
  const edgeWord = { x: 72, y: 315, w: 100, h: 2 };
  check(near(anchorRegionBox(anchor, [edgeWord]).h, 14), "只沾到行带边缘的词盒被忽略");
  // 与行带相交的部分才并入：跨带词盒只贡献带内那一截
  const crossing = { x: 50, y: 295, w: 460, h: 40 };
  const clipped = anchorRegionBox(anchor, [crossing]);
  check(near(clipped.y, 295) && near(clipped.h, 40), "相交词盒按行带裁开后再并入");
}

{
  // 整段锚点 + 近邻词盒：buildRegions 也必须使用整段框
  const h = hunk({ id: "main.tex:22-24", oldRange: [22, 3], newRange: [22, 3] });
  const anchors = { "main.tex:22-24:after": { page: 1, x: 72, y: 300, w: 420, h: 72 } };
  const groups: ChangeGroup[] = [
    { kind: "added", before: null, after: { x: 370, y: 330, w: 9, h: 11 } },
  ];
  const regions = buildRegions([h], anchors, new Map(), new Map([[1, groups]]));
  check(regionRect(regions[0], "after")!.x === 72, "区域定位不再被单个词盒带偏");
  check(near(regionRect(regions[0], "after")!.height, 72), "区域高度保留整段改动");
}

{
  // 词级比对误归因到页面另一头（巨型误归因块，中心仍在锚点容差内）：
  // 区域仍收敛在锚点行带附近 —— 真机上「绿带裁出大半页截图」就是它。
  const h = hunk({ id: "main.tex:22-22", oldRange: [22, 1], newRange: [22, 1] });
  const anchors = { "main.tex:22-22:after": { page: 1, x: 72, y: 300, w: 420, h: 14 } };
  const groups: ChangeGroup[] = [
    { kind: "modified", before: null, after: { x: 50, y: 120, w: 480, h: 400 } },
  ];
  const regions = buildRegions([h], anchors, new Map(), new Map([[1, groups]]));
  const rect = regionRect(regions[0], "after")!;
  check(rect.y >= 270 && rect.y + rect.height <= 344, "误归因大块被行带夹住，裁剪区不再是大半页");
  check(near(rect.width, 480), "横向仍保留近邻块的上下文宽度");
}

// ── 区域组装 ─────────────────────────────────────────────────
{
  const h = hunk({ id: "main.tex:2-2", oldRange: [2, 1], newRange: [2, 1] });
  const anchors = {
    "main.tex:2-2:before": anchorAt(100),
    "main.tex:2-2:after": anchorAt(100),
  };
  const regions = buildRegions([h], anchors, new Map([[1, nearGroups]]), new Map([[1, nearGroups]]));
  check(regions.length === 1, "有锚点 → 组装出一条 region");
  check(regions[0].typeset === true, "找到近邻块 → typeset=true");
  check(regionRect(regions[0], "before")!.page === 1 && regionRect(regions[0], "after")!.page === 1, "两侧页码都记下来");
  check(regions[0].sourceHint!.line === 2 && regions[0].sourceHint!.file === "main.tex", "sourceHint 用新侧行号（编辑器那份文件）");
  check(hasCrop(regions[0], "before") && hasCrop(regions[0], "after"), "两侧都可裁剪");
}

{
  // 注释改动：有锚点但页面上没有对应文字变化
  const h = hunk({ id: "main.tex:2-2", newRange: [2, 1] });
  const anchors = { "main.tex:2-2:after": anchorAt(100) };
  const regions = buildRegions([h], anchors, new Map([[1, []]]), new Map([[1, []]]));
  check(regions[0].typeset === false, "没有近邻块 → typeset=false");
  check(!!regions[0].after && near(regions[0].after!.y, 100), "区域退回锚点行盒（高亮仍指在那一行）");
  check(regions[0].before === null, "该侧没有锚点 → 没有矩形");
  check(hasCrop(regions[0], "after"), "typeset=false 仍有锚点行盒可裁剪（显示排版本身）");
}

{
  // 纯新增：只有 after 锚点
  const h = hunk({ id: "main.tex:0-3", oldRange: [0, 0], newRange: [3, 2], kind: "added" });
  const anchors = { "main.tex:0-3:after": anchorAt(400) };
  const regions = buildRegions([h], anchors, new Map(), new Map([[1, nearGroups]]));
  check(regions[0].before === null && !!regions[0].after, "纯新增只有修改后的矩形");
  check(regions[0].kind === "added", "kind 沿用 hunk");
}

{
  const h = hunk({ id: "main.tex:9-9" });
  check(buildRegions([h], {}, new Map(), new Map()).length === 0, "没有任何锚点 → 不产出 region");
}

console.log("=== 整段 Synctex 锚点 ===");
{
  const h = hunk({
    id: "main.tex:20-26",
    oldRange: [20, 1],
    newRange: [22, 5],
    lines: [
      { kind: "context", oldNo: 20, newNo: 20, oldText: "前文", newText: "前文" },
      { kind: "added", oldNo: null, newNo: 22, oldText: null, newText: "第一行" },
      { kind: "added", oldNo: null, newNo: 23, oldText: null, newText: "第二行" },
      { kind: "added", oldNo: null, newNo: 24, oldText: null, newText: "第三行" },
    ],
  });
  check(syncLines(h, "after").join(",") === "22,23,24", "整段新增逐行查，不取上下文");
  check(syncLines(h, "before").length === 1 && syncLines(h, "before")[0] === 20, "没有删除行时退回插入点");

  const merged = mergeSyncHits([
    { page: 1, x: 60, y: 100, width: 200, height: 12 },
    { page: 1, x: 60, y: 114, width: 180, height: 12 },
    null,
    { page: 2, x: 60, y: 20, width: 100, height: 12 },
  ]);
  check(!!merged && merged.page === 1, "跨页时选命中最多的一页");
  check(!!merged && near(merged.x, 60) && near(merged.y, 100), "外接框从最左最上开始");
  check(!!merged && near(merged.w, 200) && near(merged.h, 26), "外接框覆盖整段而不是首行");
  check(mergeSyncHits([null]) === null, "全 miss 不产出锚点");
}

{
  // Synctex 对没有排版输出的行回退「最近行号」，命中可能游离到标题/别处：
  // 外接必须按 y 聚类取最大簇，游离命中不拖大锚点框（真机绿带裁出大半页的另一半根因）
  const merged = mergeSyncHits([
    { page: 1, x: 72, y: 92, width: 300, height: 12 },   // 游离命中（标题区）
    { page: 1, x: 72, y: 300, width: 420, height: 12 },  // 改动行 1
    { page: 1, x: 72, y: 314, width: 400, height: 12 },  // 改动行 2
    { page: 1, x: 72, y: 328, width: 430, height: 12 },  // 改动行 3
  ]);
  check(!!merged && near(merged.y, 300) && near(merged.h, 40), "游离远处命中不并入最大簇");
  check(!!merged && near(merged.x, 72) && near(merged.w, 430), "簇内外接框覆盖整段改动行");
}

{
  // 段落/页面级大盒子（h 数百 pt）不是行盒：有行盒记录时只取行盒
  const merged = mergeSyncHits([
    { page: 1, x: 72, y: 100, width: 450, height: 320 }, // 段落 vbox
    { page: 1, x: 72, y: 100, width: 420, height: 12 },  // 首个显示行
    { page: 1, x: 72, y: 114, width: 400, height: 12 },  // 次个显示行
  ]);
  check(!!merged && near(merged.h, 26), "行盒优先：大盒子不把锚点撑成整段空框");
  // 整行只有大盒子时才兜底放行（该行确实只命中段落盒）
  const only = mergeSyncHits([{ page: 1, x: 72, y: 100, width: 450, height: 320 }]);
  check(!!only && near(only.h, 320), "没有行盒时退回大盒子本身");
  // 零几何命中不参与
  check(mergeSyncHits([{ page: 1, x: 72, y: 100, width: 0, height: 12 }]) === null, "零宽命中丢弃");
}

console.log("=== 裁图任务（不再依赖 typeset 判定） ===");
{
  const h1 = hunk({ id: "main.tex:2-2", newRange: [2, 1] });
  const h2 = hunk({ id: "main.tex:0-3", oldRange: [0, 0], newRange: [3, 2], kind: "added" });
  const anchors = {
    "main.tex:2-2:before": anchorAt(100),
    "main.tex:2-2:after": anchorAt(100),
    "main.tex:0-3:after": anchorAt(400),
  };
  const regions = buildRegions([h1, h2], anchors, new Map(), new Map());
  check(regions[0]!.typeset === false, "两条区域都没命中词盒");
  const jobs = cropJobsForRegions(regions);
  check(jobs.length === 2, "按 side:page 归组：before:1 与 after:1");
  check(jobs.some((j) => j.side === "before" && j.items.some((i) => i.key === cropKey(h1.id, "before"))),
    "typeset=false 的两侧也会出裁图任务");
  check(jobs.every((j) => j.items.every((i) => i.rect !== null)), "裁图任务矩形都非空");
  check(!jobs.some((j) => j.items.some((i) => i.key === cropKey(h2.id, "before"))),
    "纯新增不虚构修改前裁图");
  check(cropJobsForRegions([]).length === 0, "没有 region → 没有裁图任务");
}

{
  // 纯删除：新侧 count=0 → sourceHint 退回旧侧行号
  const h = hunk({ id: "main.tex:7-7", oldRange: [7, 2], newRange: [7, 0], kind: "removed" });
  const anchors = { "main.tex:7-7:before": anchorAt(100) };
  const regions = buildRegions([h], anchors, new Map([[1, nearGroups]]));
  check(regions[0].sourceHint!.line === 7, "纯删除的跳转行号取删除点");
}

// ── 裁剪几何 ─────────────────────────────────────────────────
{
  const rect = { page: 1, x: 20, y: 30, width: 100, height: 12 };
  const b = cropBounds(rect, 595, 842, 3);
  check(near(b.x, 17) && near(b.y, 27) && near(b.w, 106) && near(b.h, 18), "裁剪外扩 pad 且尺寸正确");

  const edge = cropBounds({ page: 1, x: 2, y: 1, width: 600, height: 900 }, 595, 842, 3);
  check(near(edge.x, 0) && near(edge.y, 0), "越界区域夹到页面左上角");
  check(near(edge.w, 595) && near(edge.h, 842), "越界区域夹到页面尺寸");
}
check(cropKey("main.tex:2-2", "after") === "main.tex:2-2:after", "裁剪图键 = hunkId:side");

// ── 卡头导航 ─────────────────────────────────────────────────
{
  const hunks = [hunk({ id: "a" }), hunk({ id: "b" }), hunk({ id: "c" })];
  check(hunkIndex(hunks, "b") === 1, "hunkIndex 返回 0-based 位置");
  check(hunkIndex(hunks, "zzz") === -1 && hunkIndex(hunks, null) === -1, "找不到 / 未选中 → -1");
  check(neighborHunkId(hunks, "b", 1) === "c", "下一处");
  check(neighborHunkId(hunks, "b", -1) === "a", "上一处");
  check(neighborHunkId(hunks, "c", 1) === null, "最后一处的「下一处」不可用（不循环）");
  check(neighborHunkId(hunks, "a", -1) === null, "第一处的「上一处」不可用");
  check(neighborHunkId(hunks, null, 1) === "a" && neighborHunkId(hunks, null, -1) === "c", "未选中时落到首/末");
  check(neighborHunkId([], "a", 1) === null, "空列表 → null");
}

// ── 高亮的两种来源共用一套落点计算 ────────────────────────────
{
  const anchor = anchorAt(100, 8);
  const mark = rectMark({ page: 1, x: 10, y: 100, width: 0, height: 0 });
  check(near(mark.w, 4) && near(mark.h, 10), "零尺寸矩形按最小可见尺寸处理");
  check(near(anchorMark(anchor).w, 50), "锚点转 MarkBox 保留几何");
  const a = cardPlacement(anchorMark(anchor), 1, 100, 595, 842);
  const b = cardPlacement(mark, 1, 100, 595, 842);
  check(near(a.top, b.top), "锚点与精确矩形走同一个卡片落点算法");
}

console.log("=== 词级标记（Papilot 式） ===");
{
  // 修改一个词：两侧各留一个原始词盒（未合并成一个大方块）
  const before = [word("旧", 10), word("正文", 20), word("结尾", 60)];
  const after = [word("旧", 10), word("新正文长", 20), word("结尾", 80)];
  const groups = diffPageWords(before, after);
  check(groups.length === 1, "单词修改产出一个改动组");
  check(groups[0]!.beforeWords.length === 1 && groups[0]!.afterWords.length === 1,
    "修改 run 的逐词矩形分别保留在两侧（未合并）");
  check(groups[0]!.beforeWords[0]!.w === 10, "词盒是原始矩形而非行盒");

  // 纯新增 / 纯删除：另一侧 words 为空
  const pureAdd = diffPageWords([], [word("插入", 10)]);
  check(pureAdd[0]!.beforeWords.length === 0 && pureAdd[0]!.afterWords.length === 1,
    "纯新增只有 after 词盒");
}

{
  const mkRegion = (over: Partial<PdfRegion>): PdfRegion => ({
    id: "r", hunkId: "h", kind: "modified",
    before: null, after: null, typeset: true, sourceHint: null, ...over,
  });
  // 裁图 100×20pt（region 94×14 + pad 3 夹页界）：词盒 10×10 → 10% / 50% / 10% / 50%
  const region = mkRegion({ after: { page: 1, x: 3, y: 3, width: 94, height: 14 } });
  const anchor: PdfAnchor = { page: 1, x: 3, y: 3, w: 94, h: 14 };
  const groups: ChangeGroup[] = [{
    kind: "added", before: null,
    after: { x: 10, y: 8, w: 10, h: 10 },
    beforeWords: [], afterWords: [{ x: 10, y: 8, w: 10, h: 10 }],
  }];
  const sizeOf = () => ({ w: 595, h: 842 });
  const marks = buildWordMarks([region], { "h:after": anchor }, new Map(), new Map([[1, groups]]), sizeOf);
  const m = marks["h:after"]![0]!;
  check(near(m.left, 10) && near(m.top, 40), "词盒 → 裁图百分比（左/上）");
  check(near(m.width, 10) && near(m.height, 50), "词盒 → 裁图百分比（宽/高）");

  // 容差外 / 页码不符 / 无页尺寸：宁缺毋滥
  const far: ChangeGroup[] = [{
    kind: "added", before: null,
    after: { x: 10, y: 700, w: 10, h: 10 },
    beforeWords: [], afterWords: [{ x: 10, y: 700, w: 10, h: 10 }],
  }];
  check(buildWordMarks([region], { "h:after": anchor }, new Map(), new Map([[1, far]]), sizeOf)["h:after"] === undefined,
    "垂直中心超出锚点容差的改动组不产标记");
  const otherPage = mkRegion({ after: { page: 2, x: 3, y: 3, width: 94, height: 14 } });
  check(buildWordMarks([otherPage], { "h:after": anchor }, new Map(), new Map([[1, groups]]), sizeOf)["h:after"] === undefined,
    "锚点页与 region 页不一致（像素兜底改写）→ 跳过该侧");
  check(buildWordMarks([region], { "h:after": anchor }, new Map(), new Map([[1, groups]]), () => null)["h:after"] === undefined,
    "拿不到页尺寸 → 跳过该侧");

  // 词中心在裁图矩形外 → 过滤（不 clamp 出贴边假标记）
  const outside: ChangeGroup[] = [{
    kind: "added", before: null,
    after: { x: 3, y: 3, w: 94, h: 14 },
    beforeWords: [], afterWords: [{ x: 500, y: 800, w: 40, h: 12 }],
  }];
  check(buildWordMarks([region], { "h:after": anchor }, new Map(), new Map([[1, outside]]), sizeOf)["h:after"] === undefined,
    "词中心在裁图外 → 过滤");

  // 纯删除：只有 before 键
  const delRegion = mkRegion({ before: { page: 1, x: 3, y: 3, width: 94, height: 14 }, after: null, kind: "removed" });
  const delGroups: ChangeGroup[] = [{
    kind: "removed", before: { x: 10, y: 8, w: 10, h: 10 }, after: null,
    beforeWords: [{ x: 10, y: 8, w: 10, h: 10 }], afterWords: [],
  }];
  const delMarks = buildWordMarks([delRegion], { "h:before": anchor }, new Map([[1, delGroups]]), new Map(), sizeOf);
  check(Object.keys(delMarks).join(",") === "h:before", "纯删除只产出 before 标记键");
}

console.log("=== 裁剪区收敛到版心与整行（D6）===");
{
  const page = { w: 595, h: 842 };
  const rows: WordBox[] = [
    { text: "这是正文第一行的文字内容", x: 60, y: 100, w: 340, h: 10 },
    { text: "这是正文第二行的文字内容", x: 60, y: 118, w: 340, h: 10 },
    { text: "这是正文第三行的文字内容", x: 60, y: 136, w: 340, h: 10 },
    { text: "42", x: 280, y: 60, w: 8, h: 8 },
  ];
  const mk = (before: PdfRegion["before"], after: PdfRegion["after"]): PdfRegion => ({
    id: "h", hunkId: "h", kind: "modified", before, after, typeset: true, sourceHint: null,
  });

  const one = refineRegions(
    [mk({ page: 1, x: 100, y: 99, width: 50, height: 12 }, null)],
    { before: new Map([[1, rows]]), after: new Map() },
    () => page,
  )[0]!.before!;
  check(near(one.x, 57) && near(one.width, 346), "x 扩到版心列宽（首尾各 3pt），页码短行不参与");
  check(near(one.y, 98) && near(one.height, 14), "y 收敛到整行（上下各 2pt），不再从行中间裁");

  const two = refineRegions(
    [mk(null, { page: 1, x: 100, y: 99, width: 50, height: 30 })],
    { before: new Map(), after: new Map([[1, rows]]) },
    () => page,
  )[0]!.after!;
  check(near(two.y, 98) && near(two.height, 32), "跨两行的改动裁到两整行（100..128 上下各 2pt）");

  const thin = refineRegions(
    [mk({ page: 1, x: 100, y: 99, width: 50, height: 12 }, null)],
    { before: new Map([[1, [{ text: "孤立词", x: 100, y: 99, w: 30, h: 10 }]]]), after: new Map() },
    () => page,
  )[0]!.before!;
  check(thin.x === 100 && thin.y === 99, "词盒太少（纯公式/插图）→ 保持原矩形，不猜版心");

  const noSize = refineRegions(
    [mk({ page: 1, x: 100, y: 99, width: 50, height: 12 }, null)],
    { before: new Map([[1, rows]]), after: new Map() },
    () => null,
  )[0]!.before!;
  check(noSize.x === 100 && noSize.y === 99, "拿不到页尺寸 → 保持原矩形");
}

{
  // 某一侧 Synctex 没命中：用页对齐 + 词级改动块补位
  const h = hunk({ id: "pair", oldRange: [10, 1], newRange: [10, 1] });
  const anchors = { "pair:before": { page: 1, x: 60, y: 100, w: 200, h: 12 } };
  const groups: ChangeGroup[] = [{
    kind: "modified",
    before: { x: 60, y: 100, w: 200, h: 12 },
    after: { x: 60, y: 104, w: 200, h: 12 },
    beforeWords: [],
    afterWords: [],
  }];
  const regions = buildRegions(
    [h],
    anchors,
    new Map([[2, groups]]),
    new Map([[2, groups]]),
    (side, page) => (side === "before" && page === 1 ? 2 : null),
  );
  check(regions[0]!.after?.page === 2, "after 锚点缺失 → 用页对齐补到对应页");
  check(near(regions[0]!.after!.y, 104) && near(regions[0]!.after!.height, 12),
    "补位矩形取词级改动块，不让卡片只剩半张对照");

  const none = buildRegions(
    [h],
    anchors,
    new Map(),
    new Map([[2, []]]),
    () => 2,
  );
  check(none[0]!.after === null, "对页没有可归因的改动块 → 不硬造另一侧矩形");
}

console.log(`\nD4 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
