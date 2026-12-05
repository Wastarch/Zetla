#!/usr/bin/env node
// N7 · 令牌防腐化检查（本地脚本，零依赖）
// 运行：npm run check:tokens
//   · 内存 fixture 自检：rounded-md / background: red / 120ms 三项必须被检出，且子进程退出码非零
//   · 仓库扫描：src/ui/kit/*.css 裸值（色/圆角/高度/时长/Tailwind 工具类）
//   · 仓库扫描：src/styles/themes/*/theme.css 选择器与声明白名单（镜像 Rust commands/theme.rs）
// 任何命中均非零退出；--fixture <name> 只跑内存 fixture（供自检断言退出码，绝不写盘）。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const KIT_DIR = join(root, "src/ui/kit");
const THEMES_DIR = join(root, "src/styles/themes");
const SELF = fileURLToPath(import.meta.url);

const BARE_RULES = [
  { id: "裸色值(hex)", re: /#[0-9a-fA-F]{3,8}\b/g },
  { id: "裸色值(rgb)", re: /\brgba?\(/g },
  { id: "裸圆角", re: /border-radius:\s*\d/g },
  { id: "裸高度", re: /height:\s*\d+(?:px|rem|em|%)?/g },
  { id: "裸时长", re: /\b\d+(?:\.\d+)?(?:ms|s)\b/g },
  { id: "Tailwind 工具类", re: /\brounded-(?:none|sm|md|lg|xl|full)\b/g },
];

const ALLOWED_TOKEN_PREFIXES = [
  "--t-", "--font-", "--radius-", "--control-h-", "--control-height", "--row-",
  "--panel-head-", "--border-", "--shadow-", "--motion-", "--paper", "--hl-",
];

function rel(p) {
  return relative(root, p).split("\\").join("/");
}

function stripComments(css) {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  if (cleaned.includes("/*") || cleaned.includes("*/")) {
    return { error: "CSS 注释未闭合", clean: cleaned };
  }
  return { error: null, clean: cleaned };
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** kit CSS：只扫声明侧的裸视觉值；布局宽度/位移不属主题令牌，不在此规则内。 */
function scanKitCss(css, label) {
  const errors = [];
  const { error, clean } = stripComments(css);
  if (error) return [`${label}:1 ${error}`];
  const lines = clean.split("\n");
  lines.forEach((line, i) => {
    for (const rule of BARE_RULES) {
      const re = new RegExp(rule.re.source, "g");
      const hit = re.exec(line);
      if (hit) {
        errors.push(`${label}:${i + 1} ${rule.id}：${hit[0]}（${line.trim()}）`);
      }
    }
  });
  return errors;
}

/** 主题包 CSS：与 Rust validate_bundle/validate_css 同口径，失败时给出文件与行号。 */
function validateThemeCss(css, id, label) {
  const errors = [];
  const { error, clean } = stripComments(css);
  if (error) return [`${label}:1 ${error}`];

  for (const bad of ["@", "!important", "expression", "url("]) {
    const at = clean.toLowerCase().indexOf(bad.toLowerCase());
    if (at >= 0) errors.push(`${label}:${lineAt(clean, at)} 禁用内容：${bad}`);
  }

  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let matched = 0;
  for (let m = blockRe.exec(clean); m; m = blockRe.exec(clean)) {
    matched++;
    const at = lineAt(clean, m.index);
    const selector = m[1].trim();
    const base = `[data-theme='${id}']`;
    const okSelector =
      selector === ":root" ||
      selector === base ||
      selector === `${base}[data-mode='light']` ||
      selector === `${base}[data-mode='dark']`;
    if (!okSelector) errors.push(`${label}:${at} 选择器不被允许：${selector}`);

    for (const raw of m[2].split(";")) {
      const decl = raw.trim();
      if (!decl) continue;
      const colon = decl.indexOf(":");
      if (colon < 0) {
        errors.push(`${label}:${at} 声明缺少冒号：${decl}`);
        continue;
      }
      const name = decl.slice(0, colon).trim();
      const value = decl.slice(colon + 1).trim();
      if (!ALLOWED_TOKEN_PREFIXES.some((p) => name.startsWith(p))) {
        errors.push(`${label}:${at} 普通属性不被允许：${name}`);
      }
      if (!value || /[{}<>]/.test(value)) {
        errors.push(`${label}:${at} 令牌值非法：${name}`);
      }
    }
  }
  // 去掉已解析的规则块后若仍残留花括号，说明有嵌套或未闭合块（Rust 端同样拒绝）
  const residual = clean.replace(blockRe, "");
  if (residual.includes("{") || residual.includes("}")) {
    errors.push(`${label}:${lineAt(clean, residual.search(/[{}]/))} 规则块嵌套或未闭合`);
  }
  return errors;
}

const FIXTURES = {
  "rounded-md": {
    kind: "kit",
    css: ".gallery .rounded-md { color: var(--txt); }",
    expect: "Tailwind 工具类",
  },
  "background": {
    kind: "theme",
    id: "demo",
    css: "[data-theme='demo'] { background: red; }",
    expect: "普通属性不被允许",
  },
  "120ms": {
    kind: "kit",
    css: ".x { transition: opacity 120ms; }",
    expect: "裸时长",
  },
};

function fixtureErrors(name) {
  const f = FIXTURES[name];
  if (!f) throw new Error(`未知 fixture：${name}`);
  return f.kind === "kit"
    ? scanKitCss(f.css, `memory:${name}`)
    : validateThemeCss(f.css, f.id, `memory:${name}`);
}

function snapshot() {
  const paths = [
    ...listCss(KIT_DIR),
    ...listThemes().map((t) => t.css),
    join(root, "package.json"),
  ];
  return createHash("sha1")
    .update(paths.map((p) => `${p}\0${readFileSync(p, "utf8")}`).join("\n"))
    .digest("hex");
}

function listCss(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".css"))
    .map((e) => join(dir, e.name))
    .sort();
}

function listThemes() {
  if (!existsSync(THEMES_DIR)) return [];
  return readdirSync(THEMES_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ id: e.name, css: join(THEMES_DIR, e.name, "theme.css") }))
    .filter((t) => existsSync(t.css))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function selfTest() {
  const before = snapshot();
  const details = [];
  for (const [name, f] of Object.entries(FIXTURES)) {
    const hits = fixtureErrors(name);
    if (!hits.some((h) => h.includes(f.expect))) {
      console.error(`✗ fixture ${name} 未被检出（期望含「${f.expect}」）：${hits.join(" | ") || "空"}`);
      return false;
    }
    const child = spawnSync(process.execPath, [SELF, "--fixture", name], {
      encoding: "utf8",
    });
    if (child.status !== 1 || !child.stdout.includes(f.expect)) {
      console.error(
        `✗ fixture ${name} 子进程退出码/输出不符：status=${child.status} stdout=${child.stdout?.trim()} stderr=${child.stderr?.trim()}`,
      );
      return false;
    }
    details.push(`${name} ✓`);
  }
  if (snapshot() !== before) {
    console.error("✗ 自检前后仓库快照不一致（自检不应写盘）");
    return false;
  }
  console.log(`[自检] 内存 fixture：${details.join(" / ")}；子进程均非零退出，仓库文件未修改`);
  return true;
}

function main() {
  const fixtureArg = process.argv.indexOf("--fixture");
  if (fixtureArg >= 0) {
    const name = process.argv[fixtureArg + 1];
    const hits = fixtureErrors(name);
    if (hits.length === 0) {
      console.log(`fixture ${name}：未命中（本模式预期必须命中）`);
      process.exit(0);
    }
    console.log(hits.join("\n"));
    process.exit(1);
  }

  console.log("=== N7 令牌防腐化检查 ===");
  if (!selfTest()) process.exit(1);

  const errors = [];
  const kitFiles = listCss(KIT_DIR);
  for (const p of kitFiles) {
    errors.push(...scanKitCss(readFileSync(p, "utf8"), rel(p)));
  }
  const themes = listThemes();
  for (const t of themes) {
    errors.push(...validateThemeCss(readFileSync(t.css, "utf8"), t.id, rel(t.css)));
  }
  console.log(`[扫描] kit CSS ${kitFiles.length} 个，主题包 ${themes.length} 个`);
  if (errors.length) {
    for (const e of errors) console.error(`✗ ${e}`);
    console.error(`✗ check-theme-tokens: 失败（${errors.length} 处问题）`);
    process.exit(1);
  }
  console.log("✓ check-theme-tokens: 通过（0 处问题）");
}

main();
