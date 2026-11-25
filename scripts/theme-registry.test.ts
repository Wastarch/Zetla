// N3 · ThemeRegistry 纯逻辑自检
// 运行：node --experimental-strip-types scripts/theme-registry.test.ts
// 约束：只读文件文本 + import 纯逻辑模块，不 import store / editor / @/ 别名。
import { readFileSync } from "node:fs";
import {
  isValidThemeId,
  listThemes,
  resetThemeRegistry,
  resolveActiveTheme,
  setBuiltinThemes,
  setUserThemes,
} from "../src/core/themeRegistry.ts";
import type { ThemeDescriptor } from "../src/types/theme.ts";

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

const manifest = JSON.parse(read("src/styles/themes/zetla/theme.json"));
const css = read("src/styles/themes/zetla/theme.css");
const zetla: ThemeDescriptor = {
  schemaVersion: 1,
  id: manifest.id,
  name: manifest.name,
  author: manifest.author,
  version: manifest.version,
  modes: manifest.modes,
  source: "builtin",
  css,
  removable: false,
};

console.log("1) ID 规则（与 Rust config.rs 一致）");
for (const id of ["zetla", "editorial", "ab"]) eq(isValidThemeId(id), true, `${id} 合法`);
for (const id of ["", "a", "bad_id", "-lead", "Zetla", "x".repeat(33), "../x"]) {
  eq(isValidThemeId(id), false, `${id.slice(0, 12)} 非法`);
}
eq(isValidThemeId(undefined), false, "undefined 非法");

console.log("2) 内置包收集与 listThemes");
resetThemeRegistry();
setBuiltinThemes([zetla]);
eq(listThemes().length, 1, "注册表只有 zetla 一项");
eq(listThemes()[0]?.id, "zetla", "id = zetla");
eq(listThemes()[0]?.source, "builtin", "source = builtin");
eq(listThemes()[0]?.css === css, true, "CSS 全文随 descriptor 保留");

console.log("3) resolveActiveTheme 正常路径");
const ok = resolveActiveTheme("zetla");
eq(ok.id, "zetla", "已知 id 原样返回");
eq(ok.fallback, null, "已知 id 无回退信号");

console.log("4) 缺失/非法 id 回退并发出信号（A-N3-4）");
const missing = resolveActiveTheme("not-exist");
eq(missing.id, "zetla", "不存在时回退 zetla");
eq(missing.fallback?.reason, "missing", "回退原因 missing");
eq(missing.fallback?.requested, "not-exist", "保留请求 id 供提示");
eq(missing.fallback?.resolved, "zetla", "解析目标为 zetla");
eq(resolveActiveTheme("bad_id").fallback?.reason, "invalid", "非法字符 reason=invalid");
eq(resolveActiveTheme("").fallback?.reason, "empty", "空串 reason=empty");
eq(resolveActiveTheme(undefined).fallback?.reason, "empty", "undefined reason=empty");

console.log("5) 用户包与内置包冲突：内置优先");
const editorial: ThemeDescriptor = {
  schemaVersion: 1,
  id: "editorial",
  name: "Editorial 纸张",
  version: "1.0.0",
  modes: ["light", "dark"],
  source: "user",
  css: "[data-theme='editorial'] { --t-bg-light: #fff; }",
  removable: true,
};
setUserThemes([editorial, { ...zetla, source: "user", name: "冒名 zetla" }]);
eq(listThemes().length, 2, "冲突项被丢弃，用户包新增一项");
eq(listThemes()[1]?.id, "editorial", "用户包排在内置之后");
eq(resolveActiveTheme("editorial").id, "editorial", "用户包可被选中");
eq(listThemes()[0]?.name, "Zetla 默认", "内置包未被用户包覆盖");

console.log("6) 静态接线检查");
const themesIndex = read("src/styles/themes/index.ts");
eq((themesIndex.match(/import\.meta\.glob/g) ?? []).length, 2, "themes/index.ts 两个 glob（css + json）");
const settingsDialog = read("src/ui/SettingsDialog.tsx");
eq(settingsDialog.includes("listThemes()"), true, "设置页从注册表取选项");
eq(settingsDialog.includes("themeOptions.map"), true, "下拉由 themeOptions 渲染");
const app = read("src/App.tsx");
eq(
  app.indexOf("onThemeFallback(") < app.indexOf("useSettingsEffects();"),
  true,
  "App 中回退提示监听先于主题 effect 注册",
);
const themeCore = read("src/core/theme.ts");
eq(themeCore.includes("style[data-zetla-theme]"), true, "主题 style 选择器已声明");
eq(themeCore.includes("dataset.zetlaTheme"), true, "注入的 style 带 data-zetla-theme 标记");
const nativeMenu = read("src-tauri/src/commands/native_menu.rs");
eq(nativeMenu.includes("styleTheme"), false, "原生菜单不接风格主题动态项");

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} · ${total - failures}/${total} 项通过`);
process.exit(failures === 0 ? 0 : 1);
