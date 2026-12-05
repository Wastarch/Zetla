// Git 工作台 · U1：侧栏 / 总览页共用的变更文件行。
// 状态码沿用 repoSummary.statusCode；hover mini 动作只传回调，不在行内做 git 语义判断。
// 排版：文件名在前（主信息）、目录路径在后（弱化），状态码固定最右；hover 动作插在状态码左侧。
import type { MouseEvent as ReactMouseEvent } from "react";
import { Icon } from "@/ui/Icon";
import { statusCode } from "./repoSummary";
import { classifyFile, renameLabel } from "./changesModel.ts";
import type { RowAction } from "./rowActions.ts";
import type { GitStatusEntry } from "@/types/git";

export type { RowAction } from "./rowActions.ts";

export interface GitFileRowProps {
  entry: GitStatusEntry;
  onOpen: () => void;
  onContextMenu: (e: ReactMouseEvent) => void;
  /** 行内 `+A −D` / `bin`（U1） */
  stat?: string;
  /** hover 出现的快捷动作（最多 4 个） */
  actions?: RowAction[];
}

const KIND_ICON: Record<ReturnType<typeof classifyFile>, string> = {
  latex: "tex",
  bib: "bib",
  assets: "image",
  config: "sliders",
  build: "archive",
  other: "file",
};

/** 状态码 → 侧栏语义色（仅 `.git-pane` 内消费，总览页保持原样式） */
function codeTone(entry: GitStatusEntry, code: string): string {
  if (entry.conflict) return "conflict";
  if (entry.untracked) return "untracked";
  if (code.startsWith("A")) return "add";
  if (code.startsWith("D")) return "del";
  if (code.startsWith("R")) return "rename";
  if (code.startsWith("M")) return "mod";
  return "";
}

function pathParts(path: string): { name: string; dir: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { name: path, dir: "" } : { name: path.slice(at + 1), dir: path.slice(0, at) };
}

export default function GitFileRow({
  entry,
  onOpen,
  onContextMenu,
  stat,
  actions,
}: GitFileRowProps) {
  const label = renameLabel(entry);
  const code = statusCode(entry);
  const tone = codeTone(entry, code);
  const { name, dir } = pathParts(entry.path);
  return (
    <div
      className={`git-row${entry.conflict ? " conflict" : ""}`}
      title={`${label} · 单击查看差异 / 右键更多操作`}
      onClick={onOpen}
      onContextMenu={(e: ReactMouseEvent) => {
        e.preventDefault();
        onContextMenu(e);
      }}
    >
      <Icon name={KIND_ICON[classifyFile(entry.path)]} />
      <span className="git-name">{name}</span>
      {dir && <span className="git-dir">{dir}</span>}
      {stat && <span className="git-stat">{stat}</span>}
      {actions && actions.length > 0 && (
        <span className="git-row-acts">
          {actions.map((act) => (
            <button
              key={act.label}
              type="button"
              className={`git-row-act${act.danger ? " danger" : ""}`}
              title={act.label}
              onClick={(e) => {
                e.stopPropagation();
                act.onClick();
              }}
              onContextMenu={(e) => e.stopPropagation()}
            >
              <Icon name={act.icon} size={12} />
            </button>
          ))}
        </span>
      )}
      <span className={`git-code${tone ? ` code-${tone}` : ""}`}>{code}</span>
    </div>
  );
}
