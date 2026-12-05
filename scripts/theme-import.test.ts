// N6.2/N6.3 · 主题导入 fixture 纯逻辑自检
// 运行：node --experimental-strip-types scripts/theme-import.test.ts
// 约束：只读文本 + 复用 make-theme-fixtures.mjs 的 buildZip，不 import store / editor / @/。
import { readFileSync } from "node:fs";
import { buildZip, fixtureBytes, readFixtures, OUT_DIR } from "./make-theme-fixtures.mjs";

let failures = 0;
let total = 0;
function eq<T>(got: T, want: T, msg: string) {
  total++;
  const ok = Object.is(got, want);
  console.log((ok ? "  ✓ " : "  ✗ ") + `${msg}（得到 ${String(got)}，期望 ${String(want)}）`);
  if (!ok) failures++;
}

const data = readFixtures();

// 1) 真源结构：1 合法 + 3 负例，内置 id 名单齐备
eq(data.schemaVersion, 1, "真源 schemaVersion=1");
eq(JSON.stringify(data.builtinIds), JSON.stringify(["zetla", "neumorph"]), "内置 id 名单齐备");
eq(data.fixtures.length, 4, "共 4 个 fixture");
eq(data.fixtures.filter((f: any) => f.expect === "ok").length, 1, "1 个合法包");
eq(data.fixtures.filter((f: any) => f.expect === "err").length, 3, "3 个负例包");

// 2) demo：manifest 契约 + 仅字体与配色 + 双模式 + 12 组高亮
const demo = data.fixtures.find((f: any) => f.expect === "ok");
eq(demo.file, "demo.zetla-theme", "合法包文件名");
eq(demo.manifest.schemaVersion, 1, "demo schemaVersion=1");
eq(demo.manifest.id, "demo", "demo id 合法且非内置");
eq(JSON.stringify(demo.manifest.modes), JSON.stringify(["light", "dark"]), "demo 双模式");
const demoCss = demo.cssLines.join("\n");
eq(/^\s*(color|background|position|display):/m.test(demoCss), false, "demo 无普通属性声明");
eq(demoCss.includes("@"), false, "demo 无 @ 规则");
eq(demoCss.includes("url("), false, "demo 无远程 url");
eq(demoCss.includes("!important"), false, "demo 无 !important");
eq(/--(radius|control-h|row-height|panel-head)-/m.test(demoCss), false, "demo 不改形状/密度（仅字体与配色）");
eq(demoCss.includes("--font-ui:"), true, "demo 改字体");
for (const mode of ["light", "dark"]) {
  for (const id of ["meta", "comment", "string", "keyword", "heading", "operator", "bracket", "class", "strong", "emphasis", "monospace", "invalid"]) {
    eq(demoCss.includes(`--t-hl-${id}-${mode}:`), true, `demo 含 --t-hl-${id}-${mode}`);
  }
}

// 3) 三负例：必须各自命中一条明确拒绝原因
const badId = data.fixtures.find((f: any) => f.file === "bad-id.zetla-theme");
const badCss = data.fixtures.find((f: any) => f.file === "bad-css.zetla-theme");
const urlCss = data.fixtures.find((f: any) => f.file === "url-css.zetla-theme");
eq(/^[a-z0-9][a-z0-9-]{1,31}$/.test(badId.manifest.id), false, "bad-id 的 id 违反正则");
eq(/^\s*background:/m.test(badCss.cssLines.join("\n")), true, "bad-css 含普通属性 background");
eq(urlCss.cssLines.join("\n").includes("url(http"), true, "url-css 含远程 url(http)");
for (const f of [badId, badCss, urlCss]) {
  eq(f.expect, "err", `${f.file} 标记为拒绝`);
  eq(f.reason.length > 0, true, `${f.file} 有具体原因`);
}

// 4) 磁盘包与真源逐字节一致（防止手改包与 JSON 漂移）
for (const f of data.fixtures) {
  const expected = buildZip(fixtureBytes(f));
  const onDisk = readFileSync(`${OUT_DIR}/${f.file}`);
  eq(Buffer.compare(expected, onDisk), 0, `${f.file} 磁盘包与真源一致`);
  const entries = fixtureBytes(f).map(([name]: [string, Buffer]) => name);
  eq(JSON.stringify(entries), JSON.stringify(["theme.json", "theme.css"]), `${f.file} 仅含两个条目`);
  eq(onDisk.length <= 64 * 1024, true, `${f.file} 体积 ≤64 KB`);
}

// 5) N6.4 · 对比度静态判据（WCAG）：正文 ≥4.5:1，强调按钮文字 ≥4.5:1
function rgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
const valueOf = (css: string, name: string) => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim() ?? "";
for (const mode of ["light", "dark"]) {
  const txt = valueOf(demoCss, `t-txt-${mode}`);
  const bg = valueOf(demoCss, `t-bg-${mode}`);
  const ink = valueOf(demoCss, `t-accent-ink-${mode}`);
  const accent = valueOf(demoCss, `t-accent-${mode}`);
  eq(contrast(txt, bg) >= 4.5, true, `demo ${mode} 正文对比度 ${contrast(txt, bg).toFixed(2)}:1 ≥ 4.5`);
  eq(contrast(ink, accent) >= 4.5, true, `demo ${mode} 强调按钮文字对比度 ${contrast(ink, accent).toFixed(2)}:1 ≥ 4.5`);
}
// neumorph 暗色：设计稿用深墨字压在浅紫 accent 上，须可读
const neumorphCss = readFileSync(new URL("../src/styles/themes/neumorph/theme.css", import.meta.url), "utf-8");
eq(
  contrast(valueOf(neumorphCss, "t-accent-ink-dark"), valueOf(neumorphCss, "t-accent-dark")) >= 4.5,
  true,
  `neumorph dark 强调按钮文字对比度 ${contrast(valueOf(neumorphCss, "t-accent-ink-dark"), valueOf(neumorphCss, "t-accent-dark")).toFixed(2)}:1 ≥ 4.5`,
);

console.log(`\n${total - failures}/${total} 通过`);
if (failures > 0) process.exit(1);
