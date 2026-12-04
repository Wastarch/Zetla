// Git 工作台 · U0：侧栏分节外壳（标题 + 计数 + 行）。行由 GitFileRow 渲染。
import type { ReactNode } from "react";

export interface GitSectionProps {
  title: string;
  /** 节头 tooltip（说明该分组的语义） */
  hint: string;
  count: number;
  children: ReactNode;
}

export default function GitSection({ title, hint, count, children }: GitSectionProps) {
  return (
    <div className="git-group">
      <div className="git-group-title" title={hint}>
        {title} <span>{count}</span>
      </div>
      {children}
    </div>
  );
}
