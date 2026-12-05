// Git 工作台 · U3：储藏动作（创建 / 应用 / 弹出 / 删除 / 从储藏建分支）。
// stash 是本地改盘操作：成功后发 git:mutated（action=stash，paths 粒度刷新缓冲）。
import { confirm } from "@tauri-apps/plugin-dialog";
import { gitApi } from "@/ipc/invoke";
import { notify } from "@/project/useProject";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { useGitRepoStore } from "./gitRepoStore";
import { stashConfirmText, type GitStashRow } from "../stashModel";

function refreshStashSlots(): void {
  const st = useGitRepoStore.getState();
  void st.reload("stashes");
  void st.reload("status");
  void st.reload("numstat");
  void st.reload("branchList");
}

/** 创建储藏；返回错误文本（弹窗内展示），成功返回 null。 */
export async function createStash(
  root: string,
  message: string,
  includeUntracked: boolean,
): Promise<string | null> {
  try {
    const result = await gitApi.stashPush(root, message.trim() || null, includeUntracked);
    publishGitMutation(root, "stash", result);
    refreshStashSlots();
    notify(message.trim() ? `已储藏：${message.trim()}` : "已储藏当前改动");
    return null;
  } catch (err) {
    return gitErrorText(err);
  }
}

export async function applyStash(root: string, row: GitStashRow): Promise<boolean> {
  try {
    const result = await gitApi.stashApply(root, row.index);
    publishGitMutation(root, "stash", result);
    refreshStashSlots();
    notify(`已应用 ${row.ref}（储藏仍保留）`);
    return true;
  } catch (err) {
    // 冲突时 git 会保留 stash：只报错，不自动 drop
    notify(gitErrorText(err), "err");
    void useGitRepoStore.getState().reload("status");
    return false;
  }
}

export async function popStash(root: string, row: GitStashRow): Promise<boolean> {
  const ok = await confirm(stashConfirmText(row, "pop"), {
    title: "应用并删除储藏",
    kind: "warning",
    okLabel: "应用并删除",
    cancelLabel: "取消",
  });
  if (!ok) return false;
  try {
    const result = await gitApi.stashPop(root, row.index);
    publishGitMutation(root, "stash", result);
    refreshStashSlots();
    notify(`已弹出 ${row.ref}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    void useGitRepoStore.getState().reload("status");
    return false;
  }
}

export async function dropStash(root: string, row: GitStashRow): Promise<boolean> {
  const ok = await confirm(stashConfirmText(row, "drop"), {
    title: "删除储藏",
    kind: "warning",
    okLabel: "删除",
    cancelLabel: "取消",
  });
  if (!ok) return false;
  try {
    const result = await gitApi.stashDrop(root, row.index);
    publishGitMutation(root, "stash", result);
    refreshStashSlots();
    notify(`已删除 ${row.ref}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

/** 从储藏建分支：成功后切到新分支，stash 条目消失。 */
export async function stashToBranch(
  root: string,
  row: GitStashRow,
  name: string,
): Promise<string | null> {
  try {
    const result = await gitApi.stashBranch(root, name, row.index);
    publishGitMutation(root, "checkout", result);
    refreshStashSlots();
    notify(`已从 ${row.ref} 创建并切换到 ${name}`);
    return null;
  } catch (err) {
    return gitErrorText(err);
  }
}
