// N2 · kit：MenuItem —— 输出既有 .mi / .mi.on / .mi.off / .sc 类名。
// 沿用项目约定：置灰项用 .off + aria-disabled（保留原生 title 提示），不用 disabled 属性。
import type { ReactNode } from "react";
import { Icon } from "@/ui/Icon";
import "./menuItem.css";

export interface MenuItemProps {
  children: ReactNode;
  icon?: string;
  shortcut?: string;
  active?: boolean;
  disabled?: boolean;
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
  className,
  title,
  onSelect,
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
      className={classes}
      title={title}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onSelect}
    >
      {icon && <Icon name={icon} />}
      {children}
      {shortcut && <span className="sc">{shortcut}</span>}
    </button>
  );
}

export default MenuItem;
