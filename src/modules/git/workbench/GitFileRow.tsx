// Git 工作台 · U0：侧栏文件行（单击看差异 / 右键更多操作）。
// 状态码口径见 repoSummary.statusCode；hover 快捷动作与增删统计在 U1 接通。
import type { MouseEvent as ReactMouseEvent } from "react";
import { Icon } from "@/ui/Icon";
import { statusCode } from "./repoSummary";
import type { GitStatusEntry } from "@/types/git";

export interface GitFileRowProps {
  entry: GitStatusEntry;
  onOpen: () => void;
  onContextMenu: (e: ReactMouseEvent) => void;
}

export default function GitFileRow({ entry, onOpen, onContextMenu }: GitFileRowProps) {
  return (
    <div
      className={`git-row${entry.conflict ? " conflict" : ""}`}
      title={`${entry.path}${entry.oldPath ? ` ← ${entry.oldPath}` : ""} · 单击查看差异 / 右键更多操作`}
      onClick={onOpen}
      onContextMenu={(e: ReactMouseEvent) => {
        e.preventDefault();
        onContextMenu(e);
      }}
    >
      <Icon name="file" />
      <span className="git-path">{entry.path}</span>
      <span className="git-code">{statusCode(entry)}</span>
    </div>
  );
}
