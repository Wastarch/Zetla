// N2 · kit：TreeRow —— 输出既有 .tree-row 骨架；depth 以 data 属性交给 N5 的规则消费，
// 不在 TSX 内写 padding 之类的视觉值。展开/选中逻辑仍归业务容器。
import type { HTMLAttributes, ReactNode } from "react";
import "./treeRow.css";

export interface TreeRowProps extends HTMLAttributes<HTMLDivElement> {
  depth?: number;
  selected?: boolean;
  children: ReactNode;
}

export function TreeRow({
  depth = 0,
  selected = false,
  className,
  children,
  ...rest
}: TreeRowProps) {
  const classes = ["tree-row", selected ? "on" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={classes} data-depth={depth} {...rest}>
      {children}
    </div>
  );
}

export default TreeRow;
