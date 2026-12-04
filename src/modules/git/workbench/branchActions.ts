// Git 工作台 · U3：分支动作（非纯函数，含 IPC / 确认弹窗 / 事件发布）。
// 纯可用性判定在 branchListModel.ts；这里只负责「真的去做」并统一通知。
import { confirm } from "@tauri-apps/plugin-dialog";
import { gitApi } from "@/ipc/invoke";
import { notify } from "@/project/useProject";
import { useAppStore } from "@/core/store";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { useGitRepoStore } from "./gitRepoStore";
import type { GitBranchRow } from "../branchListModel";

function reloadBranchSlots(): void {
  const st = useGitRepoStore.getState();
  void st.reload("branchList");
  void st.reload("branches");
  void st.reload("status");
}

/** 从当前 HEAD 新建分支并切换（G3 语义，分支页「新建分支」用）。 */
export async function createBranch(root: string, name: string): Promise<boolean> {
  try {
    const result = await gitApi.branchCreate(root, name);
    publishGitMutation(root, "checkout", result);
    reloadBranchSlots();
    notify(`已创建并切换到 ${name}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

export async function checkoutBranch(root: string, name: string): Promise<boolean> {
  try {
    const result = await gitApi.checkoutRef(root, name);
    publishGitMutation(root, "checkout", result);
    notify(`已切换到 ${name}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

export async function renameBranch(root: string, oldName: string, newName: string): Promise<boolean> {
  try {
    const result = await gitApi.branchRename(root, oldName, newName);
    publishGitMutation(root, "branch", result);
    reloadBranchSlots();
    notify(`已重命名 ${oldName} → ${newName}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

/**
 * 删除分支：先走 `-d`；git 拒绝「未合并」时再问一次是否强制删除。
 * 强制删除必须二次确认，且文案明确「提交可能丢失」。
 */
export async function deleteBranch(root: string, row: GitBranchRow): Promise<boolean> {
  try {
    const result = await gitApi.branchDelete(root, row.name, false);
    publishGitMutation(root, "branch", result);
    reloadBranchSlots();
    notify(`已删除 ${row.name}`);
    return true;
  } catch (err) {
    const text = gitErrorText(err);
    if (!/not fully merged|未完全合并|not merged/i.test(text)) {
      notify(text, "err");
      return false;
    }
    const force = await confirm(
      `分支「${row.name}」还有未合并的提交，删除会丢失这些提交。\n\n确定强制删除？`,
      { title: "强制删除分支", kind: "warning", okLabel: "强制删除", cancelLabel: "取消" },
    );
    if (!force) return false;
    try {
      const result = await gitApi.branchDelete(root, row.name, true);
      publishGitMutation(root, "branch", result);
      reloadBranchSlots();
      notify(`已强制删除 ${row.name}`);
      return true;
    } catch (err2) {
      notify(gitErrorText(err2), "err");
      return false;
    }
  }
}

export async function mergeBranch(root: string, name: string): Promise<boolean> {
  try {
    const result = await gitApi.branchMerge(root, name);
    publishGitMutation(root, "merge", result);
    reloadBranchSlots();
    notify(`已把 ${name} 合并到当前分支`);
    return true;
  } catch (err) {
    // 冲突：git:mutated 让侧栏出现冲突横幅，错误原文保留（含冲突文件）
    notify(gitErrorText(err), "err");
    void useGitRepoStore.getState().reload("status");
    return false;
  }
}

export async function rebaseBranch(root: string, name: string): Promise<boolean> {
  const ok = await confirm(
    `把当前分支变基到「${name}」会改写当前分支的提交历史。\n\n确定继续？`,
    { title: "变基", kind: "warning", okLabel: "变基", cancelLabel: "取消" },
  );
  if (!ok) return false;
  try {
    const result = await gitApi.branchRebase(root, name);
    publishGitMutation(root, "rebase", result);
    reloadBranchSlots();
    notify(`已变基到 ${name}`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    void useGitRepoStore.getState().reload("status");
    return false;
  }
}

/** 从某提交 / 某分支新建分支（不切换）。分支名由 UI 弹窗收集。 */
export async function createBranchAt(root: string, name: string, oid: string): Promise<boolean> {
  try {
    const result = await gitApi.branchCreateAt(root, name, oid);
    publishGitMutation(root, "branch", result);
    reloadBranchSlots();
    notify(`已从 ${oid.slice(0, 7)} 创建分支 ${name}（未切换）`);
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

export async function abortOperation(root: string): Promise<boolean> {
  try {
    const result = await gitApi.abortOperation(root);
    publishGitMutation(root, "abort", result);
    notify("已中止当前操作");
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}

export function copyBranchName(name: string): void {
  void navigator.clipboard
    ?.writeText(name)
    .then(() => notify(`已复制分支名：${name}`))
    .catch(() => notify("复制失败", "err"));
}

/** 打开内置终端（认证 / host key 兜底入口） */
export function openTerminal(): void {
  const st = useAppStore.getState();
  if (!st.logVisible) st.toggleLog();
  st.setLogTab("terminal");
}
