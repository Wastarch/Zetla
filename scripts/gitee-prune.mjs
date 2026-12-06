#!/usr/bin/env node
/**
 * Gitee Release 清理：删除旧版本发行版，释放仓库 1GB 附件配额。
 *
 * 用法：
 *   node scripts/gitee-prune.mjs --before 0.4.0 --dry-run   只列出将删除的 Release
 *   node scripts/gitee-prune.mjs --before 0.4.0 --yes       删除版本号低于 0.4.0 的 Release
 *   node scripts/gitee-prune.mjs --tag v0.5.0 --yes         删除指定 tag（如半成品）
 *   node scripts/gitee-prune.mjs --before 0.4.0 --tag v0.5.0 --yes
 *
 * 需要环境变量 GITEE_TOKEN（对目标仓库有 releases 写权限）。
 * 删除 Release 会同时删除其附件，不可恢复；默认要求输入 yes 确认。
 */
import { createInterface } from "node:readline/promises";
import semver from "semver";

const REPO = "Wastarch/Zetla";
const API = "https://gitee.com/api/v5";

function parseArgs(argv) {
  const opts = { before: null, tags: [], dryRun: false, yes: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} 缺少参数值`);
      return value;
    };
    switch (arg) {
      case "--before":
        opts.before = take();
        break;
      case "--tag":
        opts.tags.push(...take().split(",").map((s) => s.trim()).filter(Boolean));
        break;
      case "--dry-run":
      case "-n":
        opts.dryRun = true;
        break;
      case "--yes":
      case "-y":
        opts.yes = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}（--help 看用法）`);
    }
  }
  return opts;
}

function token() {
  const value = process.env.GITEE_TOKEN;
  if (!value) {
    console.error("[gitee-prune] 缺少 GITEE_TOKEN 环境变量（需要目标仓库的 releases 写权限）");
    process.exit(2);
  }
  return value;
}

async function api(method, apiPath) {
  const res = await fetch(`${API}${apiPath}`, {
    method,
    headers: { Authorization: `token ${token()}` },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gitee API ${method} ${apiPath} 失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function listReleases() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await api("GET", `/repos/${REPO}/releases?page=${page}&per_page=100`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

function normalizeTag(tag) {
  return String(tag || "").replace(/^v/i, "");
}

function versionOf(tag) {
  const value = normalizeTag(tag);
  return semver.valid(value) ? value : null;
}

function printHelp() {
  console.log(`Gitee Release 清理

用法：
  node scripts/gitee-prune.mjs --before 0.4.0 [--dry-run] [--yes]
  node scripts/gitee-prune.mjs --tag v0.5.0 [--dry-run] [--yes]
  node scripts/gitee-prune.mjs --before 0.4.0 --tag v0.5.0 [--dry-run] [--yes]

选项：
  --before <版本>     删除版本号低于该值的 Release（如 0.4.0 删掉 0.1.x/0.2.x/0.3.x）
  --tag <tag[,tag]>   额外删除指定 tag（如半成品 v0.5.0），可按逗号给多个
  --dry-run, -n       只列出将删除的内容，不实际删除
  --yes, -y           跳过交互确认

注意：删除 Release 会同时删除其附件，不可恢复。需要环境变量 GITEE_TOKEN。`);
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.before && opts.tags.length === 0) {
    console.error("[gitee-prune] 必须给出 --before <版本> 或 --tag <tag>（--help 看用法）");
    process.exitCode = 2;
    return;
  }

  const releases = await listReleases();
  console.log(`[gitee-prune] 仓库 ${REPO} 共 ${releases.length} 个 Release`);

  const wantedTags = new Set(opts.tags);
  const threshold = opts.before ? semver.valid(normalizeTag(opts.before)) : null;
  if (opts.before && !threshold) {
    console.error(`[gitee-prune] --before 不是合法版本号：${opts.before}`);
    process.exitCode = 2;
    return;
  }

  const targets = releases.filter((r) => {
    const tag = String(r.tag_name || "");
    if (wantedTags.has(tag)) return true;
    if (!threshold) return false;
    const v = versionOf(tag);
    return v ? semver.lt(v, threshold) : false;
  });

  if (targets.length === 0) {
    console.log("[gitee-prune] 没有匹配的 Release，无需删除");
    return;
  }

  console.log(`\n将删除以下 ${targets.length} 个 Release：`);
  for (const r of targets) {
    const assets = Array.isArray(r.assets) ? r.assets.length : 0;
    console.log(`  ${String(r.tag_name).padEnd(12)} id=${r.id}  assets=${assets}`);
  }

  if (opts.dryRun) {
    console.log("\n[dry-run] 未执行删除");
    return;
  }

  if (!opts.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer = "";
    try {
      answer = await rl.question(`\n确认删除以上 ${targets.length} 个 Release？输入 yes 继续：`);
    } finally {
      rl.close();
    }
    if (answer.trim().toLowerCase() !== "yes") {
      console.log("[gitee-prune] 已取消");
      return;
    }
  }

  let deleted = 0;
  for (const r of targets) {
    try {
      await api("DELETE", `/repos/${REPO}/releases/${r.id}`);
      deleted++;
      console.log(`  ✓ 已删除 ${r.tag_name}（id=${r.id}）`);
    } catch (error) {
      console.error(`  ✗ 删除 ${r.tag_name} 失败：${error.message}`);
    }
  }
  console.log(`\n[gitee-prune] 完成：删除 ${deleted}/${targets.length}`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`\n[gitee-prune] ${error.message}\n`);
  process.exitCode = 1;
});
