// Git 客户端集成 · G3 纯逻辑单测：分支列表解析 + 分支名校验 + chip 文案
// 运行：node --experimental-strip-types scripts/git-p3.test.ts
import {
  aheadBehindLabel,
  branchChipLabel,
  branchNameError,
  parseBranches,
  switchableBranches,
} from "../src/modules/git/branchModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

// ── parseBranches ────────────────────────────────────────
const raw = "* (HEAD detached at 51c2b2a)\r\n  dev\r\n* feature/中文-x\r\n  main\r\n";
const parsed = parseBranches(raw);
check(parsed.length === 4, `解析 4 行（含 detached）→ ${parsed.length}`);
check(parsed[0]?.detached === true, "detached 行标记为 detached");
check(parsed[1]?.name === "dev" && !parsed[1]?.current, "普通分支名与当前标记正确");
check(
  parsed[2]?.name === "feature/中文-x" && parsed[2]?.current === true,
  "中文/斜杠分支名 + * 当前标记",
);
check(parsed[0]?.name === "(HEAD detached at 51c2b2a)", "detached 行名保留原文");
check(switchableBranches(parsed).length === 3, "可切换列表过滤掉 detached 伪分支");
check(parseBranches("").length === 0, "空仓库 → 空列表");
check(parseBranches("garbage\n\tno-mark").length === 0, "无 * / 空格前缀的垃圾行被忽略");
check(parseBranches("   ").length === 0, "纯空白行被忽略");

// ── branchNameError ──────────────────────────────────────
for (const good of ["feature/中文-x", "fix-1", "新分支", "v1.2.3"]) {
  check(branchNameError(good) === null, `合法分支名「${good}」`);
}
for (const bad of [
  "",
  "-evil",
  "has space",
  "a..b",
  "trail/",
  "trail.",
  "x.lock",
  "a~b",
  "a^b",
  "a:b",
  "a?b",
  "a*b",
  "a[b",
  "a\\b",
  "a@{b",
]) {
  check(branchNameError(bad) !== null, `非法分支名「${bad}」被拒`);
}

// ── chip 文案 ────────────────────────────────────────────
check(
  branchChipLabel({ branch: "main", detached: false, oid: "abcdef1234" }) === "main",
  "普通分支 chip 显示分支名",
);
check(
  branchChipLabel({ branch: null, detached: true, oid: "abcdef1234567" }) === "abcdef1",
  "detached chip 显示短哈希",
);
check(
  branchChipLabel({ branch: null, detached: false, oid: null }) === "未检出",
  "无分支无 oid → 未检出",
);
check(aheadBehindLabel(0, 0) === "", "无 ahead/behind → 空串");
check(aheadBehindLabel(3, 0) === "↑3", "仅 ahead");
check(aheadBehindLabel(0, 2) === "↓2", "仅 behind");
check(aheadBehindLabel(2, 1) === "↑2 ↓1", "ahead + behind");

console.log(`\n${total - failures}/${total} 通过`);
if (failures > 0) process.exit(1);
