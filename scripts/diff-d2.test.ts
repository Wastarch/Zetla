// Diff 审阅 · D2 纯逻辑单测：编译结果并回会话 / 阶段文案 / 空侧与进度行
// 运行：node --experimental-strip-types scripts/diff-d2.test.ts
import {
  applyCompileResult,
  emptySideText,
  progressLine,
  markSideEmpty,
  refineComplete,
  refineErrorText,
  stageLabel,
} from "../src/diff/refineModel.ts";
import type { CompileResult } from "../src/types/compile.ts";
import type { ReviewSession } from "../src/types/diff.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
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
    hunks: [],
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
    error: null,
    ...over,
  };
}

function ok(pdf: string): CompileResult {
  return { status: "ok", pdfPath: pdf, errors: [], passes: 2, durationMs: 1800 };
}

function failed(over: Partial<CompileResult> = {}): CompileResult {
  return {
    status: "error",
    errors: [
      {
        file: "chap/intro.tex",
        line: 42,
        severity: "error",
        raw: "! Undefined control sequence.",
        readable: "未定义的控制序列",
      },
    ],
    passes: 1,
    durationMs: 900,
    ...over,
  };
}

// ── refineErrorText ────────────────────────────────────────────
check(refineErrorText(ok("/c/a.pdf")) === null, "成功不给错误文案");
check(refineErrorText({ ...failed(), status: "cancelled" }) === "精算编译已取消", "取消有独立文案");
const withPos = refineErrorText(failed()) ?? "";
check(withPos.includes("chap/intro.tex:42"), "错误文案带文件:行号");
check(withPos.includes("未定义的控制序列"), "优先用可读文案");
const onlyRaw = refineErrorText(
  failed({ errors: [{ file: "main.tex", line: 0, severity: "error", raw: "! Emergency stop.", readable: "" }] }),
) ?? "";
check(onlyRaw.includes("Emergency stop") && !onlyRaw.includes("main.tex:0"), "无可读文案退回 raw；行号 0 不展示");
const noErr = refineErrorText(failed({ errors: [], logPath: "/c/main.log" })) ?? "";
check(noErr.includes("日志"), "无结构化错误时指向日志");
check(refineErrorText(failed({ errors: [], logPath: undefined })) === "精算编译失败", "啥都没有时给最小文案");
const warnOnly = refineErrorText(
  failed({
    errors: [{ file: "main.tex", line: 3, severity: "warning", raw: "w", readable: "未定义引用" }],
  }),
) ?? "";
check(warnOnly.includes("未定义引用"), "只有 warning 时也如实展示（不是静默成功）");

// ── applyCompileResult ─────────────────────────────────────────
const okBefore = applyCompileResult(session(), "before", ok("/cache/before.pdf"));
check(okBefore.compiled.before && !okBefore.compiled.after, "单侧成功只点亮该侧");
check(okBefore.pdfFiles.before === "/cache/before.pdf", "记录该侧 PDF 路径");
check(okBefore.meta.stage === "refining", "两端未齐时阶段不跳");
check(okBefore.error === null, "成功不清除既有正常状态");

const bothOk = applyCompileResult(okBefore, "after", ok("/cache/after.pdf"));
check(refineComplete(bothOk), "两侧齐了 refineComplete=true");
check(bothOk.pdfFiles.after === "/cache/after.pdf" && bothOk.pdfFiles.before === "/cache/before.pdf", "两侧路径各记各的（不互相覆盖）");
check(bothOk.meta.stage === "refining", "两侧编译完仍是 refining（precise 要等词级比对）");
check(stageLabel(bothOk) === "已编译 · 待比对", "徽章不谎报「精算中」");

const failedAfter = applyCompileResult(okBefore, "after", failed());
check(!failedAfter.compiled.after, "失败侧不点亮");
check(failedAfter.pdfFiles.after === null, "失败侧清空 PDF 路径");
check(failedAfter.meta.stage === "coarse", "失败后阶段回退 coarse（粗结果保留）");
check((failedAfter.error ?? "").includes("chap/intro.tex:42"), "失败文案挂到会话 error");
check(failedAfter.hunks.length === 0 && failedAfter.pdfFiles.before === "/cache/before.pdf", "粗结果与另一侧成功产物都保留");

const retryOk = applyCompileResult(failedAfter, "after", ok("/cache/after2.pdf"));
check(refineComplete(retryOk) && retryOk.pdfFiles.after === "/cache/after2.pdf", "重试成功覆盖该侧产物");
check(retryOk.meta.stage === "refining", "重试成功后阶段回到 refining");
check((retryOk.error ?? "").includes("chap/intro.tex"), "重试成功不悄悄吞掉上一次失败（由 refine 入口清 error）");

const cancelled = applyCompileResult(session(), "before", { ...failed(), status: "cancelled" });
check(cancelled.meta.stage === "coarse" && cancelled.error === "精算编译已取消", "取消同样降级并有文案");

// D3：单侧错误各记各的（两个窗格分别显示自己的失败）
check((failedAfter.sideErrors.after ?? "").includes("chap/intro.tex"), "失败写进该侧 sideErrors");
check(failedAfter.sideErrors.before === null, "另一侧的错误不被牵连");
check(okBefore.sideErrors.before === null, "成功侧 sideErrors 为空");
check(
  applyCompileResult({ ...okBefore, sideErrors: { before: "旧错", after: null } }, "before", ok("/c/b.pdf"))
    .sideErrors.before === null,
  "重试成功清掉该侧旧错误",
);

// D3：空侧标记（不编译，窗格给可读提示）
const emptyBefore = markSideEmpty(session({ compiled: { before: true, after: false } }), "before");
check(emptyBefore.emptySides.before, "空侧被标记");
check(!emptyBefore.compiled.before && emptyBefore.pdfFiles.before === null, "空侧清掉旧产物（避免显示上一轮的 PDF）");
check(emptyBefore.sideErrors.before === null, "空侧不算编译失败");
const revived = applyCompileResult(emptyBefore, "before", ok("/c/new.pdf"));
check(!revived.emptySides.before && revived.compiled.before, "该侧重新有内容后空侧标记被清掉");

const precise = applyCompileResult(session({ meta: { ...session().meta, stage: "precise" } }), "before", failed());
check(precise.meta.stage === "precise", "已到 precise 的会话不因一次失败被拉回 coarse（避免闪烁）");

// ── stageLabel / emptySideText / progressLine ─────────────────
check(stageLabel(session()) === "精算中", "refining 且未齐 = 精算中");
check(stageLabel(session({ meta: { ...session().meta, stage: "coarse" } })) === "粗结果", "coarse 文案");
check(stageLabel(session({ meta: { ...session().meta, stage: "precise" } })) === "精确", "precise 文案");
{
  // 一侧为空（新增/删除整个文件）：另一侧编译完就是终态，不能一直显示「精算中」
  const oneSide = session({
    emptySides: { before: true, after: false },
    compiled: { before: false, after: true },
  });
  check(stageLabel(oneSide) === "已编译 · 单侧对照", "单侧空 + 另一侧已编译 = 单侧对照");
}

check(emptySideText("before").includes("修改前"), "空 before 提示指向「修改前」");
check(emptySideText("after").includes("修改后"), "空 after 提示指向「修改后」");
check(progressLine("xelatex · -interaction=nonstopmode   \n") === "xelatex · -interaction=nonstopmode", "进度行去尾部空白");
check(progressLine("") === "", "空行仍是空行");

console.log(`\nD2 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
