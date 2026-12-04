// Git 工作台 · U2：Graph 与右栏提交详情共用的动作实现（非纯函数，含 IPC / 缓冲）。
// 纯可用性判定在 commitActionModel.ts；这里只负责「真的去做」。
import { useBuffersStore } from "@/editor/useBuffers";
import { gitApi } from "@/ipc/invoke";
import { notify } from "@/project/useProject";
import { gitErrorText } from "../gitClient";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";

/** 打开某文件在指定提交的源码差异（第一父 → 该提交；根提交用空树）。 */
export async function openCommitDiff(root: string, oid: string, path: string): Promise<void> {
  try {
    const text = await gitApi.diffCommit(root, oid, path);
    useBuffersStore.getState().openDiff({
      path,
      staged: false,
      untracked: false,
      text,
      commit: oid,
    });
  } catch (err) {
    notify(gitErrorText(err), "err");
  }
}

/** Graph 选中 / 右栏点父提交跳转：选中态单源，Graph 与详情都读它。 */
export function selectCommit(oid: string, parents: string[] = [], subject = ""): void {
  useGitWorkbenchStore
    .getState()
    .setSelection({ kind: "commit", id: oid, parents, subject });
}

export function clearCommitSelection(): void {
  const cur = useGitWorkbenchStore.getState().selection;
  if (cur?.kind === "commit") useGitWorkbenchStore.getState().setSelection(null);
}
