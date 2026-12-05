// Preview 内嵌差异流 · 纯逻辑单测：词级高亮 / 会话→对照块组装 / 页切片与插卡
// 运行：node --experimental-strip-types scripts/diff-stream.test.ts
import {
  buildDiffStream,
  wordDiffLines,
  bandPageText,
  sessionMatchesPreview,
  pageDiffCuts,
  isPreambleHunk,
  visibleHunks,
} from "../src/preview/diffStreamModel.ts";
import type { ReviewSession, SourceHunk, DiffLine, PdfRegion } from "../src/types/diff.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

function line(kind: DiffLine["kind"], oldNo: number | null, newNo: number | null, oldText: string | null, newText: string | null): DiffLine {
  return { kind, oldNo, newNo, oldText, newText };
}

function hunk(id: string, lines: DiffLine[]): SourceHunk {
  return {
    id,
    file: "main.tex",
    oldRange: [10, lines.filter((l) => l.kind !== "added").length],
    newRange: [10, lines.filter((l) => l.kind !== "removed").length],
    kind: "modified",
    lines,
  };
}

function session(hunks: SourceHunk[]): ReviewSession {
  return {
    id: "git:worktree-vs-head:main.tex",
    root: "E:/test",
    path: "main.tex",
    untracked: false,
    meta: {
      source: "git",
      baseLabel: "暂存区",
      targetLabel: "工作区",
      generatedAt: "2026-01-01T00:00:00Z",
      stage: "precise",
      endpoint: "worktree-vs-head",
    },
    hunks,
    regions: [],
    crops: {},
    marks: {},
    pdfs: { before: null, after: null },
    pdfFiles: { before: null, after: null },
    compiled: { before: true, after: true },
    matDirs: { before: null, after: null },
    anchors: {},
    sideErrors: { before: null, after: null },
    emptySides: { before: false, after: false },
    preciseError: null,
    error: null,
  };
}

console.log("=== 词级高亮 ===");
{
  const { before, after } = wordDiffLines(
    [{ sign: "-", no: 10, text: "你好，Zetla！本文档由 ctex 模板生成。" }],
    [{ sign: "+", no: 10, text: "你好，Zetla！本文档由 ctex 模板生成，测试改动。" }],
  );
  const bChanged = before[0].words.filter((w) => w.changed).map((w) => w.text).join("");
  const aChanged = after[0].words.filter((w) => w.changed).map((w) => w.text).join("");
  check(bChanged === "", `纯追加：修改前无删词（实际 ${JSON.stringify(bChanged)}）`);
  check(aChanged.includes("测试改动"), `纯追加：修改后高亮新词（实际 ${JSON.stringify(aChanged)}）`);
}
{
  const { before, after } = wordDiffLines(
    [{ sign: "-", no: 3, text: "算法 alpha = 1" }],
    [{ sign: "+", no: 3, text: "算法 alpha = 2" }],
  );
  const bChanged = before[0].words.filter((w) => w.changed).map((w) => w.text).join("");
  const aChanged = after[0].words.filter((w) => w.changed).map((w) => w.text).join("");
  check(bChanged === "1", `替换：修改前高亮旧值（实际 ${JSON.stringify(bChanged)}）`);
  check(aChanged === "2", `替换：修改后高亮新值（实际 ${JSON.stringify(aChanged)}）`);
}
{
  const { before, after } = wordDiffLines([], [{ sign: "+", no: 5, text: "全文新增" }]);
  check(before.length === 0, "纯新增侧：空 band 无行（组件据此显示占位文案）");
  check(after[0].words.every((w) => w.changed), "纯新增侧：所有词高亮");
}

console.log("=== 会话 → 流 ===");
{
  const h = hunk("h1", [
    line("context", 10, 10, "引言", "引言"),
    line("removed", 11, null, "旧句。", null),
    line("added", null, 11, null, "新句。"),
  ]);
  const s = session([h]);
  const model = buildDiffStream(s);
  check(model.length === 1, "一处 hunk → 一块");
  check(model[0].index === 1, "index 从 1 开始");
  check(model[0].before.hasLines && model[0].after.hasLines, "两侧都有源码行");
  check(model[0].before.crop === null && model[0].after.crop === null, "无裁剪图时为 null");
  check(model[0].before.page === null, "无 region 时页码 null");
  check(bandPageText(model[0].before) === "无对应位置", "无页码文案");
  check(bandPageText(model[0].after) === "未定位", "after 无页码文案");
  check(model[0].before.lines[0].sign === "-" && model[0].after.lines[0].sign === "+", "行符号保持");
}
{
  const h = hunk("h2", [line("added", null, 20, null, "纯新增内容")]);
  const s = session([h]);
  s.crops["h2:after"] = "data:image/png;base64,AAAA";
  s.regions = [
    {
      id: "h2",
      hunkId: "h2",
      kind: "added",
      before: null,
      after: { page: 3, x: 10, y: 20, width: 100, height: 12 },
      typeset: true,
      sourceHint: { file: "main.tex", line: 20 },
    },
  ];
  const model = buildDiffStream(s);
  check(model[0].after.crop === s.crops["h2:after"], "after 裁剪图取自会话");
  check(model[0].after.page === 3 && bandPageText(model[0].after) === "第 3 页", "页码来自 region");
  check(model[0].after.ptW === 106, "band 带 ptW（region 宽 + 两侧 pad），供裁图按页面缩放显示");
  check(model[0].before.ptW === null, "纯新增侧无 region 矩形 → ptW null");
  check(!model[0].before.hasLines, "纯新增无 before 行");

  // 页缘夹取：region 顶到页右缘时 ptW 必须按 clipGeometry 的同一规则夹进页界，
  // 否则 img 显示宽 > 裁剪内容宽，250% 缩放下裁图文字被拉伸变形
  const s3 = session([h]);
  s3.regions = [
    {
      id: "h2",
      hunkId: "h2",
      kind: "added",
      before: null,
      after: { page: 3, x: 590, y: 20, width: 30, height: 12 },
      typeset: true,
      sourceHint: { file: "main.tex", line: 20 },
    },
  ];
  check(buildDiffStream(s3)[0]!.after.ptW === 36,
    "无 pageW 时退回未夹取值（rect.width + 2×pad = 36）");
  check(buildDiffStream(s3, 612)[0]!.after.ptW === 25,
    "pageW=612 时右侧被夹到页界：ptW = min(612, x+w+pad) − max(0, x−pad) = 25");
}
{
  const model = buildDiffStream(session([]));
  check(model.length === 0, "空会话 → 空流");
}

console.log("=== 预览会话匹配（防误显示）===");
{
  const s = session([]);
  const ok = { path: "main.tex", endpoint: "worktree-vs-head" as const };
  check(sessionMatchesPreview(s, ok), "path + endpoint 一致 → 显示差异流");
  check(!sessionMatchesPreview(s, { ...ok, path: "other.tex" }), "path 不同 → 不显示");
  check(!sessionMatchesPreview(s, { ...ok, endpoint: "index-vs-head" }), "endpoint 不同 → 不显示");
  check(!sessionMatchesPreview(s, { ...ok, commit: "abc123" }), "commit 视角（v1 diff）→ 不显示");
  check(!sessionMatchesPreview(null, ok), "无会话 → 不显示");
  check(!sessionMatchesPreview(s, null), "无 diff buffer → 不显示");

  // U2b：提交 PDF 对照带 commit + sessionId，必须放行；id 不一致仍要拒绝
  const cs: ReviewSession = {
    ...s,
    id: "git:commit-vs-parent:aaa:bbb:main.tex",
    meta: { ...s.meta, endpoint: "commit-vs-parent" },
  };
  const commitInput = {
    path: "main.tex",
    endpoint: "commit-vs-parent" as const,
    commit: "bbb",
    sessionId: cs.id,
  };
  check(sessionMatchesPreview(cs, commitInput), "U2b 提交会话（带 sessionId）→ 显示差异流");
  check(
    !sessionMatchesPreview(cs, { ...commitInput, sessionId: "other" }),
    "U2b 会话 id 不一致 → 不显示",
  );
  check(
    !sessionMatchesPreview(cs, { ...commitInput, endpoint: "worktree-vs-head" }),
    "U2b 端点不一致 → 不显示",
  );
  check(
    !sessionMatchesPreview(s, { ...commitInput, endpoint: "worktree-vs-head" }),
    "普通会话不能被提交 sessionId 顶替",
  );
}

console.log("=== 页切片 + 原位插卡 ===");
function region(hunkId: string, before: PdfRegion["before"], after: PdfRegion["after"]): PdfRegion {
  return {
    id: hunkId,
    hunkId,
    kind: before && after ? "modified" : after ? "added" : "removed",
    before,
    after,
    typeset: true,
    sourceHint: null,
  };
}
{
  const h1 = hunk("h1", [line("removed", 22, null, "旧", null), line("added", null, 22, null, "新")]);
  const h2 = hunk("h2", [line("added", null, 40, null, "又一处")]);
  const h3 = hunk("h3", [line("removed", 60, null, "删掉", null)]);
  const s = session([h1, h2, h3]);
  s.regions = [
    region(h1.id, { page: 1, x: 60, y: 100, width: 220, height: 12 }, { page: 1, x: 60, y: 100, width: 220, height: 12 }),
    region(h2.id, null, { page: 1, x: 60, y: 200, width: 220, height: 12 }),
    region(h3.id, { page: 2, x: 60, y: 300, width: 200, height: 12 }, null),
  ];
  s.crops[`${h1.id}:after`] = "svg:h1";
  s.crops[`${h2.id}:after`] = "svg:h2";
  const cuts = pageDiffCuts(s, 595, 10);
  const page1 = cuts.get(1)!;
  check(page1.length === 2, "两处不相邻的 after 改动 → 两个缺口");
  check(page1[0]!.top === 97 && page1[0]!.bottom === 115,
    "缺口 = after 矩形上下各外扩裁剪 pad（100−3 .. 100+12+3）");
  check(page1[0]!.blocks[0]!.hunk.id === "h1", "缺口里是第一处改动");
  check(page1[1]!.blocks.map((b) => b.hunk.id).join(",") === "h2,h3",
    "纯删除没有 after 矩形 → 挂到前一处缺口，不单独挖页");
  check(page1[1]!.top === 197 && page1[1]!.bottom === 215, "第二处缺口用 h2 的 after 矩形");
  check(cuts.get(2) === undefined, "没有 after 的删除不会在自己那页挖缺口");
}
{
  const h1 = hunk("h1", [line("added", null, 20, null, "一")]);
  const h2 = hunk("h2", [line("added", null, 30, null, "二")]);
  const s = session([h1, h2]);
  s.regions = [
    region(h1.id, null, { page: 1, x: 60, y: 100, width: 100, height: 12 }),
    region(h2.id, null, { page: 1, x: 60, y: 200, width: 100, height: 12 }),
  ];
  // h1 裁图就绪；h2 有 after 矩形但裁图失败。位置仍按 h2 自己的矩形原位插入，
  // 不挖掉正文，也绝不把卡片踢回页首或前一处。
  s.crops[`${h1.id}:after`] = "svg:h1";
  const cuts = pageDiffCuts(s, 595, 10);
  const page1 = cuts.get(1)!;
  check(page1.length === 2, "after 有矩形但裁图缺失 → 仍在该处零高度插入");
  check(page1[1]!.blocks.map((b) => b.hunk.id).join(",") === "h2", "缺图卡用自己的落点");
  check(page1[1]!.top === 197 && page1[1]!.bottom === 197, "缺图不挖页（top === bottom）");
}
{
  const h1 = hunk("h1", [line("added", null, 20, null, "一")]);
  const h2 = hunk("h2", [line("added", null, 30, null, "二")]);
  const s = session([h1, h2]);
  s.regions = [
    region(h1.id, null, { page: 1, x: 60, y: 100, width: 100, height: 12 }),
    region(h2.id, null, { page: 1, x: 60, y: 110, width: 100, height: 12 }),
  ];
  s.crops[`${h1.id}:after`] = "svg:h1";
  s.crops[`${h2.id}:after`] = "svg:h2";
  const cuts = pageDiffCuts(s, 595, 10);
  const page1 = cuts.get(1)!;
  check(page1.length === 1, "同页重叠/相邻的缺口并成一个");
  check(page1[0]!.top === 97 && page1[0]!.bottom === 125, "合并后的缺口覆盖两处矩形");
  check(page1[0]!.blocks.length === 2, "合并缺口里保留两处改动，决策互不粘连");
}
{
  const h1 = hunk("h1", [line("added", null, 20, null, "一")]);
  const s = session([h1]);
  s.regions = [region(h1.id, null, { page: 3, x: 60, y: 100, width: 100, height: 12 })];
  s.crops[`${h1.id}:after`] = "svg:h1";
  const cuts = pageDiffCuts(s, 595, 2);
  check(cuts.get(1)!.length === 1 && cuts.get(1)![0]!.top === 0 && cuts.get(1)![0]!.bottom === 0,
    "after 页超出实际页数 → 退到第 1 页页首，只插卡不挖页");
  check(cuts.get(3) === undefined, "不会给不存在的页造缺口");
}
{
  const h = hunk("body", [line("added", null, 22, null, "正文")]);
  const s = session([h]);
  s.regions = [region(h.id, null, { page: 1, x: 60, y: 100, width: 220, height: 12 })];
  s.crops[`${h.id}:after`] = "svg";
  const band = buildDiffStream(s, 595)[0]!;
  check(band.after.ptX === 57, "band 带 ptX（region x − 裁剪 pad），卡片据此对齐版心");
  s.regions = [region(h.id, null, { page: 1, x: 2, y: 100, width: 220, height: 12 })];
  check(buildDiffStream(s, 595)[0]!.after.ptX === 0, "靠页缘时 ptX 夹到 0");
}

console.log("=== 导言区过滤 ===");
{
  const pkg = hunk("pkg", [line("added", null, 18, null, "\\usepackage{graphicx}")]);
  const title = hunk("title", [line("added", null, 19, null, "\\title{未命名文档}")]);
  const author = hunk("author", [line("removed", 20, null, "\\author{张三}", null)]);
  const begin = hunk("begin", [line("added", null, 22, null, "\\begin{document}")]);
  const body = hunk("body", [line("added", null, 23, null, "这是正文里的中文改动。")]);
  const mixed = hunk("mixed", [
    line("added", null, 24, null, "\\setlength{\\parindent}{0pt}"),
    line("added", null, 25, null, "正文也有改动"),
  ]);
  check(isPreambleHunk(pkg), "\\usepackage 改动判为导言区");
  check(isPreambleHunk(title), "\\title 改动判为导言区");
  check(isPreambleHunk(author), "\\author 删除判为导言区");
  check(isPreambleHunk(begin), "\\begin{document} 本身判为导言区");
  check(!isPreambleHunk(body), "正文改动不过滤");
  check(!isPreambleHunk(mixed), "配置 + 正文混合时保留");

  const s = session([pkg, title, body, mixed]);
  check(visibleHunks(s).length === 2, "只保留正文 hunk");
  check(visibleHunks(s)[0]!.id === "body", "保留顺序不变");
  const stream = buildDiffStream(s);
  check(stream.length === 2 && stream[0]!.index === 1, "流序号按可见卡重新编号");
  check(session([pkg, title]).hunks.length === 2 && buildDiffStream(session([pkg, title])).length === 0,
    "全是导言区改动 → 空流");
}

console.log("=== 正文只渲染排版图 ===");
{
  const h = hunk("body", [
    line("removed", 22, null, "旧正文", null),
    line("added", null, 22, null, "新正文"),
  ]);
  const s = session([h]);
  const without = buildDiffStream(s)[0]!;
  check(without.before.render === "pending" && without.after.render === "pending",
    "无裁图时两侧都进占位，不回退源码行");
  check(without.before.lines.length > 0 && without.after.lines.length > 0,
    "源码行仍留在模型里（供词级差分与空侧判断），但不经 render 字段进入卡片");

  s.crops[`${h.id}:after`] = "data:image/svg+xml;charset=utf-8,<svg/>";
  const withCrop = buildDiffStream(s)[0]!;
  check(withCrop.after.render === "crop" && withCrop.before.render === "pending",
    "哪侧有排版图哪侧进裁图分支，另一侧仍是占位");
}

console.log("=== band 携带词级标记 ===");
{
  const h = hunk("body", [line("removed", 22, null, "旧", null), line("added", null, 22, null, "新")]);
  const s = session([h]);
  check(buildDiffStream(s)[0]!.before.marks.length === 0 && buildDiffStream(s)[0]!.after.marks.length === 0,
    "无 marks 时 band 空数组兜底");
  s.marks[`${h.id}:after`] = [{ left: 10, top: 25, width: 20, height: 50 }];
  const stream = buildDiffStream(s);
  check(stream[0]!.after.marks.length === 1 && stream[0]!.before.marks.length === 0,
    "哪侧有标记哪侧带出，另一侧仍空");
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} ${total - failures}/${total}`);
if (failures > 0) process.exit(1);
