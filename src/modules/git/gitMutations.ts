// Git 客户端集成 · G1：命令回执 → 总线事件 + 外部重载联动。
// 复用 externalReload 的「脏缓冲不覆盖」规则：git 改盘后非脏文本标签静默重读，脏缓冲保持用户内容。
import { bus } from "@/core/bus";
import { BusEvents } from "@/ipc/events";
import { shouldReloadOnExternalChange } from "@/editor/externalReload";
import { useBuffersStore } from "@/editor/useBuffers";
import { notify, useProjectStore } from "@/project/useProject";
import type { GitMutatedPayload, GitMutation, GitMutationAction } from "@/types/git";

/** 相对路径拼绝对（用于与缓冲 path 做规范化匹配；pathKey 不区分斜杠方向） */
function absoluteOf(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${rel.replace(/\\/g, "/")}`;
}

/**
 * 动作 → 刷新粒度（U0 起把 U2–U4 的动作名先接进类型与策略，命令本身后续切片再接）：
 *   · full  整个工作区可能变了 → 全量重读所有已打开的干净文本缓冲（脏缓冲保持用户内容）
 *   · refs  只动引用（远端 refs / ahead-behind）→ 不重读缓冲、不刷项目树
 *   · paths 按回执 paths 逐个重读（现有 G1 口径）
 */
const REFRESH_POLICY: Record<GitMutationAction, "full" | "paths" | "refs"> = {
  stage: "paths",
  unstage: "paths",
  discard: "paths",
  commit: "paths",
  resolve: "paths",
  abort: "paths",
  checkout: "full",
  branch: "paths",
  merge: "full",
  rebase: "full",
  revert: "full",
  restore: "paths",
  fetch: "refs",
  pull: "full",
  push: "refs",
  stash: "paths",
  gitignore: "paths",
  remote: "refs",
  init: "full",
};

/**
 * 发布 git:mutated。所有 git 动作（含只读暂存状态变化）都发事件供 SCM/Graph 刷新；
 * mutating=true 时按动作的刷新粒度触发已打开缓冲重读与项目树刷新。
 */
export function publishGitMutation(
  root: string,
  action: GitMutationAction,
  result: GitMutation,
): void {
  const payload: GitMutatedPayload = {
    root,
    action,
    mutating: result.mutating,
    paths: result.paths,
  };
  bus.emit(BusEvents.gitMutated, payload);

  if (!result.mutating) return;
  const policy = REFRESH_POLICY[action];
  // 只动引用的动作（fetch / push）不改工作区：缓冲与项目树都不需要重读
  if (policy === "refs") return;
  const buffers = useBuffersStore.getState();

  if (policy === "full") {
    // 分支切换 / 合并 / 变基 / 拉取改变整个工作区，但回执 paths 为空：全量重读所有已打开的
    // 干净文本缓冲。reloadExternalFile 自带脏守卫（content!==savedContent 直接跳过）。
    const opened = buffers.buffers.filter((b) => b.kind === "text");
    let skippedDirty = 0;
    for (const buf of opened) {
      if (buf.content !== buf.savedContent) {
        skippedDirty++;
        continue;
      }
      void buffers.reloadExternalFile(buf.path);
    }
    if (skippedDirty > 0) {
      notify(`工作区已更新，${skippedDirty} 个未保存文件保持原内容，请手动处理`);
    }
  } else {
    for (const rel of result.paths) {
      const abs = absoluteOf(root, rel);
      const buf = buffers.buffers.find((b) => shouldReloadOnExternalChange(b, abs));
      if (buf) void buffers.reloadExternalFile(buf.path);
    }
  }
  void useProjectStore.getState().refresh(true);
}
