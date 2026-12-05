// Git 客户端集成 · G0 纯逻辑单测：porcelain v2 -z 解析
// 运行：node --experimental-strip-types scripts/git-p0.test.ts
// 只 import 无 @/ 别名的 statusModel.ts（相对 import 带 .ts 后缀）
import {
  isConflictXY,
  parsePorcelain,
  statusSnapshot,
} from "../src/modules/git/statusModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

// ── 分支头行 ────────────────────────────────────────────────
const heads =
  "# branch.oid abc123\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -3\0";
const branch = parsePorcelain(heads);
check(branch.branch === "main", "branch.head → main");
check(branch.oid === "abc123", "branch.oid 解析");
check(branch.upstream === "origin/main", "branch.upstream 解析");
check(branch.ahead === 2 && branch.behind === 3, "branch.ab +2 -3 解析");
check(branch.clean && branch.staged.length === 0, "只有头行 → clean");

const detached = parsePorcelain("# branch.oid deadbeef\0# branch.head (detached)\0");
check(detached.detached && detached.branch === null, "(detached) → 分离 HEAD");
check(detached.oid === "deadbeef", "分离 HEAD 仍保留 oid");

// ── 变更记录 ────────────────────────────────────────────────
const records =
  heads +
  "1 .M N... 100644 100644 100644 h1 h1 src/main.tex\0" + // 工作区改
  "1 M. N... 100644 100644 100644 h2 h2 chapter 1.tex\0" + // 已暂存，路径含空格
  "1 MM N... 100644 100644 100644 h3 h3 both.tex\0" + // 两边都改
  "2 R. N... 100644 100644 100644 h4 h4 R100 new name.tex\0old name.tex\0" + // 重命名
  "? untracked fig.png\0" +
  "! ignored.aux\0";
const snap = parsePorcelain(records);
check(snap.changes.length === 2, "工作区改动 2 条（.M + MM）");
check(snap.staged.length === 3, "暂存 3 条（M. + MM + R）");
check(snap.untracked.length === 1 && snap.untracked[0].path === "untracked fig.png", "未跟踪含空格路径");
check(!snap.clean, "有变更 → clean=false");
check(snap.staged.some((e) => e.path === "chapter 1.tex"), "路径含空格不被截断");
check(snap.staged.some((e) => e.path === "both.tex"), "MM 同入 staged");
const renamed = snap.staged.find((e) => e.path === "new name.tex");
check(!!renamed && renamed.oldPath === "old name.tex", "2 类记录下一条为原路径");
check(renamed?.index === "R", "重命名 index=R");
check(snap.staged.every((e) => e.index !== "!"), "! 忽略记录不进列表");

// ── 冲突 ────────────────────────────────────────────────────
check(isConflictXY("UU") && isConflictXY("AA"), "UU/AA 判为冲突");
check(!isConflictXY("M.") && !isConflictXY("??"), "普通状态不判冲突");
const conflicted = parsePorcelain(
  "u UU N... 100644 100644 100644 100644 h1 h2 h3 hX conflict.tex\0",
);
check(conflicted.conflicts.length === 1 && conflicted.conflicts[0].path === "conflict.tex", "u 记录 → 冲突分组");
check(!conflicted.staged.length && !conflicted.changes.length, "u 记录不重复进其它分组");

// ── 未跟踪仅限文件（目录条目不进列表） ──────────────────────
const dirSnap = parsePorcelain(
  "? figures/\0? figures/a.png\0? .latex/config.json\0? nested-repo/\0",
);
check(
  dirSnap.untracked.length === 2 &&
    dirSnap.untracked.map((e) => e.path).join("|") === "figures/a.png|.latex/config.json",
  "未跟踪只列文件：尾斜杠目录被忽略，目录内文件保留",
);

// ── 回执包装 ────────────────────────────────────────────────
const wrapped = statusSnapshot({ root: "E:/proj", porcelain: heads });
check(wrapped.root === "E:/proj" && wrapped.clean, "statusSnapshot 带 root 且解析正确");

console.log(`\n${failures === 0 ? "全部通过" : `${failures} 项失败`}（共 ${total} 项）`);
if (failures > 0) process.exit(1);
