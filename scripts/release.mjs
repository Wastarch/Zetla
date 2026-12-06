#!/usr/bin/env node
/**
 * Zetla · 本地一键发版编排器
 *
 * 一条命令串起：预检 → 三平台云构建（macOS 双架构）→ 产物核验 → 人工门禁
 *   → 双仓库 Release → 下载回验 → latest.json → 推双端 main。
 *
 * 设计真源：docs/dev/自动化打包发布方案.md
 * 用法：node scripts/release.mjs <version> | --status | --resume | --dry-run | --rollback <version>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "semver";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = "Wastarch/Zetla";
export const RELEASE_BASES = [
  "https://gitee.com/Wastarch/Zetla/releases/download",
  "https://github.com/Wastarch/Zetla/releases/download",
];
export const GITEE_LIMIT = 100 * 1024 * 1024;
export const PHASES = [
  "preflight",
  "building",
  "collecting",
  "verifying",
  "gate",
  "publishing",
  "manifesting",
  "pushing",
  "published",
];

const WORKFLOWS = {
  windows: "build-windows.yml",
  linux: "build-linux.yml",
  macos: "build-macos.yml",
};

export class ReleaseError extends Error {
  constructor(phase, code, message, hint = "") {
    super(message);
    this.name = "ReleaseError";
    this.phase = phase;
    this.code = code;
    this.hint = hint;
  }
}

function fail(phase, code, message, hint = "") {
  throw new ReleaseError(phase, code, message, hint);
}

export function nextPhase(phase) {
  const i = PHASES.indexOf(phase);
  return i >= 0 && i + 1 < PHASES.length ? PHASES[i + 1] : null;
}

export function parseArgs(argv) {
  const opts = { assets: [], resume: false, dryRun: false, status: false, help: false, localWindows: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} 缺少参数值`);
      return value;
    };
    switch (arg) {
      case "--resume":
        opts.resume = true;
        break;
      case "--local-windows":
        opts.localWindows = true;
        break;
      case "--dry-run":
      case "-n":
        opts.dryRun = true;
        break;
      case "--status":
        opts.status = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--rollback":
        opts.rollback = take();
        break;
      case "--assets":
      case "-a":
        opts.assets.push(...take().split(",").map((s) => s.trim()).filter(Boolean));
        break;
      case "--sign":
        opts.sign = take();
        break;
      default:
        if (!arg.startsWith("-") && !opts.version) opts.version = arg;
        else throw new Error(`未知参数：${arg}（--help 看用法）`);
    }
  }
  return opts;
}

export function expectedArtifacts(version) {
  return [
    { name: `Zetla_${version}_x64-setup.exe`, key: "windows-x86_64" },
    { name: `Zetla_${version}_amd64.AppImage`, key: "linux-x86_64" },
    { name: `Zetla_${version}_amd64.deb`, key: "linux-x86_64" },
    { name: `Zetla-${version}-1.x86_64.rpm`, key: "linux-x86_64" },
    { name: `Zetla_${version}_aarch64.app.tar.gz`, key: "darwin-aarch64" },
    { name: `Zetla_${version}_x86_64.app.tar.gz`, key: "darwin-x86_64" },
  ];
}

export function validateArtifactSet(names, version) {
  const expected = expectedArtifacts(version).map((a) => a.name);
  const found = new Set(names);
  const missing = expected.filter((n) => !found.has(n));
  const universal = names.filter((n) => /universal\.app\.tar\.gz$/i.test(n));
  return { ok: missing.length === 0 && universal.length === 0, missing, universal };
}

export function gatePromptMatches(input, version) {
  return String(input).trim() === `v${version}`;
}

export function sha256OfFile(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex").toUpperCase();
}

export function platformKeyFor(fileName) {
  const n = fileName.toLowerCase();
  if (/-setup\.exe$/.test(n)) return "windows-x86_64";
  if (n.includes("aarch64") || n.includes("arm64")) return "darwin-aarch64";
  if (n.includes("x86_64") && n.endsWith(".app.tar.gz")) return "darwin-x86_64";
  if (/\.appimage$/.test(n) || /\.deb$/.test(n) || /\.rpm$/.test(n)) return "linux-x86_64";
  return null;
}

export function giteeOverSize(files, limit = GITEE_LIMIT) {
  return files.filter((f) => f.size > limit).map((f) => f.file);
}

export function baseOverrideFor(fileNames, overSizeNames) {
  const overrides = {};
  for (const name of overSizeNames) {
    const key = platformKeyFor(name);
    if (key) overrides[key] = ["https://github.com/Wastarch/Zetla/releases/download"];
  }
  return overrides;
}

export function manifestUrls(version, fileNames, overrides = {}) {
  const out = [];
  for (const name of fileNames) {
    const key = platformKeyFor(name);
    const bases = (key && overrides[key]?.length ? overrides[key] : RELEASE_BASES);
    for (const base of bases) {
      out.push(`${base.replace(/\/+$/, "")}/v${version}/${encodeURIComponent(name)}`);
    }
  }
  return out;
}

export function buildManifestArgs(version, assetsDir, notesFile, overrides = {}, outFile = null) {
  const args = [
    "scripts/update-manifest.mjs",
    "--assets",
    assetsDir,
    "--notes",
    notesFile,
    "--version",
    version,
  ];
  for (const [key, bases] of Object.entries(overrides)) {
    if (bases?.length) args.push(`--base-${key}`, bases.join(","));
  }
  if (outFile) args.push("--out", outFile);
  return args;
}

export function extractReleaseSection(markdown, version) {
  const lines = markdown.split(/\r?\n/);
  const re = new RegExp(`^#{1,3}\\s+.*\\b${version.replace(/\./g, "\\.")}\\b`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return markdown.trim();
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,3}\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

export function releaseCommitMessage(version) {
  return `chore(release): v${version}`;
}

export function rollbackCommitMessage(version) {
  return `revert(release): v${version}`;
}

export function workflowInputs(version, commit, sign = "adhoc") {
  return {
    [WORKFLOWS.windows]: { version, commit },
    [WORKFLOWS.linux]: { commit, bundles: "deb appimage rpm" },
    [WORKFLOWS.macos]: { commit, sign },
  };
}

// ---------- 运行环境辅助 ----------

function abs(rel) {
  return path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
}

function run(cmd, args = [], opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    stdio: "inherit",
    ...opts,
  });
}

function capture(cmd, args = [], opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

function jsonCapture(cmd, args = []) {
  return JSON.parse(capture(cmd, args));
}

/** 判断 gh / fetch 的失败是否是网络层（代理未启动、代理端口不通、DNS、超时等），而非业务错误。 */
export function looksLikeNetworkError(text) {
  const value = String(text || "");
  return /proxyconnect|dial tcp|connection refused|actively refused|couldn'?t connect|could not connect|failed to connect|connection reset|socket hang up|EOF|timed out|timeout|TLS handshake|SSL\/TLS|schannel|Could not resolve|no such host|network is unreachable/i.test(value);
}

function errorText(error) {
  const stderr = error && error.stderr ? String(error.stderr) : "";
  const stdout = error && error.stdout ? String(error.stdout) : "";
  const message = error && error.message ? String(error.message) : String(error || "");
  return `${stderr}${stdout}${message}`.trim();
}

/** 发布前先确认 GitHub 可达；不可达时给出可操作的 E_NET，而不是被误判成「Release 不存在」。 */
function assertGithubReachable() {
  try {
    capture("gh", ["api", `repos/${REPO}`, "--jq", ".full_name"]);
  } catch (error) {
    const text = errorText(error);
    if (looksLikeNetworkError(text)) {
      const first = text.split("\n").map((s) => s.trim()).find(Boolean) || "未知网络错误";
      fail(
        "publishing",
        "E_NET",
        `无法连接 GitHub：${first}`,
        "检查 HTTPS_PROXY / HTTP_PROXY 是否指向正在监听的代理（端口未监听会报 proxyconnect ... refused）；启动代理或清空这两个变量后重试",
      );
    }
    throw error;
  }
}

function stateFile() {
  return abs(".release/state.json");
}

function lockFile() {
  return abs(".release/lock");
}

function readState() {
  const file = stateFile();
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeState(state) {
  const file = stateFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file);
}

function acquireLock() {
  mkdirSync(path.dirname(lockFile()), { recursive: true });
  const file = lockFile();
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, "utf8").trim());
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        fail("preflight", "E_LOCK", `另一个发版进程仍在运行（pid ${pid}）`, "等它结束或删掉 .release/lock 后重试");
      } catch (error) {
        if (error instanceof ReleaseError) throw error;
      }
    }
  }
  writeFileSync(file, String(process.pid));
}

function releaseLock() {
  try {
    if (existsSync(lockFile())) {
      const pid = Number(readFileSync(lockFile(), "utf8").trim());
      if (pid === process.pid) renameSync(lockFile(), `${lockFile()}.done`);
    }
  } catch {
    // 清理失败不影响发布结果
  }
}

function currentCommit() {
  return capture("git", ["rev-parse", "HEAD"]).trim();
}

function notesFileFor(version) {
  return `docs/release_notes/${version}-notes.md`;
}

function assertCleanTree() {
  const status = capture("git", ["status", "--porcelain"]).trim();
  if (status) {
    fail("preflight", "E_DIRTY", "工作区不干净，请先提交版本升级与更新说明", status.split("\n").slice(0, 8).join("\n"));
  }
  const head = currentCommit();
  const origin = capture("git", ["rev-parse", "origin/main"]).trim();
  if (head !== origin) {
    fail("preflight", "E_UNPUSHED", "HEAD 与 origin/main 不一致，请先推送版本提交", "云构建必须对应已推送的提交");
  }
}

function assertRemote(name) {
  try {
    const url = capture("git", ["remote", "get-url", name]).trim();
    if (!url) throw new Error("empty");
  } catch {
    fail("preflight", "E_REMOTE", `缺少 git remote ${name}`, "先执行 git remote add gitee <Gitee 仓库地址>");
  }
}

async function giteeRequest(method, apiPath, body, asJson = true) {
  const token = process.env.GITEE_TOKEN;
  if (!token) fail("publishing", "E_TOKEN", "GITEE_TOKEN 未设置", "Gitee 发布需要个人访问令牌");
  const res = await fetch(`https://gitee.com/api/v5${apiPath}`, {
    method,
    headers: {
      Authorization: `token ${token}`,
      ...(body && asJson ? { "Content-Type": "application/json" } : {}),
    },
    body: body && asJson ? JSON.stringify(body) : body,
  });
  const text = await res.text();
  if (!res.ok) {
    fail("publishing", "E_GITEE", `Gitee API ${method} ${apiPath} 失败（HTTP ${res.status}）`, text.slice(0, 300));
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function giteeRelease(version) {
  const tagPath = `/repos/${REPO}/releases/tags/v${version}`;
  try {
    const existing = await giteeRequest("GET", tagPath, null);
    // Gitee 对不存在的 tag 可能返回 200 + 空 body（giteeRequest 得 null），
    // 只有拿到带 id 的对象才算已存在，否则继续走创建流程。
    if (existing && existing.id) return existing;
  } catch (error) {
    if (!(error instanceof ReleaseError) || !error.message.includes("HTTP 404")) throw error;
  }
  const body = await extractReleaseBody(version);
  return giteeRequest("POST", `/repos/${REPO}/releases`, {
    tag_name: `v${version}`,
    name: `Zetla v${version}`,
    body,
    target_commitish: "main",
    prerelease: false,
  });
}

function renderUploadProgress(name, done, total) {
  const ratio = total > 0 ? done / total : 1;
  const pct = Math.min(100, Math.floor(ratio * 100));
  const width = 24;
  const filled = Math.round((pct / 100) * width);
  const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
  const label = name.length > 34 ? `${name.slice(0, 31)}…` : name.padEnd(34);
  process.stdout.write(
    `\r  ${label} ${bar} ${String(pct).padStart(3)}%  ${(done / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB`,
  );
}

async function giteeUpload(releaseId, file) {
  const token = process.env.GITEE_TOKEN;
  if (!token) fail("publishing", "E_TOKEN", "GITEE_TOKEN 未设置", "Gitee 上传需要个人访问令牌");
  const name = path.basename(file);
  const size = statSync(file).size;
  const boundary = `----ZetlaBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const contentLength = head.length + size + tail.length;

  await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "gitee.com",
        path: `/api/v5/repos/${REPO}/releases/${releaseId}/attach_files`,
        method: "POST",
        headers: {
          Authorization: `token ${token}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(contentLength),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve();
          else {
            reject(
              new ReleaseError(
                "publishing",
                "E_GITEE_UPLOAD",
                `Gitee 附件上传失败：${name}（HTTP ${res.statusCode}）`,
                text.slice(0, 300),
              ),
            );
          }
        });
      },
    );
    req.on("error", reject);
    req.write(head);
    let sent = head.length;
    const stream = createReadStream(file);
    stream.on("data", (chunk) => {
      sent += chunk.length;
      renderUploadProgress(name, sent, contentLength);
      if (!req.write(chunk)) stream.pause();
    });
    req.on("drain", () => stream.resume());
    stream.on("error", reject);
    stream.on("end", () => {
      renderUploadProgress(name, contentLength, contentLength);
      process.stdout.write("\n");
      req.write(tail);
      req.end();
    });
  });
}

async function giteeAttachNames(releaseId) {
  try {
    const list = await giteeRequest("GET", `/repos/${REPO}/releases/${releaseId}/attach_files`);
    if (!Array.isArray(list)) return new Set();
    return new Set(list.map((item) => item && item.name).filter(Boolean));
  } catch {
    return new Set();
  }
}

async function extractReleaseBody(version) {
  const file = abs(`docs/release_notes/RELEASE_NOTES.md`);
  const md = existsSync(file) ? readFileSync(file, "utf8") : "";
  return extractReleaseSection(md, version);
}

export function rangeProbeArgs(url, nullDevice = "NUL") {
  return ["-sS", "-L", "--max-time", "25", "-o", nullDevice, "-r", "0-0", "-w", "%{http_code}", url];
}

/** HEAD 探活：Gitee 的 foruda 附件服务忽略 Range（`-r 0-1` 会回全量），HEAD 才不浪费带宽。 */
export function headProbeArgs(url, nullDevice = "NUL") {
  return ["-sS", "-I", "-L", "--max-time", "20", "-o", nullDevice, "-w", "%{http_code}", url];
}

/** 探活模式顺序：Gitee 走直连（经代理常 TLS 握手失败），GitHub 走代理（直连不通）。 */
export function probeModeOrder(url) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    host = "";
  }
  const domestic = /(^|\.)gitee\.com$/i.test(host);
  return domestic ? ["direct", "proxy"] : ["proxy", "direct"];
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function probeOk(code) {
  return code === "200" || code === "206";
}

/** 远端推送模式顺序：Gitee 先直连（经代理常被 TLS 中断），GitHub 先走代理（本机直连不通）。 */
export function remoteModeOrder(remote) {
  return String(remote || "").toLowerCase().includes("gitee") ? ["direct", "proxy"] : ["proxy", "direct"];
}

function proxyEnv(mode) {
  if (mode !== "direct") return process.env;
  return {
    ...process.env,
    HTTPS_PROXY: "",
    HTTP_PROXY: "",
    ALL_PROXY: "",
    https_proxy: "",
    http_proxy: "",
    all_proxy: "",
    NO_PROXY: "*",
    no_proxy: "*",
  };
}

function runCurlProbe(args, mode = "proxy") {
  try {
    return { code: capture("curl", args, { env: proxyEnv(mode) }).trim(), reason: "" };
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTFOUND")) {
      return { code: "", reason: "", missingCurl: true };
    }
    // curl 非零退出时仍可能已拿到状态码（如 Gitee 忽略 Range 后被 --max-time 中断）
    const out = error && error.stdout ? String(error.stdout).trim() : "";
    const first = errorText(error).split("\n").map((s) => s.trim()).find(Boolean) || "curl 执行失败";
    return { code: out, reason: first };
  }
}

/** 用 curl 探活：curl 会读 HTTPS_PROXY/HTTP_PROXY，而 Node 内置 fetch（undici）默认不读，直连 GitHub 必超时。 */
async function probeDownloadByFetch(url) {
  try {
    const res = await fetch(url, { headers: { Range: "bytes=0-0" } });
    return { ok: res.status === 200 || res.status === 206, reason: `HTTP ${res.status}` };
  } catch (error) {
    return { ok: false, reason: (errorText(error) || "fetch 请求失败").slice(0, 160) };
  }
}

async function probeDownload(url) {
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  let lastReason = "";
  for (const mode of probeModeOrder(url)) {
    const label = mode === "direct" ? "直连" : "代理";
    const head = runCurlProbe(headProbeArgs(url, nullDevice), mode);
    if (head.missingCurl) return probeDownloadByFetch(url);
    if (probeOk(head.code)) return { ok: true, reason: `HEAD ${head.code}（${label}）` };

    const range = runCurlProbe(rangeProbeArgs(url, nullDevice), mode);
    if (probeOk(range.code)) return { ok: true, reason: `Range ${range.code}（${label}）` };

    lastReason = range.reason || head.reason || `HEAD ${head.code || "?"} / Range ${range.code || "?"}`;
  }
  return { ok: false, reason: lastReason.slice(0, 180) };
}

async function rangeCheckAll(urls) {
  for (const url of urls) {
    let ok = false;
    let reason = "";
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      if (attempt > 0) sleepSync(1500 * attempt);
      const probe = await probeDownload(url);
      ok = probe.ok;
      if (probe.reason) reason = probe.reason;
    }
    if (!ok) {
      const hint = looksLikeNetworkError(reason)
        ? "这是本机网络/代理问题，不是附件缺失：确认代理端口在监听后重跑 npm run release:resume"
        : "附件未生效前绝不写 latest.json；确认该 URL 能在浏览器下载后重跑 npm run release:resume";
      fail("publishing", "E_DOWNLOAD", `Release 附件下载回验失败：${url}（${reason}）`, hint);
    }
    console.log(`  [OK] ${url}`);
  }
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith(".")) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) walk(full, out);
    else if (item.isFile()) out.push(full);
  }
  return out;
}

function collectSums(files) {
  const map = {};
  for (const file of files) {
    if (path.basename(file) !== "SHA256SUMS") continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (!m) continue;
      map[path.basename(m[2].trim())] = m[1].toUpperCase();
    }
  }
  return map;
}

// ---------- 各阶段 ----------

async function preflight(state, opts) {
  const version = state.version;
  const pkg = JSON.parse(readFileSync(abs("package.json"), "utf8"));
  if (pkg.version !== version) {
    fail("preflight", "E_VERSION", `package.json 版本是 ${pkg.version}，与发布版本 ${version} 不一致`, "先跑 node scripts/sync-version.mjs <ver>");
  }
  const latestPath = abs("latest.json");
  const prev = existsSync(latestPath) ? JSON.parse(readFileSync(latestPath, "utf8")) : null;
  if (prev?.version && !semver.gt(version, prev.version)) {
    fail("preflight", "E_VERSION", `${version} 不大于 latest.json 的 ${prev.version}`, "客户端会判「已是最新」");
  }
  const notes = abs(notesFileFor(version));
  if (!existsSync(notes)) {
    fail("preflight", "E_NOTES", `缺少更新说明 ${notesFileFor(version)}`, "四段式说明不能有错版或缺漏");
  }
  assertCleanTree();
  assertRemote("origin");
  assertRemote("gitee");
  try {
    capture("gh", ["auth", "status"]);
  } catch {
    fail("preflight", "E_GH", "gh 未登录或缺少权限", "先执行 gh auth login");
  }
  if (!process.env.GITEE_TOKEN) {
    fail("preflight", "E_TOKEN", "GITEE_TOKEN 未设置", "双仓库 Release 需要 Gitee 个人访问令牌");
  }
  const localTag = capture("git", ["tag", "-l", `v${version}`]).trim();
  if (localTag) fail("preflight", "E_TAG", `本地 tag v${version} 已存在`, "不要提前打 tag");
  state.commit = currentCommit();
  state.signer = opts.sign ?? "adhoc";
  console.log(`[preflight] 版本 ${version} / 提交 ${state.commit.slice(0, 12)}`);
}

export function buildPlatforms(localWindows = false) {
  return Object.keys(WORKFLOWS).filter((platform) => !(localWindows && platform === "windows"));
}

function listRuns(file, limit = 20) {
  const args = [
    "run", "list", "--repo", REPO, "--workflow", file, "--limit", String(limit),
    "--json", "databaseId,headSha,status,conclusion,createdAt",
  ];
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return jsonCapture("gh", args);
    } catch (error) {
      lastError = error;
      if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    }
  }
  throw lastError;
}

async function buildAll(state, opts) {
  const localWindows = Boolean(opts?.localWindows || state.localWindows);
  if (localWindows) state.localWindows = true;
  const inputs = workflowInputs(state.version, state.commit, state.signer);

  if (localWindows) {
    delete state.runs.windows;
    const localExe = abs(`build/installer/Zetla_${state.version}_x64-setup.exe`);
    if (!existsSync(localExe)) {
      fail("building", "E_LOCAL_WIN", `缺少本地 Windows 产物：${localExe}`, "先执行 npm run package:win，再重跑本命令");
    }
    state.localExe = localExe;
    console.log(`[building] windows: 使用本地产物 ${localExe}`);
  }

  const reused = new Map();
  const dispatchedAt = Date.now();
  for (const platform of buildPlatforms(localWindows)) {
    const file = WORKFLOWS[platform];
    if (state.runs[platform]) {
      reused.set(platform, { databaseId: state.runs[platform] });
      console.log(`[building] ${platform}: 复用 state 中 run ${state.runs[platform]}`);
      continue;
    }
    if (localWindows) {
      const match = listRuns(file).find((r) => r.headSha === state.commit && r.conclusion === "success");
      if (match) {
        state.runs[platform] = match.databaseId;
        reused.set(platform, match);
        console.log(`[building] ${platform}: 复用已成功 run ${match.databaseId}`);
        continue;
      }
    }
    const args = ["workflow", "run", file, "--repo", REPO];
    for (const [k, v] of Object.entries(inputs[file])) args.push("-f", `${k}=${v}`);
    run("gh", args);
  }

  for (const platform of buildPlatforms(localWindows)) {
    const file = WORKFLOWS[platform];
    const prior = reused.get(platform);
    if (prior) {
      if (prior.conclusion && prior.conclusion !== "success") {
        fail("building", "E_RUN", `${platform} run ${prior.databaseId} 失败`, "在 Actions 页面确认失败原因后清理该 run id");
      }
      console.log(`[building] ${platform}: run ${prior.databaseId}（已确认）`);
      continue;
    }
    // 刚 dispatch 的 run 需要等它出现在列表里；只按时间窗口匹配，不比对 headSha——
    // workflow_dispatch 的 head_sha 是触发时的 main HEAD，可能与 checkout 的 commit 不同。
    let match = null;
    for (let attempt = 0; attempt < 8 && !match; attempt++) {
      if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      match = listRuns(file, 10).find(
        (r) => new Date(r.createdAt).getTime() >= dispatchedAt - 60000,
      );
    }
    if (!match) {
      fail("building", "E_RUN", `找不到 ${file} 对应的构建 run`, "在 Actions 页面确认工作流是否被触发");
    }
    state.runs[platform] = match.databaseId;
    console.log(`[building] ${platform}: run ${match.databaseId}`);
    run("gh", ["run", "watch", String(match.databaseId), "--repo", REPO, "--exit-status", "--interval", "30"]);
  }
}

async function collect(state, opts) {
  const version = state.version;
  const root = abs(`.release/artifacts/${version}`);
  const flat = abs(`build/installer/Zetla_${version}`);
  mkdirSync(root, { recursive: true });
  mkdirSync(flat, { recursive: true });
  for (const id of Object.values(state.runs)) {
    run("gh", ["run", "download", String(id), "--repo", REPO, "-D", root]);
  }
  const files = walk(root);
  state.sums = collectSums(files);

  if (opts?.localWindows || state.localWindows) {
    const localExe = abs(state.localExe || `build/installer/Zetla_${version}_x64-setup.exe`);
    if (!existsSync(localExe)) {
      fail("collecting", "E_LOCAL_WIN", `缺少本地 Windows 产物：${localExe}`, "先执行 npm run package:win，再重跑本命令");
    }
    const name = path.basename(localExe);
    const hash = sha256OfFile(localExe);
    const target = path.join(flat, name);
    if (existsSync(target) && sha256OfFile(target) !== hash) {
      fail("collecting", "E_DUP", `产物 ${name} 出现不同内容（本地 exe 与已收集副本）`, "清理 build/installer 后重跑");
    }
    if (!existsSync(target)) copyFileSync(localExe, target);
    state.sums[name] = hash;
    console.log(`[collecting] 本地 Windows 产物：${name} ${hash}`);
  }

  const expected = expectedArtifacts(version);
  for (const artifact of expected) {
    const match = files.find((f) => path.basename(f) === artifact.name);
    if (!match) continue;
    const target = path.join(flat, artifact.name);
    const hash = sha256OfFile(match);
    if (existsSync(target) && sha256OfFile(target) !== hash) {
      fail("collecting", "E_DUP", `产物 ${artifact.name} 出现不同内容`, "清理 build/installer 后重跑");
    }
    if (!existsSync(target)) copyFileSync(match, target);
  }
  state.artifacts = expectedArtifacts(version)
    .filter((a) => existsSync(path.join(flat, a.name)))
    .map((a) => {
      const file = path.join(flat, a.name);
      return { name: a.name, key: a.key, size: statSync(file).size, sha256: sha256OfFile(file) };
    });
  console.log(`[collecting] 收集到 ${state.artifacts.length} 个清单产物`);
}

async function verify(state) {
  const names = state.artifacts.map((a) => a.name);
  const check = validateArtifactSet(names, state.version);
  if (!check.ok) {
    fail(
      "verifying",
      "E_ARTIFACTS",
      `产物集合不完整：缺 ${check.missing.join("、") || "无"}${check.universal.length ? `；意外出现 universal 包 ${check.universal.join("、")}` : ""}`,
      "缺 Windows exe 或缺任一 macOS 架构包都必须停止，不能沿用上一版 installers",
    );
  }
  for (const artifact of state.artifacts) {
    const expectedSum = state.sums[artifact.name];
    if (!expectedSum) {
      fail("verifying", "E_SUM", `找不到 ${artifact.name} 的 SHA256SUMS 记录`, "CI 产物不完整");
    }
    if (expectedSum !== artifact.sha256) {
      fail("verifying", "E_HASH", `${artifact.name} 哈希与 CI 记录不一致`, "产物被换过，请重新构建");
    }
  }
  const over = giteeOverSize(state.artifacts);
  state.overSize = over;
  state.overrides = baseOverrideFor(over, over);
  console.log(`[verifying] 6 个产物哈希一致${over.length ? `；Gitee 超限 ${over.join("、")} 将只走 GitHub` : ""}`);
}

async function gate(state) {
  console.log("\n=== 发布门禁 ===");
  console.log(`版本: ${state.version}  提交: ${state.commit}`);
  console.log(`平台键: windows-x86_64, linux-x86_64, darwin-aarch64, darwin-x86_64`);
  for (const a of state.artifacts) {
    console.log(`  ${a.name.padEnd(42)} ${(a.size / 1024 / 1024).toFixed(1)} MB  ${a.sha256}`);
  }
  console.log(`顶层 installers → Zetla_${state.version}_x64-setup.exe（本版）`);
  console.log(`Windows 产物来源: ${state.localWindows ? "本地 npm run package:win（未走 GitHub Actions）" : "GitHub Actions 云构建"}`);
  console.log(`下载源顺序: Gitee → GitHub${Object.keys(state.overrides).length ? `（${Object.keys(state.overrides).join("、")} 仅 GitHub）` : ""}`);
  if (state.approvedAt) {
    console.log(`已由 ${state.approvedBy} 于 ${state.approvedAt} 确认，跳过重复输入`);
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer = "";
  try {
    answer = await rl.question(`请输入 v${state.version} 确认发布：`);
  } finally {
    rl.close();
  }
  if (!gatePromptMatches(answer, state.version)) {
    fail("gate", "E_GATE", "确认字符串不匹配，未执行任何发布动作", "必须完整输入 v<版本>");
  }
  state.approvedAt = new Date().toISOString();
  state.approvedBy = capture("git", ["config", "user.name"]).trim() || "unknown";
}

async function publish(state) {
  const version = state.version;
  const tag = `v${version}`;
  const assets = state.artifacts.map((a) => abs(`build/installer/Zetla_${version}/${a.name}`));
  assertGithubReachable();
  let githubExists = true;
  try {
    capture("gh", ["release", "view", tag, "--repo", REPO, "--json", "id"]);
  } catch (error) {
    const text = errorText(error);
    if (looksLikeNetworkError(text)) {
      assertGithubReachable();
      fail("publishing", "E_GH", `查询 GitHub Release 失败：${text.split("\n").map((s) => s.trim()).find(Boolean) || ""}`, "确认 gh 可用后重试");
    }
    githubExists = false;
  }
  if (!githubExists) {
    const bodyFile = abs(`.release/${version}-release-body.md`);
    mkdirSync(path.dirname(bodyFile), { recursive: true });
    writeFileSync(bodyFile, await extractReleaseBody(version));
    run("gh", [
      "release", "create", tag, "--repo", REPO,
      "--title", `Zetla ${tag}`, "--notes-file", bodyFile,
    ]);
  }
  if (githubExists) {
    const view = jsonCapture("gh", ["release", "view", tag, "--repo", REPO, "--json", "assets"]);
    const have = new Set((view.assets || []).map((a) => a.name));
    const missing = assets.filter((file) => !have.has(path.basename(file)));
    if (missing.length === 0) {
      console.log(`[publishing] GitHub Release ${tag} 已有全部 ${assets.length} 个附件，跳过重传`);
    } else {
      console.log(`[publishing] GitHub 补传 ${missing.length} 个附件`);
      run("gh", ["release", "upload", tag, "--repo", REPO, "--clobber", ...missing]);
    }
  } else {
    run("gh", ["release", "upload", tag, "--repo", REPO, "--clobber", ...assets]);
  }
  state.releases.github = tag;

  const giteeReleaseInfo = await giteeRelease(version);
  if (!giteeReleaseInfo || !giteeReleaseInfo.id) {
    fail("publishing", "E_GITEE", "Gitee Release 创建后未返回 id", "检查 GITEE_TOKEN 是否有仓库 releases 权限，或到 Gitee 网页确认 Release 是否已建");
  }
  state.releases.gitee = giteeReleaseInfo.id;
  const existingAttach = await giteeAttachNames(giteeReleaseInfo.id);
  for (const file of assets) {
    const name = path.basename(file);
    if (existingAttach.has(name)) {
      console.log(`[publishing] 跳过已存在附件：${name}`);
      continue;
    }
    await giteeUpload(giteeReleaseInfo.id, file);
  }
  const urls = manifestUrls(version, state.artifacts.map((a) => a.name), state.overrides);
  await rangeCheckAll(urls);
  console.log(`[publishing] GitHub/Gitee Release ${tag} 已就绪`);
}

/** 从清单里提取「附件文件名 → sha256」条目（顶层 installers + 各平台 installers/packages）。 */
export function manifestShaEntries(manifest) {
  const entries = [];
  const collect = (list, tag) => {
    for (const item of Array.isArray(list) ? list : []) {
      const url = item && item.url;
      if (!url) continue;
      const parts = String(url).split("/");
      const name = parts[parts.length - 1];
      if (!name) continue;
      entries.push({ name, sha: String(item.sha256 || ""), tag });
    }
  };
  collect(manifest && manifest.installers, "顶层 installers");
  const platforms = (manifest && manifest.platforms) || {};
  for (const [key, value] of Object.entries(platforms)) {
    if (!value || typeof value !== "object") continue;
    collect(value.installers, `${key} / installers`);
    collect(value.packages, `${key} / packages`);
  }
  return entries;
}

/**
 * 清单 sha256 与本地产物核对。
 * 用 Node 计算而不再调 `scripts/sha256.ps1 -Check`：PowerShell 的 `Get-FileHash` 依赖
 * `Microsoft.PowerShell.Utility` 自动加载，某些终端的 PSModulePath 异常会直接报
 * 「无法将 Get-FileHash 项识别为 cmdlet」，与产物本身无关。sha256.ps1 保留给人工使用。
 */
function checkManifestHashes(state) {
  const manifest = JSON.parse(readFileSync(abs("latest.json"), "utf8"));
  const entries = manifestShaEntries(manifest);
  const names = [...new Set(entries.map((e) => e.name))].sort();
  const dir = abs(`build/installer/Zetla_${state.version}`);
  const fallback = abs("build/installer");
  const problems = [];
  const empties = [];

  console.log("");
  console.log("核对清单 sha256 …");
  for (const name of names) {
    const shas = [...new Set(entries.filter((e) => e.name === name).map((e) => e.sha))];
    let file = path.join(dir, name);
    let origin = "";
    if (!existsSync(file)) {
      const alt = path.join(fallback, name);
      if (!existsSync(alt)) {
        console.log(`[XX] ${name}  文件缺失（清单里有，本地算不到）`);
        problems.push(name);
        continue;
      }
      file = alt;
      origin = `（取自 ${fallback}）`;
    }
    if (shas.length === 1 && shas[0] === "") {
      console.log(`[--] ${name}  清单里的 sha256 还是空的${origin}`);
      empties.push(name);
      continue;
    }
    if (shas.length > 1) {
      console.log(`[XX] ${name}  清单内部多条 sha256 不一致`);
      for (const s of shas) console.log(`       ${s}`);
      problems.push(name);
      continue;
    }
    const actual = sha256OfFile(file);
    if (shas[0].toLowerCase() !== actual.toLowerCase()) {
      console.log(`[XX] ${name}  sha256 不一致${origin}`);
      console.log(`       清单 ${shas[0]}`);
      console.log(`       实际 ${actual}`);
      problems.push(name);
      continue;
    }
    console.log(`[OK] ${name}`);
  }

  if (problems.length > 0 || empties.length > 0) {
    fail(
      "manifesting",
      "E_MANIFEST_SHA",
      `清单核对失败：${problems.length} 项不一致、${empties.length} 项待填`,
      "产物重打过就必须重跑清单生成；清单 sha256 与本地文件必须逐字节一致",
    );
  }
  console.log("  全部一致");
}

async function makeManifest(state) {
  const version = state.version;
  const assetsDir = `build/installer/Zetla_${version}`;
  const notes = notesFileFor(version);
  const args = buildManifestArgs(version, assetsDir, notes, state.overrides);
  run("node", args);
  const second = capture("node", [...args, "--dry-run"]);
  if (!second.includes('"version"')) {
    fail("manifesting", "E_MANIFEST", "二次 dry-run 没有产出清单", "检查 update-manifest.mjs 参数");
  }
  checkManifestHashes(state);
  console.log("[manifesting] latest.json 已生成，sha256 全部一致");
}

/** 单次推送：用管道捕获输出，失败时才能判定是网络层还是凭据/分支保护问题。 */
function pushOnce(remote, branch, mode) {
  const label = mode === "direct" ? "直连" : "代理";
  try {
    const out = execFileSync("git", ["push", remote, branch], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: proxyEnv(mode),
    });
    return { ok: true, label, text: String(out || "") };
  } catch (error) {
    const text = [error && error.stdout, error && error.stderr]
      .map((v) => (v ? String(v) : ""))
      .filter(Boolean)
      .join("\n") || errorText(error);
    return { ok: false, label, text };
  }
}

/** 查远端分支当前的提交；也按「直连 / 代理」互为主备。 */
function remoteBranchSha(remote, branch = "main") {
  for (const mode of remoteModeOrder(remote)) {
    try {
      const out = capture("git", ["ls-remote", remote, `refs/heads/${branch}`], { env: proxyEnv(mode) });
      const sha = String(out).trim().split(/\s+/)[0] || "";
      if (sha) return sha;
    } catch {
      // 换下一种模式
    }
  }
  return "";
}

/** 推一个远端，按 remoteModeOrder 在「直连 / 代理」间互为主备。 */
function pushRemote(remote, branch = "main") {
  const modes = remoteModeOrder(remote);
  let lastReason = "";
  for (let i = 0; i < modes.length; i++) {
    const result = pushOnce(remote, branch, modes[i]);
    if (result.ok) {
      const tail = result.text.trim().split("\n").map((s) => s.trim()).filter(Boolean).pop();
      console.log(`[pushing] ${remote}: ${tail && !/^To\s/.test(tail) ? tail : "已推送 / 已是最新"}`);
      return;
    }
    const reason = result.text.split("\n").map((s) => s.trim()).filter(Boolean).pop() || "";
    lastReason = reason || lastReason;
    if (!looksLikeNetworkError(result.text)) {
      fail("pushing", "E_PUSH", `git push ${remote} ${branch} 失败（${result.label}）`, (reason || "检查远端凭据与分支保护").slice(0, 300));
    }
    const next = modes[i + 1];
    if (next) {
      console.log(`[pushing] ${remote}: ${result.label}失败（${reason.slice(0, 90)}），改用${next === "direct" ? "直连" : "代理"}重试`);
    }
  }
  // 网络代理常在校验推送响应时断连：报错但引用其实已更新，先复核再判定失败。
  const head = capture("git", ["rev-parse", "HEAD"]).trim();
  const remoteSha = remoteBranchSha(remote, branch);
  if (remoteSha && remoteSha === head) {
    console.log(`[pushing] ${remote}: 报错但远端已收到 ${head.slice(0, 7)}（响应读取被中断），视为成功`);
    return;
  }
  fail(
    "pushing",
    "E_NET",
    `git push ${remote} ${branch} 在网络层失败：${lastReason}`,
    "代理与直连都不通：确认代理端口在监听、或网络恢复后重跑 npm run release:resume（最新清单已提交，不会重复提交）",
  );
}

async function pushManifest(state) {
  const version = state.version;
  const message = releaseCommitMessage(version);
  const changed = capture("git", ["diff", "--name-only", "--", "latest.json"]).trim();
  if (changed) {
    run("git", ["add", "latest.json"]);
    run("git", ["commit", "-m", message]);
  } else {
    console.log("[pushing] latest.json 无未提交变化（可能上次已提交），只核对两端远端");
  }
  for (const remote of ["origin", "gitee"]) {
    pushRemote(remote, "main");
  }
  console.log(`[pushing] 已推送 ${message} 到两端 main`);
}

async function dryRun(version, opts) {
  const notes = notesFileFor(version);
  const dirs = opts.assets.length ? opts.assets : [`build/installer/Zetla_${version}`];
  const out = abs(".release/latest.draft.json");
  mkdirSync(path.dirname(out), { recursive: true });
  const args = buildManifestArgs(version, dirs.join(","), notes, {}, out);
  run("node", args);
  const before = readFileSync(out, "utf8");
  run("node", args);
  const after = readFileSync(out, "utf8");
  if (before !== after) {
    fail("dry-run", "E_IDEMPOTENT", "两次 dry-run 生成的清单不一致", "检查 pubDate 与版本号是否被同步修改");
  }
  console.log("\n--- dry-run 预览（未发布） ---\n");
  console.log(after);
}

async function rollback(version) {
  const message = releaseCommitMessage(version);
  const hash = capture("git", ["log", "--format=%H", "--grep", message, "-1"]).trim();
  if (!hash) {
    fail("rollback", "E_COMMIT", `找不到发布提交 ${message}`, "确认版本号与提交信息是否一致");
  }
  const parent = capture("git", ["rev-parse", `${hash}^`]).trim();
  const manifest = capture("git", ["show", `${parent}:latest.json`]);
  writeFileSync(abs("latest.json"), manifest);
  run("git", ["add", "latest.json"]);
  run("git", ["commit", "-m", rollbackCommitMessage(version)]);
  run("git", ["push", "origin", "main"]);
  run("git", ["push", "gitee", "main"]);
  console.log(`[rollback] 已推送 ${rollbackCommitMessage(version)} 到两端 main`);
}

function printStatus() {
  const state = readState();
  if (!state) {
    console.log("当前没有进行中的发版状态");
    return;
  }
  console.log(JSON.stringify(state, null, 2));
}

function printHelp() {
  console.log(`Zetla 一键发版

用法：
  node scripts/release.mjs <version>              走完整发布流程
  node scripts/release.mjs <version> --local-windows
                                                  Windows 用本地 package:win 产物，只调度 Linux/macOS
  node scripts/release.mjs --resume               从失败阶段继续
  node scripts/release.mjs --status               查看状态
  node scripts/release.mjs --dry-run <version>    只预览清单，不调度不发布
  node scripts/release.mjs --rollback <version>   回退 latest.json 并推双端

选项：
  -a, --assets <dir[,dir]>    dry-run 的产物目录
      --sign <adhoc|developer> macOS 签名方式，默认 adhoc
      --local-windows         Windows 产物取本地 build/installer/Zetla_<ver>_x64-setup.exe；
                              Linux/macOS 仍走云构建，复用同提交已成功的 run
  -h, --help                  本帮助
`);
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(`\n[release] ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.status) {
    printStatus();
    return;
  }
  if (opts.rollback) {
    await rollback(opts.rollback);
    return;
  }
  if (!opts.version && opts.resume) {
    const saved = readState();
    if (saved?.version) opts.version = saved.version;
  }
  if (!opts.version) {
    console.error("\n[release] 缺少版本号（--help 看用法）\n");
    process.exitCode = 2;
    return;
  }
  if (opts.dryRun) {
    await dryRun(opts.version, opts);
    return;
  }

  acquireLock();
  try {
    let state = readState();
    if (!state || state.version !== opts.version) {
      if (opts.resume) {
        fail("preflight", "E_RESUME", "状态文件版本与 --resume 版本不一致", "先不带 --resume 重跑一次");
      }
      state = {
        version: opts.version,
        phase: "preflight",
        commit: "",
        runs: {},
        artifacts: [],
        sums: {},
        releases: {},
        overrides: {},
        overSize: [],
      };
      writeState(state);
    }
    while (state.phase !== "published") {
      const phase = state.phase;
      if (phase === "preflight") await preflight(state, opts);
      else if (phase === "building") await buildAll(state, opts);
      else if (phase === "collecting") await collect(state, opts);
      else if (phase === "verifying") await verify(state);
      else if (phase === "gate") await gate(state);
      else if (phase === "publishing") await publish(state);
      else if (phase === "manifesting") await makeManifest(state);
      else if (phase === "pushing") await pushManifest(state);
      else fail(phase, "E_PHASE", `未知阶段 ${phase}`, "删除 .release/state.json 后重跑");
      state.phase = nextPhase(phase);
      writeState(state);
    }
    console.log(`\n[release] v${state.version} 发布完成`);
    console.log(`GitHub: https://github.com/${REPO}/releases/tag/v${state.version}`);
    console.log(`Gitee:  https://gitee.com/${REPO}/releases/tag/v${state.version}\n`);
  } finally {
    releaseLock();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof ReleaseError) {
      console.error(`\n[release] ${error.phase}: ${error.message}`);
      if (error.hint) console.error(`  ${error.hint}`);
      console.error("");
      process.exitCode = 1;
    } else {
      console.error(`\n[release] 未预期错误：${error?.stack || error}\n`);
      process.exitCode = 1;
    }
  });
}
