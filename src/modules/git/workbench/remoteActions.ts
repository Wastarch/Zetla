// Git 工作台 · U3：远程动作（fetch / pull / push / 远程增删改）。
// 网络命令统一经 netStore 串行化 + git:net-log 日志；错误分类后给出终端兜底建议。
import { confirm } from "@tauri-apps/plugin-dialog";
import { gitApi } from "@/ipc/invoke";
import { notify } from "@/project/useProject";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { classifyNetError, lastFetchKey, type NetErrorInfo, type GitRemoteRow } from "../remoteModel";
import { initNetBridge, useNetStore } from "./netStore";
import { useGitRepoStore } from "./gitRepoStore";

export interface NetResult {
  ok: boolean;
  error?: NetErrorInfo;
}

type NetRun<T> = { ok: true; result: T } | { ok: false; error: NetErrorInfo };

async function runNet<T>(
  label: string,
  fn: (opId: string) => Promise<T>,
): Promise<NetRun<T>> {
  if (useNetStore.getState().busy) {
    return {
      ok: false,
      error: { kind: "other", text: "已有网络操作在进行中，请等待完成", terminalHint: false },
    };
  }
  initNetBridge();
  const opId = useNetStore.getState().begin(label);
  try {
    const result = await fn(opId);
    useNetStore.getState().finish(true, null);
    return { ok: true, result };
  } catch (err) {
    const e = err as { message?: string; stderr?: string; timedOut?: boolean };
    const info = classifyNetError({ message: e?.message, stderr: e?.stderr, timedOut: e?.timedOut });
    useNetStore.getState().finish(false, info.text);
    return { ok: false, error: info };
  }
}

function refreshAfterNet(actions: Array<"status" | "branchList" | "syncPreview" | "remotes" | "refs">): void {
  const st = useGitRepoStore.getState();
  for (const name of actions) void st.reload(name);
}

export function rememberFetchTime(root: string, remote: string): void {
  try {
    localStorage.setItem(lastFetchKey(root, remote), String(Date.now()));
  } catch {
    // localStorage 配额/隐私模式：最后 fetch 时间只是提示，不阻断操作
  }
}

export function readFetchTime(root: string, remote: string): number | null {
  try {
    const raw = localStorage.getItem(lastFetchKey(root, remote));
    const n = Number(raw ?? "0");
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** 同步卡 / 详情显示的「最后 Fetch」：单远程与「Fetch 全部」取较新者 */
export function readLastFetch(root: string, remote: string | null): number | null {
  const one = remote ? readFetchTime(root, remote) : null;
  const all = readFetchTime(root, "all");
  const ts = Math.max(one ?? 0, all ?? 0);
  return ts > 0 ? ts : null;
}

export async function fetchRemote(
  root: string,
  remote: string | null,
  prune = false,
): Promise<NetResult> {
  const res = await runNet(`Fetch ${remote ?? "全部远程"}`, (opId) =>
    gitApi.fetch(root, opId, remote, prune),
  );
  if (!res.ok) {
    notify(res.error.text, "err");
    return { ok: false, error: res.error };
  }
  publishGitMutation(root, "fetch", res.result);
  rememberFetchTime(root, remote ?? "all");
  refreshAfterNet(["syncPreview", "branchList", "refs", "remotes"]);
  notify(prune ? "Fetch 完成（已 prune 远程分支）" : "Fetch 完成");
  return { ok: true };
}

export async function pullRemote(root: string, mode: "merge" | "rebase"): Promise<NetResult> {
  const res = await runNet(mode === "rebase" ? "Pull（rebase）" : "Pull（merge）", (opId) =>
    gitApi.pull(root, opId, mode),
  );
  if (!res.ok) {
    notify(res.error.text, "err");
    // 冲突时状态文件已变化：刷新 status 让冲突横幅出现
    refreshAfterNet(["status", "syncPreview", "branchList"]);
    return { ok: false, error: res.error };
  }
  publishGitMutation(root, "pull", res.result);
  refreshAfterNet(["status", "branchList", "syncPreview", "refs"]);
  notify(mode === "rebase" ? "Pull 完成（rebase）" : "Pull 完成");
  return { ok: true };
}

export interface PushOptions {
  remote: string;
  branch: string;
  /** 首次推送：--set-upstream，成功后 UI 的 Push 变成普通 Push */
  publish: boolean;
  forceWithLease: boolean;
}

export async function pushRemote(root: string, opts: PushOptions): Promise<NetResult> {
  const label = opts.publish
    ? `发布分支 ${opts.branch}`
    : opts.forceWithLease
      ? `强制推送 ${opts.branch}（with lease）`
      : `Push ${opts.branch}`;
  const res = await runNet(label, (opId) =>
    gitApi.push(root, opId, opts.remote, opts.branch, opts.publish, opts.forceWithLease),
  );
  if (!res.ok) {
    notify(res.error.text, "err");
    refreshAfterNet(["syncPreview", "branchList"]);
    return { ok: false, error: res.error };
  }
  publishGitMutation(root, "push", res.result);
  refreshAfterNet(["syncPreview", "branchList", "refs", "status"]);
  notify(opts.publish ? `已发布 ${opts.branch} 并设置上游` : opts.forceWithLease ? "强制推送完成" : "Push 完成");
  return { ok: true };
}

/** 强制推送前二次确认：必须显示目标远程/分支与「会覆盖远端提交」。 */
export async function confirmForcePush(opts: PushOptions): Promise<boolean> {
  return confirm(
    `强制推送到 ${opts.remote}/${opts.branch} 会覆盖远程上本地没有的提交（--force-with-lease 只保护别人新推的提交）。\n\n确定继续？`,
    { title: "强制推送（with lease）", kind: "warning", okLabel: "强制推送", cancelLabel: "取消" },
  );
}

export async function addRemote(root: string, name: string, url: string): Promise<string | null> {
  try {
    const result = await gitApi.remoteAdd(root, name, url);
    publishGitMutation(root, "remote", result);
    refreshAfterNet(["remotes", "refs", "branchList"]);
    notify(`已添加远程 ${name}`);
    return null;
  } catch (err) {
    return gitErrorText(err);
  }
}

export async function updateRemoteUrl(root: string, name: string, url: string): Promise<string | null> {
  try {
    const result = await gitApi.remoteSetUrl(root, name, url);
    publishGitMutation(root, "remote", result);
    refreshAfterNet(["remotes", "branchList"]);
    notify(`已更新 ${name} 的 URL`);
    return null;
  } catch (err) {
    return gitErrorText(err);
  }
}

export async function removeRemote(root: string, row: GitRemoteRow): Promise<boolean> {
  const ok = await confirm(
    `删除远程「${row.name}」会移除本地 refs/remotes/${row.name}/* 跟踪引用（不会删除远程服务器上的仓库）。\n\n确定继续？`,
    { title: "删除远程", kind: "warning", okLabel: "删除", cancelLabel: "取消" },
  );
  if (!ok) return false;
  try {
    const result = await gitApi.remoteRemove(root, row.name);
    publishGitMutation(root, "remote", result);
    refreshAfterNet(["remotes", "refs", "branchList"]);
    notify(`已删除远程 ${row.name}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

/** 复制原始 URL 前二次确认（防止把带 token 的地址误贴到聊天/文档）。 */
export async function copyRemoteUrl(url: string): Promise<void> {
  const ok = await confirm(
    "该地址可能包含访问令牌。复制后请勿粘贴到公开位置。\n\n确定复制原始 URL？",
    { title: "复制远程 URL", kind: "warning", okLabel: "复制", cancelLabel: "取消" },
  );
  if (!ok) return;
  void navigator.clipboard
    ?.writeText(url)
    .then(() => notify("已复制远程 URL"))
    .catch(() => notify("复制失败", "err"));
}

export function currentBranch(): string | null {
  return useGitRepoStore.getState().status.data?.branch ?? null;
}

export function hasRemotes(): boolean {
  return (useGitRepoStore.getState().remotes.data?.length ?? 0) > 0;
}

export function primaryRemote(): string {
  const rows = useGitRepoStore.getState().remotes.data ?? [];
  return rows.find((r) => r.name === "origin")?.name ?? rows[0]?.name ?? "origin";
}
