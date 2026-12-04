// Git 工作台 · U2：Graph 与右栏提交详情共用的动作实现（非纯函数，含 IPC / 缓冲）。
// 纯可用性判定在 commitActionModel.ts；这里只负责「真的去做」。
import { useBuffersStore } from "@/editor/useBuffers";
import { buildCommitDiffPayload } from "@/diff/commitDiffModel";
import { isTexSource } from "@/diff/pdfStageModel";
import { useReviewStore } from "@/diff/reviewStore";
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

/**
 * U2b：打开「该提交 vs 第一父提交」的排版对照。
 * 先建审阅会话（结构化 hunk 秒出），成功后再切 diff buffer；失败回落源码 diff，
 * 不留一个只有错误提示的空壳标签。两侧内容都来自 Git，工作区脏缓冲不阻塞。
 */
export async function openCommitPdfDiff(
  root: string,
  oid: string,
  baseOid: string,
  path: string,
): Promise<void> {
  if (!isTexSource(path)) {
    notify("该文件不是 TeX 源码，无法生成 PDF 对照", "err");
    return;
  }
  const payload = buildCommitDiffPayload({ path, baseOid, targetOid: oid });
  try {
    const session = await useReviewStore.getState().startSession({
      root,
      path,
      endpoint: "commit-vs-parent",
      baseOid: payload.baseOid,
      targetOid: payload.targetOid,
    });
    if (session.error) throw new Error(session.error);
    useBuffersStore.getState().openDiff(payload);
  } catch (err) {
    notify(`PDF 对照失败，已回落到源码差异：${gitErrorText(err)}`, "err");
    await openCommitDiff(root, oid, path);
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
