// N2 · kit：Button —— 包装优先，只输出现有 .btn/.ibtn/.mini-btn 类名，视觉仍由 zetla.css 提供。
// 不暴露 size 变体：密度由主题令牌统一决定（规范化改造方案 §4.2）。
import type { ButtonHTMLAttributes } from "react";
import "./button.css";

export type ButtonVariant =
  | "default"
  | "primary"
  | "danger"
  | "ghost"
  | "icon"
  | "mini";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  default: "btn",
  primary: "btn primary",
  danger: "btn danger",
  // N2 暂无独立视觉定义：ghost 先等价于默认按钮，N5 收敛样式时再补。
  ghost: "btn",
  icon: "ibtn",
  mini: "mini-btn",
};

export function Button({
  variant = "default",
  className,
  type = "button",
  ...rest
}: ButtonProps) {
  const base = VARIANT_CLASS[variant];
  return (
    <button
      type={type}
      className={className ? `${base} ${className}` : base}
      {...rest}
    />
  );
}

export default Button;
