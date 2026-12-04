// Preview 内嵌差异流 · 纯逻辑单测：词级高亮 / 会话→对照块组装 / 裁剪图与页码
// 运行：node --experimental-strip-types scripts/diff-stream.test.ts
import {
  buildDiffStream,
  wordDiffLines,
  bandPageText,
  sessionMatchesPreview,
  inlinePlacement,
  placementFromRect,
  inlineDiffItems,
  groupInlineDiffs,
  isPreambleHunk,
  visibleHunks,
} from "../src/preview/diffStreamModel.ts";
import type { ReviewSession, SourceHunk, DiffLine } from "../src/types/diff.ts";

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

console.log("=== 整页原位条带落点 ===");
{
  const h = hunk("h-inline", [line("added", 10, 10, null, "新增行")]);
  const s = session([h]);
  s.regions = [
    {
      id: "r1",
      hunkId: h.id,
      kind: "modified",
      before: null,
      after: { page: 2, x: 72, y: 240, width: 80, height: 14 },
      typeset: true,
      sourceHint: null,
    },
  ];
  const p = inlinePlacement(s, h.id, 612);
  check(!!p && p.page === 2 && p.y === 240, "优先用 region.after 的页码与 y");
  check(!!p && p.x === 0 && p.width === 612, "卡片与纸张同宽：x=0、width=pageW");
  check(!!p && p.height >= 14, "最小高度保留改动矩形高度");

  const s2 = session([h]);
  s2.anchors[`${h.id}:after`] = { page: 1, x: 60, y: 100, w: 30, h: 8 };
  const p2 = inlinePlacement(s2, h.id, 612);
  check(!!p2 && p2.page === 1 && p2.y === 100, "无 region.after 时退回 Synctex 锚点");
  check(inlinePlacement(s2, "missing", 612) === null, "无 region / 锚点 → 不硬塞框");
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

console.log("=== PDF 原位内嵌 ===");
{
  const h1 = hunk("h1", [line("removed", 22, null, "旧", null), line("added", null, 22, null, "新")]);
  const h2 = hunk("h2", [line("added", null, 40, null, "又一处")]);
  const h3 = hunk("h3", [line("removed", 60, null, "删掉", null)]);
  const s = session([h1, h2, h3]);
  s.regions = [
    { id: h1.id, hunkId: h1.id, kind: "modified", before: { page: 1, x: 60, y: 100, width: 200, height: 12 }, after: { page: 1, x: 60, y: 100, width: 220, height: 12 }, typeset: true, sourceHint: null },
    { id: h2.id, hunkId: h2.id, kind: "added", before: null, after: { page: 1, x: 60, y: 116, width: 220, height: 12 }, typeset: false, sourceHint: null },
    { id: h3.id, hunkId: h3.id, kind: "removed", before: { page: 2, x: 60, y: 200, width: 200, height: 12 }, after: null, typeset: true, sourceHint: null },
  ];
  const items = inlineDiffItems(s, 595);
  check(items.length === 3, "三处 hunk 都落到原位条目");
  check(items[0]!.page === 1 && items[0]!.y === 100, "优先用 after 侧矩形");
  check(items[2]!.page === 2, "纯删除没有 after 时退回 before 页码");

  const groups = groupInlineDiffs(items.filter((i) => i.page === 1));
  check(groups.length === 1 && groups[0]!.items.length === 2, "同页相邻改动并成一张卡，避免压叠");
  check(groups[0]!.y === 100 && groups[0]!.x === 0 && groups[0]!.width === 595,
    "合并组从最上方改动开始、铺满纸宽");
  check(groupInlineDiffs(items).length === 2, "跨页改动不合并");
  check(groupInlineDiffs([]).length === 0, "空输入安全");

  // 全纸宽定位：任何缩放档位下卡片右缘 = 纸右缘，不会越界，也不会比纸窄
  const edge = placementFromRect({ page: 1, x: 520, y: 100, width: 80, height: 12 }, 595);
  check(edge.x === 0 && edge.width === 595, "靠右锚点同样铺满纸宽（x=0）");
  check(placementFromRect({ page: 1, x: -30, y: 100, width: 80, height: 12 }, 595).x === 0,
    "越界左锚点夹到页首");
  check(placementFromRect({ page: 1, x: 100, y: 100, width: 10, height: 2 }, 595).height >= 12,
    "极薄锚点给最小可见高度");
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
