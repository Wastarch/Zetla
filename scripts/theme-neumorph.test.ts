// N6.1 · neumorph（新拟态 软陶）主题包纯逻辑自检
// 运行：node --experimental-strip-types scripts/theme-neumorph.test.ts
// 约束：只读文件文本，不 import store / editor / @/ 别名。
import { readFileSync } from "node:fs";

let failures = 0;
let total = 0;
function eq<T>(got: T, want: T, msg: string) {
  total++;
  const ok = Object.is(got, want);
  console.log((ok ? "  ✓ " : "  ✗ ") + `${msg}（得到 ${String(got)}，期望 ${String(want)}）`);
  if (!ok) failures++;
}
function read(p: string): string {
  return readFileSync(new URL(`../${p}`, import.meta.url), "utf-8");
}

const manifest = JSON.parse(read("src/styles/themes/neumorph/theme.json"));
const pack = read("src/styles/themes/neumorph/theme.css");
const zetlaPack = read("src/styles/themes/zetla/theme.css");
const tokens = read("src/styles/tokens.css");

// 1) manifest：schema / id / 双模式（与 Rust validate_bundle 契约一致）
eq(manifest.schemaVersion, 1, "schemaVersion=1");
eq(manifest.id, "neumorph", "id=neumorph");
eq(typeof manifest.name === "string" && manifest.name.length > 0, true, "name 非空");
eq(JSON.stringify(manifest.modes), JSON.stringify(["light", "dark"]), "modes 双模式");

// 2) 选择器白名单：仅 [data-theme='neumorph'] 与纸张暗色例外；禁 :root（跨主题污染）
const packNoComments = pack.replace(/\/\*[\s\S]*?\*\//g, "");
const selectors = [...packNoComments.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
eq(selectors.length, 2, "只有两个规则块");
for (const sel of selectors) {
  eq(
    sel === "[data-theme='neumorph']" || sel === "[data-theme='neumorph'][data-mode='dark']",
    true,
    `选择器合法：${sel}`,
  );
}

// 3) 声明白名单：全部是允许前缀的令牌；禁 @ / !important / url( / 裸属性
const decls = [...packNoComments.matchAll(/([-\w]+)\s*:/g)].map((m) => m[1]);
const allowed = ["--t-", "--font-", "--radius-", "--control-h-", "--control-height", "--row-", "--panel-head-", "--border-", "--shadow-", "--motion-", "--paper", "--hl-"];
const badDecls = decls.filter((n) => !allowed.some((p) => n.startsWith(p)));
eq(badDecls.length, 0, `无非令牌声明（${badDecls.join(" | ")}）`);
for (const bad of ["@", "!important", "url(", "expression"]) {
  eq(packNoComments.includes(bad), false, `无 ${bad}`);
}

// 4) 必填令牌齐备：20 语义色 + accent-ink + 12 组高亮 + N6.0 光影，亮暗成对
const varValues = new Map([...pack.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const semantic = ["bg", "bg-2", "bg-3", "bg-4", "line", "line-soft", "line-hl", "txt", "txt-2", "txt-3",
  "accent", "accent-2", "accent-soft", "accent-ink", "ok", "warn", "err", "info", "sel", "editor-bg", "shadow"];
for (const name of semantic) {
  eq(varValues.has(`t-${name}-light`), true, `亮 --t-${name}-light`);
  eq(varValues.has(`t-${name}-dark`), true, `暗 --t-${name}-dark`);
}
for (const g of ["meta", "comment", "string", "keyword", "heading", "operator", "bracket", "class", "strong", "emphasis", "monospace", "invalid"]) {
  eq(varValues.has(`t-hl-${g}-light`), true, `高亮 --t-hl-${g}-light`);
  eq(varValues.has(`t-hl-${g}-dark`), true, `高亮 --t-hl-${g}-dark`);
}
for (const s of ["light-light", "light-dark", "dark-light", "dark-dark",
  "edge-control-light", "edge-control-dark", "edge-control-hover-light", "edge-control-hover-dark",
  "edge-control-accent-light", "edge-control-accent-dark", "edge-panel-light", "edge-panel-dark",
  "shadow-raised-light", "shadow-raised-dark", "shadow-inset-light", "shadow-inset-dark",
  "shadow-panel-light", "shadow-panel-dark", "shadow-focus-light", "shadow-focus-dark"]) {
  eq(varValues.has(`t-${s}`), true, `N6.0 令牌 --t-${s}`);
}
for (const p of ["paper", "paper-ink"]) {
  eq(varValues.has(p), true, `内容表面 --${p}`);
}

// 5) 软材质语义：描边全 transparent，光影由成对光色组成
for (const s of ["edge-control-light", "edge-control-dark", "edge-control-hover-light",
  "edge-control-hover-dark", "edge-control-accent-light", "edge-control-accent-dark",
  "edge-panel-light", "edge-panel-dark"]) {
  eq(varValues.get(`t-${s}`), "transparent", `软材质 --t-${s} = transparent`);
}
eq(
  (varValues.get("t-shadow-raised-light") ?? "").includes("var(--t-dark-light)") &&
    (varValues.get("t-shadow-raised-light") ?? "").includes("var(--t-light-light)"),
  true,
  "raised 光影由成对光色组成",
);
eq(
  (varValues.get("t-shadow-inset-dark") ?? "").startsWith("inset"),
  true,
  "inset 光影是内凹阴影",
);

// 6) 五维与 zetla 全部不同（开发计划 N6 五维对照口径）
const zetlaVars = new Map([...zetlaPack.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
function dimensionOf(vars: Map<string, string>, key: string, fallback: string): string {
  return vars.get(key) ?? fallback;
}
/** 解析一层 var 链：如 control-height = var(--control-h-default) → 包内覆盖值 → 内核默认 */
function resolveVar(vars: Map<string, string>, key: string, fallback: string): string {
  const v = dimensionOf(vars, key, fallback);
  const ref = v.match(/^var\(--([\w-]+)\)$/)?.[1];
  if (!ref) return v;
  const inner = vars.get(ref);
  if (inner) return inner;
  const kernel = tokens.match(new RegExp(`--${ref}:\\s*([^;]+);`))?.[1]?.trim();
  return kernel ?? v;
}
const rootRadiusControl = "var(--radius-sm)";
const rootControlHeight = "var(--control-h-default)";
const dims: Array<[string, string, string]> = [
  ["字体", "font-ui", ""],
  ["圆角", "radius-control", rootRadiusControl],
  ["控件高度", "control-height", rootControlHeight],
  ["描边", "t-edge-control-light", "var(--t-line-light)"],
  ["阴影", "t-shadow-raised-light", "none"],
];
for (const [label, key, fallback] of dims) {
  const a = resolveVar(zetlaVars, key, fallback);
  const b = resolveVar(varValues, key, fallback);
  eq(a !== b, true, `五维之${label}与 zetla 不同（${b} ≠ ${a}）`);
}

// 7) 密度层级：compact < default < panel-head，row ≤ compact
const px = (v: string | undefined) => Number.parseInt((v ?? "0").replace("px", ""), 10);
const compact = px(varValues.get("control-h-compact"));
const def = px(varValues.get("control-h-default"));
const row = px(varValues.get("row-height"));
const head = px(varValues.get("panel-head-height"));
eq(compact < def && def < head && row <= compact, true,
  `密度层级成立（compact ${compact} < default ${def} < panel-head ${head}，row ${row} ≤ compact ${compact}）`);

// 8) Mode 映射已含 accent-ink（内核一次性扩展，供 primary 按钮文字）
eq(tokens.includes("--accent-ink: var(--t-accent-ink-light)"), true, "内核 light 映射 --accent-ink");
eq(tokens.includes("--accent-ink: var(--t-accent-ink-dark)"), true, "内核 dark 映射 --accent-ink");
eq(zetlaPack.includes("--t-accent-ink-light: #ffffff"), true, "zetla 包 accent-ink 亮 = 白字");
eq(zetlaPack.includes("--t-accent-ink-dark: #ffffff"), true, "zetla 包 accent-ink 暗 = 白字（视觉零变化）");
eq(varValues.get("t-accent-ink-dark") === "#15171c", true, "neumorph 暗 accent-ink = 深墨（设计稿 accent-ink）");

// 9) N7 动效：两套内置主题时长/缓动/缩放都不同（画廊 SA 可辨）
const zetlaMotion = new Map(
  [...zetlaPack.matchAll(/--(motion-[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
);
for (const key of [
  "motion-duration-instant", "motion-duration-quick", "motion-duration-base",
  "motion-duration-smooth", "motion-easing-standard", "motion-scale-press",
]) {
  eq(zetlaMotion.has(key) && varValues.has(key), true, `两主题均声明 --${key}`);
  eq(zetlaMotion.get(key) !== varValues.get(key), true,
    `--${key} 两主题不同（zetla=${zetlaMotion.get(key)} / neumorph=${varValues.get(key)}）`);
}

console.log(`\n${total - failures}/${total} 通过`);
if (failures > 0) process.exit(1);
