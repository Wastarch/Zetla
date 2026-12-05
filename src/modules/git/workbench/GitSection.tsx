// Git 工作台 · U1：侧栏 / 总览页分节外壳（标题 + 计数 + 批量动作 + 行）。
// 侧栏 V3 起支持 tone：分组标题前置方形状态 LED（err/ok/warn/info），总览页不传保持原样。
import type { ReactNode } from "react";

export interface GitBatchAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

export type GitSectionTone = "ok" | "warn" | "err" | "info";

export interface GitSectionProps {
  title: string;
  /** 节头 tooltip（说明该分组的语义） */
  hint: string;
  count: number;
  children: ReactNode;
  /** 本节批量动作（U1：已暂存「全部取消」/ 未暂存与未跟踪「全部暂存」） */
  batch?: GitBatchAction;
  /** 状态语义 LED（仅侧栏传入） */
  tone?: GitSectionTone;
}

export default function GitSection({ title, hint, count, children, batch, tone }: GitSectionProps) {
  return (
    <div className="git-group">
      <div className="git-group-title" title={hint}>
        {tone && <i className={`git-group-led tone-${tone}`} aria-hidden="true" />}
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
