// Git 客户端集成 · G1：命令回执 → 总线事件 + 外部重载联动。
// 复用 externalReload 的「脏缓冲不覆盖」规则：git 改盘后非脏文本标签静默重读，脏缓冲保持用户内容。
import { bus } from "@/core/bus";
import { BusEvents } from "@/ipc/events";
import { shouldReloadOnExternalChange } from "@/editor/externalReload";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore } from "@/project/useProject";
import type { GitMutatedPayload, GitMutation } from "@/types/git";

/** 相对路径拼绝对（用于与缓冲 path 做规范化匹配；pathKey 不区分斜杠方向） */
function absoluteOf(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${rel.replace(/\\/g, "/")}`;
}

/**
 * 发布 git:mutated。所有 git 动作（含只读暂存状态变化）都发事件供 SCM/Graph 刷新；
 * mutating=true 时额外触发已打开缓冲重读与项目树刷新。
 */
export function publishGitMutation(
  root: string,
  action: GitMutatedPayload["action"],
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
  const buffers = useBuffersStore.getState();
  for (const rel of result.paths) {
    const abs = absoluteOf(root, rel);
    const buf = buffers.buffers.find((b) => shouldReloadOnExternalChange(b, abs));
    if (buf) void buffers.reloadExternalFile(buf.path);
  }
  void useProjectStore.getState().refresh(true);
}
