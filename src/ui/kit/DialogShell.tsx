// N2 · kit：DialogShell —— 覆盖 .modal-layer > .modal > .modal-head/body/foot。
// embedded 模式复用设置页 Tab 形态（.set-tab-shell > .set-tab-panel），不渲染遮罩。
// 组件只负责结构与事件透传，不写任何视觉值；各区块类名默认沿用既有类名。
import type { MouseEventHandler, ReactNode } from "react";
import "./dialogShell.css";

export interface DialogShellProps {
  /** 设置页 Tab 形态：无遮罩、无 dialog role、无宽度限制 */
  embedded?: boolean;
  /** 内层面板附加类（形态/布局），如 "settings" */
  className?: string;
  /** 头部内容（不含 wrapper） */
  head: ReactNode;
  /** 主体内容 */
  children: ReactNode;
  /** 底部内容；不传则不渲染 foot wrapper */
  footer?: ReactNode;
  headClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  label?: string;
  onBackdropDown?: MouseEventHandler<HTMLDivElement>;
  /** 少数弹窗用 click + target 校验关闭遮罩（如 EnvSetupWizard），保留该行为 */
  onBackdropClick?: MouseEventHandler<HTMLDivElement>;
  onPanelDown?: MouseEventHandler<HTMLDivElement>;
}

export function DialogShell({
  embedded = false,
  className,
  head,
  children,
  footer,
  headClassName = "modal-head set-head",
  bodyClassName = "modal-body",
  footerClassName = "modal-foot",
  label,
  onBackdropDown,
  onBackdropClick,
  onPanelDown,
}: DialogShellProps) {
  const shell = (outer: string, inner: string, backdrop: boolean) => (
    <div
      className={outer}
      role={backdrop ? "dialog" : undefined}
      aria-label={backdrop ? label : undefined}
      onMouseDown={backdrop ? onBackdropDown : undefined}
      onClick={backdrop ? onBackdropClick : undefined}
    >
      <div
        className={className ? `${inner} ${className}` : inner}
        onMouseDown={backdrop ? onPanelDown : undefined}
      >
        <div className={headClassName}>{head}</div>
        <div className={bodyClassName}>{children}</div>
        {footer !== undefined && <div className={footerClassName}>{footer}</div>}
      </div>
    </div>
  );

  return embedded
    ? shell("set-tab-shell", "set-tab-panel", false)
    : shell("modal-layer", "modal", true);
}

export default DialogShell;
