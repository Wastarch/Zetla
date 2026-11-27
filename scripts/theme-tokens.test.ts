// N1 · 令牌契约与主题包纯逻辑自检
// 运行：node --experimental-strip-types scripts/theme-tokens.test.ts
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

const tokens = read("src/styles/tokens.css");
const pack = read("src/styles/themes/zetla/theme.css");
const manifest = JSON.parse(read("src/styles/themes/zetla/theme.json"));
const zetlaCss = read("src/styles/zetla.css");
const appCss = read("src/App.css");
const figureCss = read("src/modules/figure/figure-sidebar.css");
const settingsTypes = read("src/types/settings.ts");

// 1) 内核 Mode 块：只做 var(--t-*) 映射，不含裸色值
for (const mode of ["light", "dark"]) {
  const m = tokens.match(new RegExp(`\\[data-mode='${mode}'\\]\\s*\\{([\\s\\S]*?)\\}`));
  eq(!!m, true, `tokens.css 含 [data-mode='${mode}'] 块`);
  if (!m) continue;
  const decls = m[1]
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const bare = decls.filter((d) => !/^--[\w-]+:\s*var\(--t-[\w-]+\)$/.test(d) && !/^color-scheme:\s*(light|dark)$/.test(d));
  eq(bare.length, 0, `[data-mode='${mode}'] 块内无裸色值/非映射声明（${bare.join(" | ")}）`);
}

// 2) Mode 映射覆盖全部语义色令牌，且不含 paper
const semantic = [
  "bg", "bg-2", "bg-3", "bg-4", "line", "line-soft", "line-hl", "txt", "txt-2", "txt-3",
  "accent", "accent-2", "accent-soft", "accent-ink", "ok", "warn", "err", "info", "sel", "editor-bg", "shadow",
  // N6 · 成对光影与控制描边（Mode 块仍只允许 var(--t-*) 映射）
  "edge-control", "edge-control-hover", "edge-control-accent", "edge-panel",
  "shadow-raised", "shadow-inset", "shadow-panel", "shadow-focus",
];
for (const name of semantic) {
  eq(new RegExp(`--${name}:\\s*var\\(--t-${name}-light\\)`).test(tokens), true, `light 映射 --${name}`);
  eq(new RegExp(`--${name}:\\s*var\\(--t-${name}-dark\\)`).test(tokens), true, `dark 映射 --${name}`);
}
eq(/\[data-mode='(light|dark)'\][\s\S]*?--paper:/.test(tokens), false, "内核 Mode 映射不含 --paper");

// 3) 主题包：schema / 形状 / 内容表面 / 颜色选项
eq(manifest.schemaVersion, 1, "theme.json schemaVersion=1");
eq(manifest.id, "zetla", "theme.json id=zetla");
eq(JSON.stringify(manifest.modes), JSON.stringify(["light", "dark"]), "theme.json modes 双模式");
eq(pack.includes("[data-theme='zetla']"), true, "主题包仅含 [data-theme='zetla'] 块");
eq(pack.includes("--paper: #fbfaf7"), true, "亮色纸张沿用基线");
eq(pack.includes("[data-theme='zetla'][data-mode='dark']"), true, "暗色纸张由主题块自己覆盖");
eq(pack.includes("--paper: #f7f5f0"), true, "暗色纸张沿用基线");
eq(/^\s*(color|background|position|display):/m.test(pack), false, "主题包无普通属性声明");

// 4) 主题包取值与内核默认一致（N1 视觉零变化）
const varValues = (text: string) =>
  new Map([...text.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const tokenVars = varValues(tokens);
const packVars = varValues(pack);
for (const [k, v] of packVars) {
  if (!k.startsWith("t-")) continue;
  eq(packVars.get(k), tokenVars.get(k), `主题包 ${k} 与内核默认一致`);
}

// 4b) N6 光影扩展：成对光色 / 控制描边 / 四类阴影在内核与 zetla 包中齐备且一致
const n6PrimitiveSuffixes = [
  "light-light", "light-dark", "dark-light", "dark-dark",
  "edge-control-light", "edge-control-dark", "edge-control-hover-light", "edge-control-hover-dark",
  "edge-control-accent-light", "edge-control-accent-dark", "edge-panel-light", "edge-panel-dark",
  "shadow-raised-light", "shadow-raised-dark", "shadow-inset-light", "shadow-inset-dark",
  "shadow-panel-light", "shadow-panel-dark", "shadow-focus-light", "shadow-focus-dark",
];
for (const suffix of n6PrimitiveSuffixes) {
  const key = `t-${suffix}`;
  eq(tokenVars.has(key), true, `内核含 --${key}`);
  eq(packVars.get(key), tokenVars.get(key), `zetla 包 --${key} 与内核默认一致`);
}
eq(tokenVars.get("t-shadow-raised-light"), "none", "zetla 控制凸起光影默认 none（视觉零变化）");
eq(tokenVars.get("t-shadow-inset-light"), "none", "zetla 控制内凹光影默认 none（视觉零变化）");
eq(tokenVars.get("t-edge-control-light"), "var(--t-line-light)", "zetla 控制描边仍解析为 --line");
eq(tokenVars.get("t-shadow-panel-light"), "var(--t-shadow-light)", "zetla 弹窗阴影仍解析为 --shadow");

// 5) CM6 默认高亮组：12 组都有 CSS 变量且取值与设置默认色逐项一致
const groups = [...settingsTypes.matchAll(/\{ id: "([^"]+)", label: [^\n]*?light: "(#[0-9a-f]{6})", dark: "(#[0-9a-f]{6})" \}/g)]
  .map((m) => ({ id: m[1], light: m[2], dark: m[3] }));
eq(groups.length, 12, "解析到 12 组默认高亮配置");
for (const g of groups) {
  eq(packVars.get(`t-hl-${g.id}-light`), g.light, `主题包 --t-hl-${g.id}-light 与默认色一致`);
  eq(packVars.get(`t-hl-${g.id}-dark`), g.dark, `主题包 --t-hl-${g.id}-dark 与默认色一致`);
}

// 6) 模拟 getComputedStyle 解析链：:root 默认 → 主题包覆盖 → Mode 映射
const rootVars = new Map(
  [...tokens.slice(0, tokens.indexOf("[data-mode='light']")).matchAll(/--([\w-]+):\s*([^;]+);/g)]
    .map((m) => [m[1], m[2].trim()]),
);
const effective = new Map([...rootVars, ...packVars]);
function resolveSemantic(name: string, mode: "light" | "dark"): string {
  const block = tokens.match(new RegExp(`\\[data-mode='${mode}'\\]\\s*\\{([\\s\\S]*?)\\}`));
  const decl = block?.[1].split(";").find((d) => d.trim().startsWith(`--${name}:`)) ?? "";
  const ref = decl.match(/var\(--([\w-]+)\)/)?.[1];
  return ref ? (effective.get(ref) ?? "") : "";
}
eq(resolveSemantic("bg", "dark"), "#14161a", "zetla+dark 时 --bg 解析为 #14161a");
eq(resolveSemantic("bg", "light"), "#e9ecf0", "zetla+light 时 --bg 解析为 #e9ecf0");
eq(resolveSemantic("accent", "dark"), "#5b9dff", "zetla+dark 时 --accent 解析为 #5b9dff");

// 7) 全项目 CSS 无 data-theme=亮暗选择器（A-N1-2）
for (const [p, t] of [["zetla.css", zetlaCss], ["App.css", appCss], ["figure-sidebar.css", figureCss]]) {
  eq(/data-theme\s*=\s*["']?(dark|light)/.test(t), false, `${p} 无 data-theme=亮暗选择器`);
}
eq(pack.includes("[data-mode='dark']"), true, "主题包暗色内容表面例外使用 data-mode");

// 8) N6 kit 规则：只消费语义光影令牌，不含裸色/裸圆角/裸高度/裸时长
const kitCssPaths = [
  "src/ui/kit/button.css",
  "src/ui/kit/dialogShell.css",
  "src/ui/kit/panel.css",
  "src/ui/kit/menuItem.css",
  "src/ui/kit/treeRow.css",
  "src/ui/kit/activityRail.css",
];
let kitCss = "";
for (const p of kitCssPaths) {
  const css = read(p);
  kitCss += css;
  const bare = css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|border-radius:\s*\d|height:\s*\d+px|\b\d+ms\b/g);
  eq(bare === null, true, `${p} 无裸值（${bare?.join(" | ") ?? ""}）`);
}
for (const token of [
  "shadow-raised", "shadow-inset", "shadow-focus", "shadow-panel",
]) {
  eq(new RegExp(`var\\(--${token}\\)`).test(kitCss), true, `kit CSS 消费 --${token}`);
}
eq(/var\(--edge-control\)/.test(zetlaCss), true, "zetla.css 控制描边走 --edge-control");
eq(/var\(--edge-panel\)/.test(zetlaCss), true, "zetla.css 弹窗描边走 --edge-panel");
eq(/var\(--shadow-panel\)/.test(zetlaCss), true, "zetla.css 弹窗阴影走 --shadow-panel");

// 9) N7 动效令牌：组件只消费语义层；zetla 保持内核默认，reduced-motion 高特异性兜底
const motionKeys = [
  "motion-duration-instant", "motion-duration-quick", "motion-duration-base",
  "motion-duration-smooth", "motion-easing-standard", "motion-scale-press",
  "motion-enter-offset", "motion-enter-scale",
];
for (const key of motionKeys) {
  // rootVars 只取 :root 首块（media reduce 的 0.01ms 不能当默认值）
  eq(rootVars.has(key), true, `内核含 --${key}`);
  eq(packVars.get(key), rootVars.get(key), `zetla 包 --${key} 与内核默认一致`);
}
for (const key of ["motion-enter", "motion-micro", "motion-ease"]) {
  eq(rootVars.has(key), true, `内核语义层含 --${key}`);
  eq(new RegExp(`var\\(--${key}\\)`).test(kitCss), true, `kit CSS 消费 --${key}`);
}
eq(/\b\d+(?:\.\d+)?(?:ms|s)\b/.test(kitCss), false, "kit CSS 无裸时长");
eq(/var\(--motion-scale-press\)/.test(kitCss), true, "kit CSS 微交互走 --motion-scale-press");
const reduceBlock = tokens.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
eq(reduceBlock.includes(":root[data-theme]"), true, "reduced-motion 用 :root[data-theme] 压过主题包选择器");
for (const key of ["instant", "quick", "base", "smooth"]) {
  eq(reduceBlock.includes(`--motion-duration-${key}: 0.01ms`), true, `reduce 下 --motion-duration-${key}=0.01ms`);
}
eq(reduceBlock.includes("transition-duration: 0.01ms !important"), true, "reduce 全量兜底含 transition-duration");
eq(reduceBlock.includes("animation-duration: 0.01ms !important"), true, "reduce 全量兜底含 animation-duration");

console.log(`\n${total - failures}/${total} 通过`);
if (failures > 0) process.exit(1);
