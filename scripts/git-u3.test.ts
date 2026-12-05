// Git 工作台 · U3 纯逻辑单测：分支列表解析 / 远程解析与脱敏 / 同步可用性 / 网络错误分类 / 储藏解析。
// 运行：node --experimental-strip-types scripts/git-u3.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）。
import {
  branchActionsAvailable,
  branchRemoteOf,
  branchShortName,
  branchTimeLabel,
  branchTrackLabel,
  branchesEmpty,
  groupBranches,
  parseBranchList,
  parseTrack,
  type GitBranchRow,
} from "../src/modules/git/branchListModel.ts";
import {
  classifyNetError,
  formatElapsed,
  lastFetchKey,
  lastFetchLabel,
  maskUrl,
  parseRemotes,
  remoteNameError,
  remoteUrlError,
  switchUrlProtocol,
  syncAvailability,
  urlProtocol,
} from "../src/modules/git/remoteModel.ts";
import {
  parseStashList,
  parseStashMessage,
  stashConfirmText,
  stashMessageError,
  stashTimeLabel,
  stashTitle,
} from "../src/modules/git/stashModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string): void {
  total++;
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}
function eq<T>(got: T, want: T, msg: string): void {
  check(Object.is(got, want), `${msg}（得到 ${String(got)}，期望 ${String(want)}）`);
}
function deepEq(got: unknown, want: unknown, msg: string): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(a === b, `${msg}（得到 ${a}，期望 ${b}）`);
}

// ── 分支：track 解析 ──────────────────────────────────────────
eq(parseTrack(""), null, "无 upstream → track=null");
eq(parseTrack("[]"), null, "完全同步 → track=null");
deepEq(parseTrack("[ahead 2]"), { ahead: 2, behind: 0, gone: false }, "仅 ahead");
deepEq(parseTrack("[behind 3]"), { ahead: 0, behind: 3, gone: false }, "仅 behind");
deepEq(parseTrack("[ahead 1, behind 4]"), { ahead: 1, behind: 4, gone: false }, "ahead+behind");
deepEq(parseTrack("[gone]"), { ahead: 0, behind: 0, gone: true }, "upstream 被删除");
eq(parseTrack("[ahead 0, behind 0]"), null, "显式零 → null");

// ── 分支：for-each-ref 原文解析 ────────────────────────────────
// 格式：%(HEAD)%00%(refname:short)%00%(refname)%00%(objectname)%00%(upstream:short)%
//       00%(upstream:track)%00%(committerdate:unix)%00%(subject)%00%(symref)%x1e
function rec(fields: string[]): string {
  return `${fields.join("\0")}\x1e\n`;
}
const localMain = ["*", "main", "refs/heads/main", "aaa1", "origin/main", "[ahead 1]", "1700000000", "提交 A", ""];
const localFeat = [" ", "feat/x", "refs/heads/feat/x", "bbb2", "", "", "1699990000", "提交 B", ""];
const remoteMain = [" ", "origin/main", "refs/remotes/origin/main", "aaa9", "", "", "1700000100", "远程 A", ""];
const remoteHead = [" ", "origin/HEAD", "refs/remotes/origin/HEAD", "aaa9", "", "", "1700000100", "远程 A", "refs/remotes/origin/main"];
const tagLine = [" ", "v1.0", "refs/tags/v1.0", "ccc3", "", "", "1600000000", "tag", ""];

const parsed = parseBranchList(
  [localMain, localFeat, remoteMain, remoteHead, tagLine].map(rec).join(""),
);
eq(parsed.length, 3, "跳过符号引用与非 heads/remotes 引用");
eq(parsed[0].name, "main", "首条分支名");
eq(parsed[0].current, true, "HEAD=* → current");
eq(parsed[0].remote, false, "refs/heads → 本地");
eq(parsed[0].upstream, "origin/main", "upstream 解析");
deepEq(parsed[0].track, { ahead: 1, behind: 0, gone: false }, "track 解析接入");
eq(parsed[1].current, false, "HEAD=空格 → 非 current（不能被 trim 掉）");
eq(parsed[1].upstream, null, "空 upstream → null");
eq(parsed[1].track, null, "空 track → null");
eq(parsed[2].remote, true, "refs/remotes → 远程");
eq(parseBranchList("").length, 0, "空输入 → 空数组");
eq(parseBranchList("\n\x1e\n").length, 0, "只有分隔符 → 空数组");

// ── 分支：分组 / 命名 / 动作 ───────────────────────────────────
const rows: GitBranchRow[] = [
  { name: "old", fullRef: "refs/heads/old", oid: "o1", current: false, remote: false, upstream: null, track: null, timestamp: 100, subject: "" },
  { name: "main", fullRef: "refs/heads/main", oid: "o2", current: true, remote: false, upstream: "origin/main", track: { ahead: 2, behind: 0, gone: false }, timestamp: 50, subject: "" },
  { name: "newer", fullRef: "refs/heads/newer", oid: "o3", current: false, remote: false, upstream: null, track: null, timestamp: 300, subject: "" },
  { name: "origin/main", fullRef: "refs/remotes/origin/main", oid: "o4", current: false, remote: true, upstream: null, track: null, timestamp: 400, subject: "" },
  { name: "upstream/dev", fullRef: "refs/remotes/upstream/dev", oid: "o5", current: false, remote: true, upstream: null, track: null, timestamp: 500, subject: "" },
];
const groups = groupBranches(rows, 2);
deepEq(groups.local.map((r) => r.name), ["main", "newer", "old"], "本地：当前分支优先，其余按时间倒序");
deepEq(groups.remote.map((r) => r.name), ["origin/main", "upstream/dev"], "远程：按名字排序");
deepEq(groups.recent.map((r) => r.name), ["newer", "old"], "recent 取时间前 N（不含当前分支优先级）");

eq(branchRemoteOf(groups.local[0]), null, "本地分支没有远程名前缀");
eq(branchRemoteOf(rows[3]), "origin", "远程分支取第一段");
eq(branchShortName(rows[3]), "main", "远程分支去前缀");
eq(branchShortName(rows[4]), "dev", "多级远程名去前缀");
eq(branchShortName(rows[0]), "old", "本地分支原样");
eq(branchTrackLabel({ ahead: 2, behind: 1, gone: false }), "↑2 ↓1", "track 标签");
eq(branchTrackLabel({ ahead: 0, behind: 0, gone: true }), "upstream 已删除", "gone 标签");
eq(branchTrackLabel(null), "", "无 track → 空标签");
eq(branchTimeLabel(0), "—", "时间 0 → 破折号");
check(branchTimeLabel(1700000000, 1700000000_000) === "刚刚", "同一时刻 → 刚刚");

const cur = branchActionsAvailable(rows[1]);
eq(cur.checkout, false, "当前分支不给自己切换");
eq(cur.delete, false, "当前分支不能删除");
eq(cur.merge, false, "当前分支不能合并自身");
eq(cur.rename, true, "当前分支可重命名");
const remoteAvail = branchActionsAvailable(rows[3]);
eq(remoteAvail.checkout, false, "远程分支不能直接切换");
eq(remoteAvail.merge, false, "远程分支不能合并");
eq(remoteAvail.delete, false, "远程分支不能删除");
eq(remoteAvail.createFrom, true, "远程分支可从此刻新建本地分支");
const other = branchActionsAvailable(rows[0]);
eq(other.checkout && other.merge && other.rebase && other.delete, true, "普通本地分支动作全开");
eq(branchesEmpty([]), true, "空列表");
eq(branchesEmpty(rows), false, "非空列表");

// ── 远程：解析 / 脱敏 / 校验 ───────────────────────────────────
const remotes = parseRemotes({
  root: "/repo",
  remotes: [
    "origin\thttps://user:token@github.com/u/r.git (fetch)",
    "origin\thttps://user:token@github.com/u/r.git (push)",
    "backup\tgit@example.com:u/r.git (fetch)",
    "backup\tgit@example.com:u/r.git (push)",
    "origin\thttps://github.com/u/other.git (push)",
  ].join("\n"),
  refs: [
    "refs/remotes/origin/HEAD\0refs/remotes/origin/main",
    "refs/remotes/origin/main\0",
    "refs/remotes/origin/dev\0",
    "refs/remotes/backup/HEAD\0refs/remotes/backup/trunk",
    "refs/remotes/backup/trunk\0",
  ].join("\x1e"),
});
eq(remotes.length, 2, "去重后两个远程");
eq(remotes[0].name, "backup", "按名字排序");
eq(remotes[1].name, "origin", "第二项 origin");
eq(remotes[1].fetchUrl, "https://user:token@github.com/u/r.git", "fetch URL 原样保留（打码在展示层）");
eq(remotes[1].pushUrl, "https://github.com/u/other.git", "push URL 与 fetch 不同则单独保留");
eq(remotes[1].defaultBranch, "main", "symref 解析默认分支");
eq(remotes[1].trackingCount, 2, "跟踪分支计数不含 HEAD 符号引用");
eq(remotes[0].defaultBranch, "trunk", "第二个远程默认分支");
eq(parseRemotes({ root: "/r", remotes: "", refs: "" }).length, 0, "没有远程 → 空数组");

eq(maskUrl("https://user:ghp_xxx@github.com/u/r.git"), "https://***@github.com/u/r.git", "http 认证段打码");
eq(maskUrl("https://ghp_xxx@github.com/u/r.git"), "https://***@github.com/u/r.git", "仅 token 也打码");
eq(maskUrl("https://github.com/u/r.git"), "https://github.com/u/r.git", "无认证段原样");
eq(maskUrl("git@github.com:u/r.git"), "git@github.com:u/r.git", "scp-like 原样（不含 token）");
eq(maskUrl(""), "", "空串原样");

eq(remoteNameError(""), "请输入远程名", "空远程名");
eq(remoteNameError("origin"), null, "合法远程名");
eq(remoteNameError("a.b_c-1"), null, "合法字符集");
eq(remoteNameError("-x"), "远程名不能以 - 开头", "拒绝选项注入");
eq(remoteNameError(".hidden"), "远程名不能以 . 开头", "拒绝点开头");
eq(remoteNameError("远程"), "远程名只能包含字母、数字、. _ -", "拒绝非 ASCII");
eq(remoteNameError("a".repeat(65)), "远程名最多 64 个字符", "长度上限");

eq(remoteUrlError(""), "请输入远程 URL", "空 URL");
eq(remoteUrlError("https://x/y.git"), null, "https 合法");
eq(remoteUrlError("ssh://git@x/y.git"), null, "ssh 合法");
eq(remoteUrlError("git@github.com:u/r.git"), null, "scp-like 合法");
eq(remoteUrlError("file:///tmp/r"), null, "file 合法");
eq(remoteUrlError("ftp://x/y"), "不支持的协议：ftp（可用 http/https/ssh/git/file）", "拒绝 ftp");
eq(remoteUrlError("--upload-pack=evil"), "远程 URL 不能以 - 开头", "拒绝选项注入");
eq(remoteUrlError("https://x/y\nrm -rf"), "远程 URL 不能包含换行或控制字符", "拒绝换行注入");

// ── 远程：同步按钮可用性 ───────────────────────────────────────
const base = { detached: false, upstream: "origin/main", dirty: false, hasRemote: true, busy: false };
const ok = syncAvailability(base);
eq(ok.fetch && ok.pull && ok.push, true, "正常状态全开");
eq(ok.publish, false, "有 upstream 不显示发布");
eq(ok.pullReason, null, "正常状态无禁用原因");

const noRemote = syncAvailability({ ...base, hasRemote: false });
eq(noRemote.fetch || noRemote.pull || noRemote.push, false, "无远程全部禁用");
eq(noRemote.pullReason, "先添加一个远程", "无远程原因");

const dirty = syncAvailability({ ...base, dirty: true });
eq(dirty.pull, false, "脏工作区禁止 Pull");
eq(dirty.push, true, "脏工作区仍可 Push");
eq(dirty.pullReason, "工作区有未提交改动，请先提交或储藏", "脏工作区原因");

const noUp = syncAvailability({ ...base, upstream: null });
eq(noUp.pull, false, "无 upstream 禁止 Pull");
eq(noUp.publish, true, "无 upstream 提供发布分支");
eq(noUp.pullReason, "未设置上游分支，请先「发布分支」", "无 upstream 原因");

const detached = syncAvailability({ ...base, detached: true });
eq(detached.pull || detached.push, false, "分离 HEAD 禁止 Pull/Push");
check(detached.pushReason!.includes("分离 HEAD"), "分离 HEAD 原因");

const busy = syncAvailability({ ...base, busy: true });
eq(busy.fetch || busy.pull || busy.push, false, "网络操作进行中全部禁用");
eq(busy.fetchReason, "网络操作进行中", "busy 原因");

// ── 远程：错误分类 / 耗时 / 时间标签 ───────────────────────────
eq(classifyNetError({ timedOut: true }).kind, "timeout", "超时优先");
eq(classifyNetError({ stderr: "Host key verification failed." }).kind, "host-key", "host key");
eq(
  classifyNetError({ stderr: "fatal: could not read Username for 'https://x': terminal prompts disabled" }).kind,
  "auth",
  "认证失败",
);
eq(classifyNetError({ stderr: "Permission denied (publickey)." }).kind, "auth", "publickey 拒绝");
eq(classifyNetError({ stderr: "! [rejected] main -> main (non-fast-forward)" }).kind, "non-fast-forward", "非快进");
eq(classifyNetError({ stderr: "fatal: something else" }).kind, "other", "其他");
eq(classifyNetError({ stderr: "fatal: something else" }).text, "fatal: something else", "其他类保留原文");
eq(classifyNetError({}).text, "网络操作失败", "空输入兜底文案");
eq(classifyNetError({ stderr: "Host key verification failed." }).terminalHint, true, "host key 建议去终端");
eq(classifyNetError({ stderr: "! [rejected] main -> main" }).terminalHint, false, "非快进不引导终端");

eq(formatElapsed(0), "0s", "耗时 0");
eq(formatElapsed(12_400), "12s", "耗时秒级");
eq(formatElapsed(65_000), "1m 05s", "耗时跨分钟");
eq(formatElapsed(600_000), "10m 00s", "耗时十分钟");

eq(lastFetchLabel(null), "尚未 Fetch", "无记录");
eq(lastFetchLabel(1_000, 1_000), "刚刚", "刚刚 fetch");
eq(lastFetchLabel(1_000, 1_000 + 5 * 60_000), "5 分钟前", "分钟前");
eq(lastFetchLabel(1_000, 1_000 + 3 * 3_600_000), "3 小时前", "小时前");
eq(lastFetchLabel(1_000, 1_000 + 2 * 86_400_000), "2 天前", "天前");
eq(lastFetchKey("/repo", "origin"), "zetla.git.fetch.last.v1:/repo:origin", "fetch 时间键含仓库与远程");

// ── 储藏：解析 / 文案 / 校验 ───────────────────────────────────
deepEq(parseStashMessage("WIP on main: abc1234 修复排版"), { branch: "main", message: "修复排版" }, "WIP 形式去短哈希");
deepEq(parseStashMessage("On feat/x: 临时保存"), { branch: "feat/x", message: "临时保存" }, "自定义消息形式");
deepEq(parseStashMessage("奇怪的消息"), { branch: null, message: "奇怪的消息" }, "无法识别 → 原文");
deepEq(parseStashMessage("On main:"), { branch: "main", message: "" }, "空消息");

const stashRaw = [
  "stash@{0}\x001700000000\x00WIP on main: abc1234 提交 A",
  "stash@{1}\x001699999000\x00On feat/x: 临时保存",
  "垃圾记录",
].join("\x1e");
const stashRows = parseStashList(stashRaw);
eq(stashRows.length, 2, "跳过无法解析的记录");
eq(stashRows[0].index, 0, "下标 0");
eq(stashRows[0].ref, "stash@{0}", "保留完整引用供展示");
eq(stashRows[0].branch, "main", "来源分支");
eq(stashRows[0].message, "提交 A", "WIP 消息取摘要");
eq(stashRows[1].index, 1, "下标 1");
eq(parseStashList("").length, 0, "空输入 → 空数组");
eq(
  parseStashList(["stash@{2}\x001700000000\x00On a: x", "stash@{0}\x001700000000\x00On b: y"].join("\x1e"))[0].index,
  0,
  "按下标升序排序",
);

eq(stashTitle(stashRows[0]), "提交 A", "标题优先消息");
eq(stashTitle({ index: 3, ref: "stash@{3}", timestamp: 0, rawMessage: "", branch: null, message: "" }), "stash@{3}", "无消息无分支回退引用");
eq(stashTimeLabel(stashRows[0], 1700000000_000), "刚刚", "储藏时间标签");
eq(stashTimeLabel({ index: 0, ref: "s", timestamp: 0, rawMessage: "", branch: null, message: "" }), "—", "无时间");

check(stashConfirmText(stashRows[0], "drop").includes("stash@{0}"), "drop 文案带下标");
check(stashConfirmText(stashRows[0], "drop").includes("无法恢复"), "drop 文案说明不可恢复");
check(stashConfirmText(stashRows[1], "pop").includes("feat/x"), "pop 文案带来源分支");
check(stashConfirmText(stashRows[1], "pop").includes("冲突"), "pop 文案说明冲突时保留");

eq(stashMessageError("好的消息"), null, "合法消息");
eq(stashMessageError("换\n行"), "消息不能包含换行或控制字符", "拒绝换行");
eq(stashMessageError("x".repeat(501)), "消息最多 500 字", "长度上限");
eq(stashMessageError("🎉".repeat(500)), null, "按字符数而非 UTF-16 长度计（500 个 emoji 合法）");

// 远程 URL 协议判断 / 切换（关联已有内联表单用）
eq(urlProtocol(""), "https", "空串按表单默认 HTTPS");
eq(urlProtocol("https://github.com/u/r.git"), "https", "https 识别");
eq(urlProtocol("http://gitee.com/u/r.git"), "https", "http 归入 https 段");
eq(urlProtocol("git@github.com:u/r.git"), "ssh", "scp-like 识别为 ssh");
eq(urlProtocol("ssh://git@github.com/u/r.git"), "ssh", "ssh:// 识别");
eq(urlProtocol("file:///tmp/repo"), null, "file 不归入两段");
eq(urlProtocol("D:/code/repo"), null, "盘符路径不归入两段");

eq(switchUrlProtocol("https://github.com/u/r.git", "ssh"), "git@github.com:u/r.git", "https → scp-like");
eq(switchUrlProtocol("https://token@github.com/u/r.git", "ssh"), "git@github.com:u/r.git", "认证段丢弃");
eq(switchUrlProtocol("git@github.com:u/r.git", "https"), "https://github.com/u/r.git", "scp-like → https");
eq(switchUrlProtocol("ssh://git@gitlab.com/u/r.git", "https"), "https://gitlab.com/u/r.git", "ssh:// → https");
eq(switchUrlProtocol("https://github.com/u/r.git/", "ssh"), "git@github.com:u/r.git", "尾部斜杠清掉，路径保留");
eq(switchUrlProtocol("file:///tmp/repo", "ssh"), "file:///tmp/repo", "无法识别原样返回");
eq(switchUrlProtocol("", "ssh"), "", "空串原样返回");

if (failures > 0) {
  console.error(`\n${failures}/${total} 项断言失败`);
  process.exit(1);
}
console.log(`git-u3: ${total} 项断言全部通过`);
