// N2 · kit：Panel —— 面板外壳，承载调用点传入的形态类与动态布局值。
// 组件本身不定义视觉：className 只描述形态/布局，style 只透传调用点的动态布局值
// （如日志面板高度），不再写死任何颜色/圆角/高度/时长。
import type { HTMLAttributes } from "react";
import "./panel.css";

export interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  /** 形态/布局类，如 "logpanel open dragging" */
  className?: string;
}

export function Panel({ className, children, ...rest }: PanelProps) {
  return (
    <div className={className} {...rest}>
      {children}
    </div>
  );
}

export default Panel;
