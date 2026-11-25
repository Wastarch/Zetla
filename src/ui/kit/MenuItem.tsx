// N2 · kit：MenuItem —— 输出既有 .mi / .mi.on / .mi.off / .sc 类名。
// 沿用项目约定：置灰项用 .off + aria-disabled（保留原生 title 提示），不用 disabled 属性。
// N5 增 nativeDisabled：右键菜单等调用点原本使用原生 disabled（.mi[disabled] 规则已存在），迁移时保持行为。
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icon } from "@/ui/Icon";
import "./menuItem.css";

export interface MenuItemProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    "children" | "disabled" | "className" | "title" | "onClick"
  > {
  children: ReactNode;
  icon?: string;
  shortcut?: string;
  active?: boolean;
  disabled?: boolean;
  nativeDisabled?: boolean;
  className?: string;
  title?: string;
  onSelect?: () => void;
}

export function MenuItem({
  children,
  icon,
  shortcut,
  active = false,
  disabled = false,
  nativeDisabled = false,
  className,
  title,
  onSelect,
  ...rest
}: MenuItemProps) {
  const classes = [
    "mi",
    active ? "on" : "",
    disabled ? "off" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      {...rest}
      className={classes}
      title={title}
      aria-disabled={disabled || undefined}
      disabled={nativeDisabled || undefined}
      onClick={disabled || nativeDisabled ? undefined : onSelect}
    >
      {icon && <Icon name={icon} />}
      {children}
      {shortcut && <span className="sc">{shortcut}</span>}
    </button>
  );
}

export default MenuItem;
