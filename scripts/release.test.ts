// 本地一键发版编排器单测（纯逻辑，不触发 CI / Release / git）：
//   node --experimental-strip-types scripts/release.test.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GITEE_LIMIT,
  PHASES,
  baseOverrideFor,
  buildManifestArgs,
  buildPlatforms,
  expectedArtifacts,
  extractReleaseSection,
  gatePromptMatches,
  giteeOverSize,
  headProbeArgs,
  looksLikeNetworkError,
  manifestShaEntries,
  manifestUrls,
  nextPhase,
  parseArgs,
  platformKeyFor,
  probeModeOrder,
  rangeProbeArgs,
  releaseCommitMessage,
  remoteModeOrder,
  rollbackCommitMessage,
  sha256OfFile,
  validateArtifactSet,
  workflowInputs,
} from "./release.mjs";

let passed = 0;
let failed = 0;
function check(cond: boolean, msg: string) {
  if (cond) {
    passed++;
    console.log("  ✓ " + msg);
  } else {
    failed++;
    console.error("  ✗ " + msg);
  }
}

const V = "0.4.5";

// ---------- 参数与状态机 ----------

const opts = parseArgs([
  V,
  "--resume",
  "--sign",
  "developer",
  "--assets",
  "build/artifacts, build/installer",
  "--dry-run",
]);
check(opts.version === V, "位置参数解析为版本号");
check(opts.resume === true, "--resume 解析");
check(opts.sign === "developer", "--sign 解析");
check(opts.assets.length === 2 && opts.assets[1] === "build/installer", "--assets 逗号分隔去空白");
check(opts.dryRun === true, "--dry-run 解析");
check(parseArgs(["--status"]).status === true, "--status 解析");
check(parseArgs(["--rollback", V]).rollback === V, "--rollback 解析");
check(parseArgs([V, "--local-windows"]).localWindows === true, "--local-windows 解析");
check(parseArgs([V]).localWindows === false, "localWindows 默认关闭");
let argErr = "";
try {
  parseArgs(["--unknown"]);
} catch (error) {
  argErr = String(error);
}
check(argErr.includes("未知参数"), "未知参数报错");

check(nextPhase("preflight") === "building", "状态机 preflight → building");
check(nextPhase("verifying") === "gate", "状态机 verifying → gate");
check(nextPhase("pushing") === "published", "状态机 pushing → published");
check(nextPhase("published") === null, "published 是终态");
check(PHASES.length === 9, "状态机共 9 个阶段");

// ---------- 产物集合 ----------

const expected = expectedArtifacts(V);
check(expected.length === 6, "6 个进清单的产物");
check(
  expected.some((a) => a.name === `Zetla_${V}_aarch64.app.tar.gz`) &&
    expected.some((a) => a.name === `Zetla_${V}_x86_64.app.tar.gz`),
  "macOS 双架构产物都在",
);
check(!expected.some((a) => a.name.includes("universal")), "不再要求 universal 包");

const names = expected.map((a) => a.name);
check(validateArtifactSet(names, V).ok, "完整产物集合通过校验");
const missingArm = names.filter((n) => !n.includes("aarch64"));
const missingCheck = validateArtifactSet(missingArm, V);
check(!missingCheck.ok && missingCheck.missing.length === 1, "缺 aarch64 包时失败");
const noWin = names.filter((n) => !n.endsWith("-setup.exe"));
check(!validateArtifactSet(noWin, V).ok, "缺 Windows exe 时失败（保护老客户端）");
const withUniversal = [...names, `Zetla_${V}_universal.app.tar.gz`];
const universalCheck = validateArtifactSet(withUniversal, V);
check(!universalCheck.ok && universalCheck.universal.length === 1, "混入 universal 包时失败");

// ---------- 门禁 ----------

check(gatePromptMatches(`v${V}`, V) === true, "门禁接受完整 v<版本>");
check(gatePromptMatches(V, V) === false, "门禁拒绝不带 v 的输入");
check(gatePromptMatches(` V${V} `, V) === false, "门禁拒绝大小写错误");

// ---------- 平台键与 Gitee 超限 ----------

check(platformKeyFor(`Zetla_${V}_x64-setup.exe`) === "windows-x86_64", "Windows exe → windows-x86_64");
check(platformKeyFor(`Zetla_${V}_aarch64.app.tar.gz`) === "darwin-aarch64", "aarch64 包 → darwin-aarch64");
check(platformKeyFor(`Zetla_${V}_x86_64.app.tar.gz`) === "darwin-x86_64", "x86_64 包 → darwin-x86_64");
check(platformKeyFor(`Zetla_${V}_amd64.AppImage`) === "linux-x86_64", "AppImage → linux-x86_64");
check(platformKeyFor("README.md") === null, "无关文件无平台键");

const files = [
  { file: `Zetla_${V}_x64-setup.exe`, size: GITEE_LIMIT - 1 },
  { file: `Zetla_${V}_aarch64.app.tar.gz`, size: GITEE_LIMIT + 1 },
];
const over = giteeOverSize(files);
check(over.length === 1 && over[0].includes("aarch64"), "只标出超过 Gitee 上限的附件");
const overrides = baseOverrideFor(over, over);
check(overrides["darwin-aarch64"]?.[0].includes("github.com"), "超限架构只覆盖 GitHub 源");
check(!("windows-x86_64" in overrides), "Windows 不被连坐");

// ---------- URL 与清单参数 ----------

const urls = manifestUrls(V, [`Zetla_${V}_x64-setup.exe`]);
check(urls.length === 2 && urls[0].startsWith("https://gitee.com/"), "默认双源且 Gitee 优先");
check(urls[1].startsWith("https://github.com/"), "GitHub 是第二源");
const overriddenUrls = manifestUrls(V, [`Zetla_${V}_aarch64.app.tar.gz`], overrides);
check(overriddenUrls.length === 1 && overriddenUrls[0].startsWith("https://github.com/"), "分平台覆盖后只生成一个源");
check(overriddenUrls[0].includes(encodeURIComponent(`Zetla_${V}_aarch64.app.tar.gz`)), "URL 文件名做编码");

const manifestArgs = buildManifestArgs(V, `build/installer/Zetla_${V}`, "docs/release_notes/x.md", overrides);
check(manifestArgs.includes("--base-darwin-aarch64"), "manifest 参数带分平台 base");
check(manifestArgs.includes("--version") && manifestArgs.includes(V), "manifest 参数带版本校验");
check(manifestArgs.includes("--assets") && manifestArgs.includes("--notes"), "manifest 参数带产物目录与说明");

// ---------- Release 正文与提交信息 ----------

const md = [
  "# 更新日志",
  "## Zetla 0.4.4 —— 上一版",
  "- 旧内容",
  `## Zetla ${V} —— 双架构版`,
  "- 新内容 A",
  "- 新内容 B",
  "## Zetla 0.4.6 —— 未来版",
  "- 未来内容",
].join("\n");
const body = extractReleaseSection(md, V);
check(body.includes("新内容 A") && body.includes("新内容 B"), "Release 正文只取本版本节");
check(!body.includes("旧内容") && !body.includes("未来内容"), "Release 正文不含相邻版本");

check(releaseCommitMessage(V) === `chore(release): v${V}`, "发布提交信息格式");
check(rollbackCommitMessage(V) === `revert(release): v${V}`, "回滚提交信息格式");

const inputs = workflowInputs(V, "abc123", "adhoc");
check(inputs["build-windows.yml"].version === V, "Windows 工作流带版本");
check(inputs["build-macos.yml"].sign === "adhoc", "macOS 工作流带签名方式");
check(inputs["build-linux.yml"].bundles === "deb appimage rpm", "Linux 工作流带三种包格式");
check(Object.values(inputs).every((v) => (v as Record<string, string>).commit === "abc123"), "三条工作流都锁定提交");

// ---------- 本地 Windows 构建模式 ----------

check(buildPlatforms(false).join(",") === "windows,linux,macos", "默认调度三平台");
check(buildPlatforms(true).join(",") === "linux,macos", "--local-windows 只调度 Linux/macOS");
check(!buildPlatforms(true).includes("windows"), "--local-windows 不触发 Windows 云构建");

// ---------- 哈希 ----------

// ---------- 网络错误识别（避免把代理故障误判成 Release 不存在） ----------
check(
  looksLikeNetworkError(
    'Post "https://api.github.com/repos/Wastarch/Zetla/releases": proxyconnect tcp: dial tcp 127.0.0.1:7890: connectex: No connection could be made because the target machine actively refused it.',
  ),
  "识别 proxyconnect / 端口未监听",
);
check(looksLikeNetworkError("failed to get run: Get \"https://api.github.com/...\": EOF"), "识别 EOF");
check(looksLikeNetworkError("dial tcp 20.247.166.64:443: i/o timeout"), "识别 dial tcp 超时");
check(!looksLikeNetworkError("release not found"), "release 不存在不算网络错误");
check(!looksLikeNetworkError("HTTP 401: Bad credentials"), "鉴权失败不算网络错误");
check(!looksLikeNetworkError(""), "空文本不算网络错误");

// ---------- 下载回验（curl 探活，能读代理变量；HEAD 优先，Range 兜底） ----------
// ---------- 探活模式顺序（Gitee 直连优先，GitHub 代理优先） ----------
check(
  probeModeOrder("https://gitee.com/Wastarch/Zetla/releases/download/v0.5.0/a.exe")[0] === "direct",
  "Gitee 附件先直连（经代理常 TLS 握手失败）",
);
check(
  probeModeOrder("https://github.com/Wastarch/Zetla/releases/download/v0.5.0/a.exe")[0] === "proxy",
  "GitHub 附件先走代理（直连不通）",
);
check(
  probeModeOrder("https://gitee.com/Wastarch/Zetla/releases/download/v0.5.0/a.exe").includes("proxy"),
  "Gitee 直连失败时回退代理",
);
check(probeModeOrder("not-a-url")[0] === "proxy", "非法 URL 默认代理优先");
check(
  looksLikeNetworkError("curl: (35) schannel: failed to receive handshake, SSL/TLS connection failed"),
  "识别 schannel TLS 握手失败",
);

// ---------- 远端推送模式顺序（推送与回验同理：Gitee 直连、GitHub 代理） ----------
check(remoteModeOrder("gitee")[0] === "direct", "推送 gitee 先直连（经代理 TLS 常被中断）");
check(remoteModeOrder("gitee").includes("proxy"), "推送 gitee 直连失败回退代理");
check(remoteModeOrder("origin")[0] === "proxy", "推送 origin 先走代理（本机直连 GitHub 不通）");
check(remoteModeOrder("origin").includes("direct"), "推送 origin 代理失败回退直连");
check(
  looksLikeNetworkError("fatal: unable to access 'https://gitee.com/x.git/': TLS connect error: error:0A000126:SSL routines::unexpected eof while reading"),
  "识别 git push 的 TLS unexpected eof",
);

const probeHead = headProbeArgs("https://example.com/a.exe", "NUL");
check(probeHead.includes("-I"), "HEAD 探活使用 -I（Gitee foruda 忽略 Range，避免拉全量）");
check(!probeHead.includes("-r"), "HEAD 探活不带 Range");
check(probeHead[probeHead.length - 1] === "https://example.com/a.exe", "HEAD 探活 URL 位于参数末尾");
check(probeHead.includes("-L"), "HEAD 探活跟随重定向");

const probe = rangeProbeArgs("https://example.com/a.exe", "NUL");
check(probe.includes("-L"), "range 探活跟随重定向（GitHub asset 会 302 到 objects.*）");
check(probe.includes("-r") && probe.includes("0-0"), "range 探活只要首字节区间");
check(probe.includes("%{http_code}"), "range 探活输出 HTTP 状态码");
check(probe[probe.length - 1] === "https://example.com/a.exe", "range 探活 URL 位于参数末尾");
check(
  looksLikeNetworkError("curl: (7) Failed to connect to 127.0.0.1 port 7890 after 0 ms: Couldn't connect to server"),
  "识别 curl 连接失败",
);
check(looksLikeNetworkError("curl: (28) Operation timed out after 45000 milliseconds"), "识别 curl 超时");

// ---------- 清单 sha256 核对（Node 计算，不依赖 PowerShell Get-FileHash） ----------
const sampleManifest = {
  installers: [{ url: "https://gitee.com/o/r/releases/download/v1/a.exe", sha256: "AA" }],
  platforms: {
    "linux-x86_64": {
      installers: [{ url: "https://gitee.com/o/r/releases/download/v1/a.AppImage", sha256: "BB" }],
      packages: [
        { url: "https://gitee.com/o/r/releases/download/v1/a.deb", sha256: "CC" },
        { url: "https://gitee.com/o/r/releases/download/v1/a.rpm", sha256: "" },
      ],
    },
  },
};
const shaEntries = manifestShaEntries(sampleManifest);
check(shaEntries.length === 4, "提取 4 条清单条目（顶层 + 平台 installers/packages）");
check(
  shaEntries.filter((e) => e.name === "a.exe").length === 1 && shaEntries.find((e) => e.name === "a.exe")!.sha === "AA",
  "顶层 installers 归入条目并保留 sha256",
);
check(shaEntries.some((e) => e.name === "a.rpm" && e.sha === ""), "空 sha256 保留为空串（用于报「待填」）");
check(manifestShaEntries({}).length === 0, "空清单返回 0 条");
check(manifestShaEntries({ platforms: { x: { installers: [{ url: "" }] } } }).length === 0, "无 url 的条目被跳过");

const tmp = mkdtempSync(path.join(os.tmpdir(), "zetla-release-"));
try {
  const file = path.join(tmp, "hash.txt");
  writeFileSync(file, "abc");
  check(sha256OfFile(file) === "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD", "sha256 计算正确");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n全部通过：${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exitCode = 1;
