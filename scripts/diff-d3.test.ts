// Diff 审阅 · D3 纯逻辑单测：候选页行号映射 / 路径拼接 / 适合宽度 / 占位卡 / 窗格状态
// 运行：node --experimental-strip-types scripts/diff-d3.test.ts
import {
  anchorKey,
  cardLines,
  cardPlacement,
  clampPage,
  contextLines,
  fitScale,
  isTexSource,
  locatedCount,
  matFile,
  paneStatus,
  rangeText,
  sideHasLines,
  syncLine,
} from "../src/diff/pdfStageModel.ts";
import type { DiffSide, ReviewSession, SourceHunk } from "../src/types/diff.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

function hunk(over: Partial<SourceHunk> = {}): SourceHunk {
  return {
    id: "main.tex:2-2",
    file: "main.tex",
    oldRange: [2, 2],
    newRange: [2, 3],
    kind: "modified",
    lines: [
      { kind: "removed", oldNo: 2, newNo: null, oldText: "旧甲", newText: null },
      { kind: "removed", oldNo: 3, newNo: null, oldText: "旧乙", newText: null },
      { kind: "added", newNo: 2, oldNo: null, oldText: null, newText: "新甲" },
      { kind: "added", newNo: 3, oldNo: null, oldText: null, newText: "新乙" },
      { kind: "added", newNo: 4, oldNo: null, oldText: null, newText: "新丙" },
    ],
    ...over,
  };
}

function session(over: Partial<ReviewSession> = {}): ReviewSession {
  return {
    id: "git:worktree-vs-head:main.tex",
    root: "/repo",
    path: "main.tex",
    meta: {
      source: "git",
      baseLabel: "暂存区",
      targetLabel: "工作区",
      generatedAt: "2026-11-28T00:00:00.000Z",
      stage: "refining",
      endpoint: "worktree-vs-head",
    },
    hunks: [hunk()],
    regions: [],
    crops: {},
    marks: {},
    pdfs: { before: null, after: null },
    pdfFiles: { before: null, after: null },
    compiled: { before: false, after: false },
    matDirs: { before: null, after: null },
    anchors: {},
    sideErrors: { before: null, after: null },
    emptySides: { before: false, after: false },
    preciseError: null,
    error: null,
    ...over,
  };
}

// ── anchorKey / syncLine / sideHasLines ───────────────────────
check(anchorKey("main.tex:2-2", "before") === "main.tex:2-2:before", "锚点键含侧，两侧不互相覆盖");
check(syncLine(hunk(), "before") === 2, "修改：before 查旧侧首行");
check(syncLine(hunk(), "after") === 2, "修改：after 查新侧首行");

const pureAdd = hunk({
  oldRange: [4, 0],
  newRange: [5, 2],
  kind: "added",
  lines: [
    { kind: "added", oldNo: null, newNo: 5, oldText: null, newText: "新增一" },
    { kind: "added", oldNo: null, newNo: 6, oldText: null, newText: "新增二" },
  ],
});
check(syncLine(pureAdd, "before") === 4, "纯新增：before 用「插入点前一行」定位附近排版");
check(syncLine(pureAdd, "after") === 5, "纯新增：after 查新增首行");
check(!sideHasLines(pureAdd, "before") && sideHasLines(pureAdd, "after"), "纯新增：before 侧没有真实行");

const pureDel = hunk({ oldRange: [3, 2], newRange: [3, 0], kind: "removed" });
check(syncLine(pureDel, "after") === 3, "纯删除：after 用删除点前一行");
const atStart = hunk({
  oldRange: [0, 0],
  newRange: [1, 2],
  kind: "added",
  lines: [
    { kind: "added", oldNo: null, newNo: 1, oldText: null, newText: "开头新增一" },
    { kind: "added", oldNo: null, newNo: 2, oldText: null, newText: "开头新增二" },
  ],
});
check(syncLine(atStart, "before") === null, "文件开头插入：before 没有对应位置（不查 0 行）");

// ── 上下文行兜底（新增行没有 Synctex 行盒时用它找回排版位置） ──
const withContext = hunk({
  oldRange: [4, 1],
  newRange: [5, 2],
  kind: "added",
  lines: [
    { kind: "context", oldNo: 4, newNo: 4, oldText: "前文", newText: "前文" },
    { kind: "added", oldNo: null, newNo: 5, oldText: null, newText: "新甲" },
    { kind: "added", oldNo: null, newNo: 6, oldText: null, newText: "新乙" },
    { kind: "context", oldNo: 5, newNo: 7, oldText: "后文", newText: "后文" },
  ],
});
check(contextLines(withContext, "after").join(",") === "4,7", "after 上下文取改动前后最近的行");
check(contextLines(withContext, "before").join(",") === "4,5", "before 用旧侧行号取上下文");
check(contextLines(withContext, "after", 1).length === 1, "上下文行数受上限约束");
check(contextLines(hunk({ lines: [
  { kind: "removed", oldNo: 2, newNo: null, oldText: "旧", newText: null },
  { kind: "added", oldNo: null, newNo: 2, oldText: null, newText: "新" },
]}), "after").join(",") === "3,1,4", "unified=0 没有 context 时按新侧行号向段落前后扩展");
check(contextLines(pureAdd, "before", 4).join(",") === "5,3,6,2", "纯新增的旧侧按插入点向两侧找邻近行");
check(contextLines(atStart, "before", 4).join(",") === "1,2", "文件开头插入不查 0 或负数行号");

// ── matFile ───────────────────────────────────────────────────
check(
  matFile("E:\\repo\\.git\\zetla\\review\\abc\\before", "chap/a.tex") ===
    "E:/repo/.git/zetla/review/abc/before/chap/a.tex",
  "物化目录反斜杠转正斜杠并拼相对路径",
);
check(matFile("/repo/.git/z/before/", "/main.tex") === "/repo/.git/z/before/main.tex", "去掉目录尾斜杠与相对路径首斜杠");
check(matFile(null, "main.tex") === null, "未物化（无目录）时不给路径");

// ── fitScale / clampPage ──────────────────────────────────────
check(Math.abs(fitScale(500, 400, 10) - 1.2) < 1e-6, "适合宽度：(500-20)/400");
check(fitScale(50, 400, 10) === 0.15, "过窄时夹到下界");
check(fitScale(100000, 400, 10) === 2, "过宽时夹到上界");
check(fitScale(0, 0) === 1, "基准尺寸未知时退回 1（不抖）");
check(clampPage(0, 10) === 1 && clampPage(99, 10) === 10, "页码夹取");
check(clampPage(3, 0) === 1, "总页数未知时按 1 页");
check(clampPage(Number.NaN, 10) === 1, "非法页码退回 1");

// ── cardLines / rangeText ─────────────────────────────────────
const beforeCard = cardLines(hunk(), "before");
check(beforeCard.lines.length === 2 && beforeCard.lines[0].no === 2, "before 卡只取删除行且带旧行号");
check(beforeCard.lines[0].sign === "-" && beforeCard.lines[1].text === "旧乙", "符号与文本按侧取");
const afterCard = cardLines(hunk(), "after");
check(afterCard.lines.length === 3 && afterCard.lines[2].no === 4, "after 卡取新增行且带新行号");
const addedOnly = hunk({
  kind: "added",
  oldRange: [4, 0],
  newRange: [5, 2],
  lines: [
    { kind: "added", newNo: 5, oldNo: null, oldText: null, newText: "新增一" },
    { kind: "added", newNo: 6, oldNo: null, oldText: null, newText: "新增二" },
  ],
});
check(cardLines(addedOnly, "before").lines.length === 0, "纯新增的 before 卡为空（视图给专门文案）");
const removedOnly = hunk({
  kind: "removed",
  oldRange: [3, 2],
  newRange: [3, 0],
  lines: [
    { kind: "removed", oldNo: 3, newNo: null, oldText: "删一", newText: null },
    { kind: "removed", oldNo: 4, newNo: null, oldText: "删二", newText: null },
  ],
});
check(cardLines(removedOnly, "after").lines.length === 0, "纯删除的 after 卡为空");

const truncated = cardLines(hunk(), "after", 1);
check(truncated.lines.length === 1 && truncated.hidden === 2, "超过上限时截断并报剩余行数");

const noText = cardLines(
  hunk({
    lines: [{ kind: "removed", oldNo: 7, newNo: null, oldText: null, newText: null }],
  }),
  "before",
);
check(noText.lines[0].text === "" && noText.lines[0].no === 7, "正文缺失时只留行号，不伪造内容");

check(rangeText(hunk(), "before") === "2-3", "区间文案：连续多行");
check(rangeText(hunk({ oldRange: [9, 1] }), "before") === "9", "区间文案：单行");
check(rangeText(pureAdd, "before") === "—", "该侧零行时给破折号");

// ── paneStatus ────────────────────────────────────────────────
const ready = session({ compiled: { before: true, after: false }, pdfFiles: { before: "/c/b.pdf", after: null } });
check(paneStatus({ session: ready, side: "before", compiling: false, dirty: 0 }).kind === "ready", "有 PDF = ready");
check(
  paneStatus({ session: ready, side: "before", compiling: true, dirty: 0 }).text === "重新编译中…",
  "重编译期间照样显示旧 PDF，只加提示",
);
check(paneStatus({ session: ready, side: "after", compiling: false, dirty: 0 }).kind === "idle", "另一侧未开始 = idle");
check(
  paneStatus({ session: ready, side: "after", compiling: true, dirty: 0 }).kind === "compiling",
  "编译中 = compiling",
);
check(
  paneStatus({ session: ready, side: "after", compiling: false, dirty: 2 }).kind === "dirty",
  "脏缓冲 = dirty（不谎报编译中）",
);

const failedSide = session({ sideErrors: { before: "精算编译失败：main.tex:3 未定义", after: null } });
const failedStatus = paneStatus({ session: failedSide, side: "before", compiling: false, dirty: 0 });
check(failedStatus.kind === "failed" && failedStatus.text.includes("main.tex:3"), "单侧失败文案就地显示");

const emptySide = session({ emptySides: { before: true, after: false } });
const emptyStatus = paneStatus({ session: emptySide, side: "before", compiling: false, dirty: 0 });
check(emptyStatus.kind === "empty" && emptyStatus.text.includes("空仓库"), "空侧给专门提示而不是编译失败");

check(
  paneStatus({ session: session({ compiled: { before: true, after: false } }), side: "before", compiling: false, dirty: 0 })
    .kind === "failed",
  "compiled 但没有 PDF 路径：如实报异常（不假装修好）",
);
check(
  paneStatus({ session: session(), side: "before", compiling: false, dirty: 0 }).kind === "idle",
  "什么都没发生时 idle",
);
const sideOrder: DiffSide[] = ["before", "after"];
check(
  sideOrder.every((s) => paneStatus({ session: ready, side: s, compiling: false, dirty: 0 }).kind !== "empty"),
  "有 PDF 时不会被空侧标记盖掉（ready 优先级最高）",
);

// ── cardPlacement ─────────────────────────────────────────────
const anchor = { page: 1, x: 100, y: 200, w: 120, h: 14 };
const roomy = cardPlacement(anchor, 1, 120, 595, 842);
check(roomy.below && roomy.top === 220, "空间够时贴在高亮块下方");
check(roomy.left === 8 && roomy.width === 595 - 16, "卡片宽度吃满页面内边距");

const bottomAnchor = { page: 1, x: 100, y: 780, w: 120, h: 14 };
const flipped = cardPlacement(bottomAnchor, 1, 120, 595, 842);
check(!flipped.below && flipped.top < 780, "页面底部放不下时翻到上方");

const tallCard = cardPlacement({ page: 1, x: 10, y: 20, w: 10, h: 10 }, 2, 2000, 595, 842);
check(tallCard.top === 8, "卡片比页面还高时仍夹在页面内（top=pad）");

// ── locatedCount ──────────────────────────────────────────────
const twoHunks = [hunk(), hunk({ id: "main.tex:9-9", oldRange: [9, 1], newRange: [10, 1] })];
const halfLocated = session({ hunks: twoHunks, anchors: { "main.tex:2-2:before": anchor } });
check(
  locatedCount(halfLocated, "before").hit === 1 && locatedCount(halfLocated, "before").total === 2,
  "已定位计数按可查行统计",
);
const withZero = session({ hunks: [atStart], anchors: {} });
check(locatedCount(withZero, "before").total === 0, "该侧无对应行的 hunk 不计入分母");

// ── isTexSource：只有 TeX 源文件才做 PDF 对照 ──────────────────
check(isTexSource("main.tex") && isTexSource("chap/绪论.tex"), "常见 .tex 路径参与对照");
check(isTexSource("MAIN.TEX"), "扩展名大小写不敏感");
check(isTexSource("main.ltx"), ".ltx 也是 TeX 源文件");
check(isTexSource("  main.tex  "), "首尾空白不影响判定");
for (const p of [
  "build/main.log",
  "build/main.pdf",
  "build/main.synctex.gz",
  "refs.bib",
  "main.aux",
  ".ltex/config.json",
  "main.tex.bak",
  "",
]) {
  check(!isTexSource(p), `不做对照：${p || "(空路径)"}`);
}
check(!isTexSource(null) && !isTexSource(undefined), "缺路径按「不做对照」处理，不抛错");

console.log(`\nD3 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
