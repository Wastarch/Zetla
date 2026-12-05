// Git 客户端集成 · G4 纯逻辑单测：ref 过滤解析 + Graph 虚拟滚动 + 亮暗轨道色板
// 运行：node --experimental-strip-types scripts/git-p4.test.ts
import {
  parseRefs,
  refFilterOptions,
  refLabel,
  restoreRefFilter,
} from "../src/modules/git/refModel.ts";
import {
  clampColumn,
  fitColumnWidth,
  rowCenterY,
  visibleRange,
} from "../src/modules/git/graphVirtual.ts";
import { LANE_PALETTE_DARK, LANE_PALETTE_LIGHT, laneColor } from "../src/modules/git/graphLayout.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

// ── refModel ──────────────────────────────────────────────
const refsRaw = [
  "refs/heads/main",
  "refs/heads/feature/中文-x",
  "refs/remotes/origin/main",
  "refs/remotes/origin/HEAD",
  "refs/tags/v1.0",
  "refs/stash",
  "refs/notes/commits",
  "refs/heads/main", // 重复项
  "",
].join("\r\n");
const refs = parseRefs(refsRaw);
check(refs.length === 4, "只收 heads/remotes/tags，跳过 stash/notes/远程 HEAD/重复/空行");
check(refs[0]?.kind === "branch" && refs[0]?.full === "refs/heads/main", "本地分支完整 ref");
check(refs[1]?.name === "feature/中文-x", "中文与斜杠分支名原样保留");
check(refs[2]?.kind === "remote" && refs[2]?.name === "origin/main", "远程分支去 refs/remotes/ 前缀");
check(refs[3]?.kind === "tag" && refs[3]?.name === "v1.0", "标签去 refs/tags/ 前缀");
check(parseRefs("").length === 0, "空仓库无引用");

const withRemote = refFilterOptions(refs, true);
const noRemote = refFilterOptions(refs, false);
check(withRemote.length === 4 && noRemote.length === 3, "关闭远程显示后过滤选项少一项");
check(
  withRemote.map((r) => r.kind).join(",") === "branch,branch,remote,tag",
  "选项按本地→远程→标签分组",
);
check(
  withRemote[0]?.name === "feature/中文-x" && withRemote[1]?.name === "main",
  "组内按中文名排序",
);
check(restoreRefFilter(refs, "refs/heads/main")?.name === "main", "持久化引用仍存在时恢复");
check(restoreRefFilter(refs, "refs/heads/deleted") === null, "引用已删除时返回 null 让调用方清空");
check(restoreRefFilter(refs, null) === null, "无持久化过滤时为空");
check(refLabel(refs[2]!) === "远程 · origin/main", "远程选项带分类前缀，避免同名混淆");

// ── graphVirtual ──────────────────────────────────────────
const top = visibleRange(0, 600, 10000, 30, 12);
check(top.start === 0 && top.end === 32, "首屏 20 行 + 12 行下预渲染");
check(top.end - top.start <= 33, "窗口行数受视口与 overscan 约束，不渲染万行");
const mid = visibleRange(3000, 600, 10000, 30, 12);
check(mid.start === 88 && mid.end === 132, "滚动到中段时窗口随滚动位置平移");
const bottom = visibleRange(299700, 600, 10000, 30, 12);
check(bottom.end === 10000, "末屏窗口钳到总数，不越界");
check(visibleRange(0, 600, 0).start === 0 && visibleRange(0, 600, 0).end === 0, "空列表窗口为空");
check(
  visibleRange(-100, Number.NaN, 10).start === 0 && visibleRange(0, 0, 10).end === 10,
  "负滚动/非法视口安全回退（仅 overscan）",
);

// ── 虚拟滚动节点坐标 / 列宽预算（UI 回归） ──────────────────
check(rowCenterY(0, 0, 30) === 15, "首行节点在窗口内 y=15");
check(rowCenterY(88, 88, 30) === 15, "滚动后首条可见行仍在窗口顶部（不再叠加 start 偏移）");
check(rowCenterY(100, 88, 30) === 375, "窗口内第 12 行 y 按相对下标计算");
check(rowCenterY(88, 0, 30) - rowCenterY(0, 0, 30) === 88 * 30, "相对坐标仍保持行间绝对间距");

const baseCols = { date: 76, author: 84, oid: 62 };
check(clampColumn(300, 76) === 240 && clampColumn(10, 76) === 40, "单列钳在 40–240");
check(clampColumn(Number.NaN, 76) === 76, "坏列宽回落默认值");
const grown = fitColumnWidth(baseCols, "date", 300, 300);
check(grown.date === 154 && grown.author === 84 && grown.oid === 62, "超预算时从被拖列扣回，其他列不动");
check(grown.date + grown.author + grown.oid === 300, "三列合计被钳到预算内，说明列保住 90px");
const tight = fitColumnWidth(baseCols, "author", 240, 150);
check(tight.author === 40 && tight.date + tight.author + tight.oid === 178, "极窄预算仍保留最小列宽，说明列不会被挤成 0");
check(fitColumnWidth(baseCols, "oid", 62, 1000).oid === 62, "预算充足时拖动值原样生效");

// ── D8 调色板 ─────────────────────────────────────────────
check(laneColor(0, "light") === LANE_PALETTE_LIGHT[0], "亮色轨道首色一致");
check(laneColor(0, "dark") === LANE_PALETTE_DARK[0], "暗色轨道用独立色板");
check(laneColor(0, "dark") !== laneColor(0, "light"), "亮暗首色不同，暗底可读");
check(
  laneColor(LANE_PALETTE_DARK.length, "dark") === LANE_PALETTE_DARK[0],
  "超长 lane 循环复用色板",
);
check(laneColor(-1, "light") === LANE_PALETTE_LIGHT[LANE_PALETTE_LIGHT.length - 1], "负索引安全回绕");

console.log(`\nG4 ${total} 项：${total - failures} 通过 / ${failures} 失败`);
process.exit(failures === 0 ? 0 : 1);
