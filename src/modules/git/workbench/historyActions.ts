import { useGitRepoStore } from "./gitRepoStore";
// Git 工作台 · U4：文件历史入口与「恢复历史版本」动作（非纯函数：含 IPC / 缓冲 / 确认框）。
import { confirm } from "@tauri-apps/plugin-dialog";
import { useBuffersStore } from "@/editor/useBuffers";
import { gitApi } from "@/ipc/invoke";
import { notify } from "@/project/useProject";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { restoreConfirmText, relativeToRoot, type HistoryMode } from "../historyModel";
import { selectCommit } from "./commitActions";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";

/**
 * 打开某文件的「文件历史」页（由项目树 / 标签页右键调用）。
 * 页签是单例 git-page：已打开则只换目标并切到 history 页，不新开标签。
 */
export function openFileHistory(absPath: string, mode: HistoryMode = "log"): void {
  const root = useGitRepoStore.getState().root;
  if (!root) {
    notify("请先打开一个项目", "err");
    return;
  }
  const rel = relativeToRoot(root, absPath);
  if (!rel) {
    notify("该文件不在当前项目内，无法查看历史", "err");
    return;
  }
  const store = useGitWorkbenchStore.getState();
  // 换文件时清掉上一个文件的选中提交，避免右栏显示与当前列表无关的详情
  if (store.historyTarget?.path !== rel) store.setSelection(null);
  store.setHistoryTarget({ path: rel, mode });
  useBuffersStore.getState().openGitWorkbench("history");
}

/** 跳到 Graph 并选中该提交（Blame / 历史行点击共用） */
export function openCommitInGraph(oid: string): void {
  useBuffersStore.getState().openGitWorkbench("graph");
  selectCommit(oid, []);
}

export interface RestoreOutcome {
  ok: boolean;
  error?: string;
}

/**
 * 把文件恢复为某提交的版本。二次确认明确「覆盖工作区、未保存改动会丢」，
 * 成功后按 paths 重读该文件缓冲（restore 走 paths 粒度，不重读整个工作区）。
 */
export async function restoreFileVersion(
  root: string,
  path: string,
  oid: string,
  author: string,
  timestamp: number,
): Promise<RestoreOutcome> {
  const ok = await confirm(restoreConfirmText(path, oid, author, timestamp), {
    title: "恢复历史版本",
    kind: "warning",
    okLabel: "恢复并覆盖",
    cancelLabel: "取消",
  });
  if (!ok) return { ok: false };
  try {
    const res = await gitApi.restorePathAt(root, path, oid);
    publishGitMutation(root, "restore", res);
    notify(`已将 ${path} 恢复到 ${oid.slice(0, 7)}`);
    return { ok: true };
  } catch (err) {
    const text = gitErrorText(err);
    notify(text, "err");
    return { ok: false, error: text };
  }
}

/** 复制完整哈希（历史行/详情共用；失败给手动选择提示） */
export function copyHash(oid: string): void {
  void navigator.clipboard?.writeText(oid).then(
    () => notify("已复制完整提交哈希"),
    () => notify("复制失败，请手动选择哈希", "err"),
  );
}
