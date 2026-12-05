// Git 客户端集成 · U3：远程列表解析 / URL 脱敏 / 同步按钮可用性 / 网络错误分类（纯函数）。
// 零 store/IPC 依赖，可 Node 单测；真实执行在 remoteActions.ts / git_sync.rs。
import type { GitRemotesRaw } from "../../types/git";

export interface GitRemoteRow {
  name: string;
  fetchUrl: string;
  /** 与 fetchUrl 不同才在详情里单独显示 */
  pushUrl: string;
  /** `refs/remotes/<name>/HEAD` 指向的短分支名；未知为 null */
  defaultBranch: string | null;
  /** 该远程下的跟踪分支数量（不含 HEAD 符号引用） */
  trackingCount: number;
}

/**
 * 解析 `git remote -v`（每行 `name\turl (fetch|push)`）+ `refs/remotes` 的 symref 段。
 * 没有远程时返回空数组（不是错误）。
 */
export function parseRemotes(raw: GitRemotesRaw): GitRemoteRow[] {
  const byName = new Map<string, { fetchUrl: string; pushUrl: string }>();
  for (const line of raw.remotes.split("\n")) {
    const m = /^(\S+)\t(.+) \((fetch|push)\)\s*$/.exec(line.replace(/\r$/, ""));
    if (!m) continue;
    const [, name, url, kind] = m;
    const row = byName.get(name) ?? { fetchUrl: "", pushUrl: "" };
    if (kind === "fetch") row.fetchUrl = url;
    else row.pushUrl = url;
    byName.set(name, row);
  }

  // symref 段：`refs/remotes/origin/HEAD\0refs/remotes/origin/main\x1e`
  const defaultBranch = new Map<string, string>();
  for (const chunk of raw.refs.split("\x1e")) {
    const record = chunk.replace(/^[\r\n]+/, "");
    if (!record) continue;
    const [ref, symref] = record.split("\0");
    if (!ref || !symref) continue;
    const head = /^refs\/remotes\/([^/]+)\/HEAD$/.exec(ref);
    const target = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(symref);
    if (head && target && head[1] === target[1]) {
      defaultBranch.set(head[1], target[2]);
    }
  }

  // 跟踪分支计数：refs/remotes/<name>/<...>（HEAD 符号引用不算）
  const counts = new Map<string, number>();
  for (const chunk of raw.refs.split("\x1e")) {
    const record = chunk.replace(/^[\r\n]+/, "");
    if (!record) continue;
    const [ref, symref] = record.split("\0");
    if (!ref || symref) continue;
    const m = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref);
    if (!m) continue;
    counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }

  return [...byName.entries()]
    .map(([name, urls]) => ({
      name,
      fetchUrl: urls.fetchUrl,
      pushUrl: urls.pushUrl || urls.fetchUrl,
      defaultBranch: defaultBranch.get(name) ?? null,
      trackingCount: counts.get(name) ?? 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * URL 脱敏：把 `scheme://user:token@host` / `scheme://token@host`（http/https）里的
 * 认证段替换为 `***@`；ssh 的 `git@host` 与 scp-like 没有 token，保持原样，避免丢信息。
 */
export function maskUrl(url: string): string {
  if (!url) return "";
  const schemeMatch = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(url);
  if (!schemeMatch) return url;
  const [, scheme, authority, rest = ""] = schemeMatch;
  if (!authority.includes("@")) return url;
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return `${scheme}://***@${host}${rest}`;
}

/** 远程名前端预校验（与 Rust validate_remote_name 同口径） */
export function remoteNameError(name: string): string | null {
  const n = name.trim();
  if (!n) return "请输入远程名";
  if (n.length > 64) return "远程名最多 64 个字符";
  if (n.startsWith("-")) return "远程名不能以 - 开头";
  if (n.startsWith(".")) return "远程名不能以 . 开头";
  if (!/^[A-Za-z0-9._-]+$/.test(n)) return "远程名只能包含字母、数字、. _ -";
  return null;
}

/** 远程 URL 前端预校验（与 Rust validate_remote_url 同口径） */
export function remoteUrlError(url: string): string | null {
  const u = url.trim();
  if (!u) return "请输入远程 URL";
  if (u.length > 2048) return "远程 URL 过长";
  if (u.startsWith("-")) return "远程 URL 不能以 - 开头";
  if (/[\0\n\r]/.test(u)) return "远程 URL 不能包含换行或控制字符";
  if (u.includes("://")) {
    const scheme = u.slice(0, u.indexOf("://")).toLowerCase();
    if (!["http", "https", "ssh", "git", "file"].includes(scheme)) {
      return `不支持的协议：${scheme}（可用 http/https/ssh/git/file）`;
    }
    return null;
  }
  if (/^[^/]+:.+$/.test(u)) return null; // scp-like / 盘符路径
  if (u.includes("..")) return "本地路径不能包含 ..";
  return null;
}

/** 「关联已有」协议段切换用的两种目标协议 */
export type RemoteUrlProtocol = "https" | "ssh";

/** URL 当前落在哪个协议段；空串按 HTTPS（表单默认）；file/git/本地路径返回 null */
export function urlProtocol(url: string): RemoteUrlProtocol | null {
  const u = url.trim();
  if (!u) return "https";
  if (/^https?:\/\//i.test(u)) return "https";
  if (/^ssh:\/\//i.test(u) || /^[\w.-]+@[^:/]+:/.test(u)) return "ssh";
  return null;
}

/**
 * 在 HTTPS 与 SSH 之间转换常见托管地址：
 *   `https://host/path.git` ↔ `git@host:path.git`（ssh://git@host/path.git 亦归一）。
 * 带 token 的 https 认证段转换时丢弃（token 不该写进 ssh URL）；
 * 无法识别的形态（本地路径 / git:// 等）原样返回，不猜。
 */
export function switchUrlProtocol(url: string, target: RemoteUrlProtocol): string {
  const u = url.trim();
  if (!u) return u;
  if (target === "ssh") {
    const m = /^https?:\/\/(?:[^/@]+@)?([^/]+)\/(.+)$/.exec(u);
    if (!m) return u;
    const [, host, path] = m;
    return `git@${host}:${path.replace(/\/+$/, "")}`;
  }
  const m = /^(?:ssh:\/\/)?([\w.-]+)@([^:/]+)[:/](.+)$/.exec(u);
  if (!m) return u;
  const [, , host, path] = m; // 组 1 是用户名，不参与重组
  return `https://${host}/${path.replace(/\/+$/, "")}`;
}

export interface SyncInput {
  detached: boolean;
  upstream: string | null;
  /** 工作区是否有未提交改动（含未跟踪） */
  dirty: boolean;
  hasRemote: boolean;
  /** 网络操作进行中（同一时刻只允许一个） */
  busy: boolean;
}

export interface SyncAvailability {
  fetch: boolean;
  pull: boolean;
  push: boolean;
  /** 无 upstream 时的「发布分支」入口 */
  publish: boolean;
  pullReason: string | null;
  pushReason: string | null;
  fetchReason: string | null;
}

/** 同步卡按钮禁用规则（设计 §4.5）：detached → Pull/Push 禁用；无 upstream → Pull 禁用；
 *  脏工作区 → Pull 禁用；无远程 → 全部禁用；网络操作中 → 全部禁用。 */
export function syncAvailability(input: SyncInput): SyncAvailability {
  if (!input.hasRemote) {
    return {
      fetch: false,
      pull: false,
      push: false,
      publish: false,
      fetchReason: "先添加一个远程",
      pullReason: "先添加一个远程",
      pushReason: "先添加一个远程",
    };
  }
  const fetch = !input.busy;
  const detachedReason = "分离 HEAD 不能拉取/推送，请先切换到分支";
  const upstreamReason = "未设置上游分支，请先「发布分支」";
  const dirtyReason = "工作区有未提交改动，请先提交或储藏";
  const pull = !input.busy && !input.detached && !!input.upstream && !input.dirty;
  const push = !input.busy && !input.detached;
  const pullReason = pull
    ? null
    : input.busy
      ? "网络操作进行中"
      : input.detached
        ? detachedReason
        : !input.upstream
          ? upstreamReason
          : dirtyReason;
  return {
    fetch,
    pull,
    push,
    publish: push && !input.upstream,
    fetchReason: fetch ? null : "网络操作进行中",
    pullReason,
    pushReason: push ? null : input.busy ? "网络操作进行中" : detachedReason,
  };
}

/** 网络操作错误分类：认证 / 非快进 / host key / 超时 / 其他。 */
export type NetErrorKind = "auth" | "non-fast-forward" | "host-key" | "timeout" | "other";

export interface NetErrorInfo {
  kind: NetErrorKind;
  text: string;
  /** 是否建议去内置终端处理（认证 / host key） */
  terminalHint: boolean;
}

export function classifyNetError(input: {
  message?: string | null;
  stderr?: string | null;
  timedOut?: boolean;
}): NetErrorInfo {
  if (input.timedOut) {
    return {
      kind: "timeout",
      text: "网络操作超时（180s），已终止。请检查网络/代理后重试。",
      terminalHint: false,
    };
  }
  const raw = `${input.stderr ?? ""}\n${input.message ?? ""}`.trim();
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification/i.test(raw)) {
    return {
      kind: "host-key",
      text: "主机密钥未确认。请在内置终端连接一次该远程，确认 fingerprint 后重试。",
      terminalHint: true,
    };
  }
  if (
    /could not read Username|terminal prompts disabled|Authentication failed|Permission denied \(publickey\)|no such identity/i.test(
      raw,
    )
  ) {
    return {
      kind: "auth",
      text: "无法认证：未找到缓存凭据。请在内置终端完成一次登录（或配置 credential.helper）。",
      terminalHint: true,
    };
  }
  if (/non-fast-forward|fetch first|\[rejected\]|Updates were rejected/i.test(raw)) {
    return {
      kind: "non-fast-forward",
      text: "远程包含本地没有的提交，推送被拒绝。请先 Fetch + Pull；确认要覆盖时用「强制推送（with lease）」。",
      terminalHint: false,
    };
  }
  return { kind: "other", text: raw || "网络操作失败", terminalHint: false };
}

/** 网络操作已用时（日志面板用）：`12s` / `1m 05s`。 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/** 「最后 fetch」相对时间；null 显示「尚未 Fetch」。 */
export function lastFetchLabel(ts: number | null, now: number = Date.now()): string {
  if (!ts) return "尚未 Fetch";
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 每个 remote 的「最后 fetch」记忆键（模块级 localStorage，不进 AppSettings）。 */
export function lastFetchKey(root: string, remote: string): string {
  return `zetla.git.fetch.last.v1:${root}:${remote}`;
}
