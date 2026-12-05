// Git 工作台 · E 系列纯逻辑单测：状态六态判定 / 四平台安装信息 / 初始化确认文案。
// 运行：node --experimental-strip-types scripts/git-e.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）。
import {
  classifyRepoState,
  initConfirmText,
  installSteps,
} from "../src/modules/git/workbench/repoBootstrapModel.ts";
import type { GitDetect } from "../src/types/git.ts";

let failures = 0;
let total = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  total++;
  if (actual !== expected) {
    failures++;
    console.error(`FAIL ${name}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

const base: GitDetect = {
  available: true,
  version: "git version 2.47.0",
  path: "/usr/bin/git",
  error: null,
  reason: "ok",
  platform: "windows",
};
const missing: GitDetect = { ...base, available: false, reason: "missing", path: null };
const broken: GitDetect = {
  ...base,
  available: false,
  reason: "version-failed",
  path: "/bad/git",
  error: "git: error while loading shared libraries",
};

check("探测中", classifyRepoState({ detect: null, root: null, statusError: null }), "detecting");
check(
  "detecting 标志",
  classifyRepoState({ detect: base, root: "/p", statusError: null, detecting: true }),
  "detecting",
);
check("未安装", classifyRepoState({ detect: missing, root: "/p", statusError: null }), "git-missing");
check("找到但无法运行", classifyRepoState({ detect: broken, root: "/p", statusError: null }), "git-broken");
check("就绪", classifyRepoState({ detect: base, root: "/p", statusError: null }), "ready");
check("未打开项目", classifyRepoState({ detect: base, root: null, statusError: null }), "ready");
check("结构化 not-repo", classifyRepoState({ detect: base, root: "/p", statusError: "x", statusErrorKind: "not-repo" }), "not-repo");
check(
  "英文 fatal 回退",
  classifyRepoState({ detect: base, root: "/p", statusError: "fatal: not a git repository (or any of the parent directories): .git" }),
  "not-repo",
);
check("中文回退", classifyRepoState({ detect: base, root: "/p", statusError: "不是 git 仓库" }), "not-repo");
check("其它错误归错误态", classifyRepoState({ detect: base, root: "/p", statusError: "permission denied" }), "repo-error");
check("旧后端无 reason 也算未安装", classifyRepoState({ detect: { ...missing, reason: "ok" }, root: "/p", statusError: null }), "git-missing");

const win = installSteps("windows");
check("Windows 命令", win.command, "winget install --id Git.Git -e");
check("Windows 官网", win.url, "https://git-scm.com/download/win");
check("macOS 命令", installSteps("macos").command, "xcode-select --install");
check("macOS 官网", installSteps("macos").url, "https://git-scm.com/download/mac");
check("Linux 不内置 sudo", installSteps("linux").note, "需在终端自行安装。");
check("其它平台无命令", installSteps("other").command, "");
check("其它平台官网", installSteps("other").url, "https://git-scm.com/downloads");
check("未知平台兜底", installSteps("bogus").url, "https://git-scm.com/downloads");
check(
  "确认文案短句",
  initConfirmText("E:/p"),
  "在项目根目录创建 .git 与 .gitignore（已有则保留）：\nE:/p\n不改动已有文件、不生成提交。",
);

console.log(`git-e: ${total - failures}/${total} passed`);
if (failures > 0) process.exit(1);
