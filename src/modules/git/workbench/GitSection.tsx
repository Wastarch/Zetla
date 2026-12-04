// Git 工作台 · U1：侧栏 / 总览页分节外壳（标题 + 计数 + 批量动作 + 行）。
import type { ReactNode } from "react";

export interface GitBatchAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

export interface GitSectionProps {
  title: string;
  /** 节头 tooltip（说明该分组的语义） */
  hint: string;
  count: number;
  children: ReactNode;
  /** 本节批量动作（U1：已暂存「全部取消」/ 未暂存与未跟踪「全部暂存」） */
  batch?: GitBatchAction;
}

export default function GitSection({ title, hint, count, children, batch }: GitSectionProps) {
  return (
    <div className="git-group">
      <div className="git-group-title" title={hint}>
        <span>
          {title} <span>{count}</span>
        </span>
        {batch && (
          <button
            type="button"
            className="git-group-batch"
            disabled={batch.disabled}
            title={batch.title ?? batch.label}
            onClick={batch.onClick}
          >
            {batch.label}
          </button>
        )}
      </div>
      {children}
    </div>
  );
}
