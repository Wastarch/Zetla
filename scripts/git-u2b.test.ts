// Git 工作台 · U2b 纯逻辑单测：提交 PDF 对照的会话键 / 标签 / 文件选择 / 只读守卫。
// 运行：node --experimental-strip-types scripts/git-u2b.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）。
import {
  COMMIT_DIFF_ENDPOINT,
  buildCommitDiffPayload,
  commitDiffBadge,
  commitDiffLabels,
  commitDiffSessionId,
  isCommitDiffEndpoint,
  pickCommitPdfFile,
} from "../src/diff/commitDiffModel.ts";
import { hunkActions } from "../src/diff/actionModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string): void {
  total++;
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}
function eq<T>(got: T, want: T, msg: string): void {
  check(Object.is(got, want), `${msg}（得到 ${String(got)}，期望 ${String(want)}）`);
}
function deepEq(got: unknown, want: unknown, msg: string): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(a === b, `${msg}（得到 ${a}，期望 ${b}）`);
}

const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "cccccccccccccccccccccccccccccccccccccccc";

// ── 端点与会话键 ────────────────────────────────────────────────
eq(COMMIT_DIFF_ENDPOINT, "commit-vs-parent", "端点字符串与 Rust 对齐");
check(isCommitDiffEndpoint(COMMIT_DIFF_ENDPOINT), "识别提交端点");
check(!isCommitDiffEndpoint("worktree-vs-head"), "工作区端点不是提交端点");
check(!isCommitDiffEndpoint(undefined), "空值不是提交端点");

const idAB = commitDiffSessionId({ path: "main.tex", baseOid: A, targetOid: B });
eq(idAB, `git:commit-vs-parent:${A}:${B}:main.tex`, "会话 id 格式");
eq(
  idAB,
  commitDiffSessionId({ path: "main.tex", baseOid: A, targetOid: B }),
  "同输入稳定",
);
check(
  idAB !== commitDiffSessionId({ path: "main.tex", baseOid: A, targetOid: C }),
  "换目标提交必须换会话",
);
check(
  idAB !== commitDiffSessionId({ path: "main.tex", baseOid: B, targetOid: B }),
  "换父提交必须换会话",
);
check(
  idAB !== commitDiffSessionId({ path: "chap/main.tex", baseOid: A, targetOid: B }),
  "换文件必须换会话",
);
check(
  idAB !== commitDiffSessionId({ path: "main.tex", baseOid: "", targetOid: B }),
  "根提交用 root 占位，不能与忘传 base 的会话撞键",
);
eq(
  commitDiffSessionId({ path: "main.tex", baseOid: "", targetOid: B }),
  `git:commit-vs-parent:root:${B}:main.tex`,
  "根提交 base 占位文案",
);
check(
  idAB.startsWith("git:"),
  "沿用 git 会话前缀（与端点字符串一起区分来源）",
);

// ── 两侧标签 ────────────────────────────────────────────────────
deepEq(commitDiffLabels(A, B), { baseLabel: `父提交 ${A.slice(0, 7)}`, targetLabel: `提交 ${B.slice(0, 7)}` }, "非根提交标签");
deepEq(commitDiffLabels("", B), { baseLabel: "根提交（空树）", targetLabel: `提交 ${B.slice(0, 7)}` }, "根提交标签明确写空树");
deepEq(commitDiffLabels(null, B), { baseLabel: "根提交（空树）", targetLabel: `提交 ${B.slice(0, 7)}` }, "base 为 null 也当根提交");
eq(commitDiffBadge(A, B), `提交 ${B.slice(0, 7)}`, "徽章显示目标提交短哈希");

// ── 文件可办别 ──────────────────────────────────────────────────
deepEq(
  pickCommitPdfFile([
    { path: "refs.bib", binary: false },
    { path: "fig/a.png", binary: true },
    { path: "chap/part.tex", binary: false },
  ]),
  { path: "chap/part.tex" },
  "跳过 bib/图片，挑第一个 TeX 文件",
);
deepEq(
  pickCommitPdfFile([{ path: "main.LTX", binary: false }]),
  { path: "main.LTX" },
  "大写扩展名同样可识别",
);
eq(pickCommitPdfFile([{ path: "build/main.log", binary: false }]), null, "非 TeX 不给 PDF 入口");
eq(pickCommitPdfFile([]), null, "空提交不给 PDF 入口");
eq(pickCommitPdfFile([{ path: "main.tex", binary: true }]), null, "二进制 tex 不给入口");

// ── DiffTab 载荷 ────────────────────────────────────────────────
deepEq(
  buildCommitDiffPayload({ path: "main.tex", baseOid: A, targetOid: B }),
  {
    path: "main.tex",
    staged: false,
    untracked: false,
    text: "",
    commit: B,
    endpoint: COMMIT_DIFF_ENDPOINT,
    sessionId: idAB,
    baseOid: A,
    targetOid: B,
  },
  "提交 PDF 载荷带全端点/oid/sessionId",
);
eq(
  buildCommitDiffPayload({ path: "main.tex", baseOid: "", targetOid: B }).baseOid,
  "",
  "根提交 baseOid 为空串",
);

// ── hunk 操作守卫：历史快照只读 ────────────────────────────────
const commitActions = hunkActions({
  source: "git",
  endpoint: COMMIT_DIFF_ENDPOINT,
  untracked: false,
});
eq(commitActions.stage, false, "提交会话禁止暂存此块");
eq(commitActions.restore, false, "提交会话禁止还原此块");
check(!!commitActions.reason && commitActions.reason.includes("历史快照"), "给出置灰原因");
const worktree = hunkActions({ source: "git", endpoint: "worktree-vs-head", untracked: false });
eq(worktree.stage, true, "工作区端点仍可暂存（无回归）");
eq(worktree.restore, true, "工作区端点仍可还原");
const index = hunkActions({ source: "git", endpoint: "index-vs-head", untracked: false });
eq(index.stage, false, "已暂存端点仍不可再次暂存");
eq(index.restore, true, "已暂存端点仍可取消暂存");

console.log(`git-u2b: ${total - failures}/${total} passed`);
if (failures > 0) process.exit(1);
