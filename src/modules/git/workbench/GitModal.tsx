// Git 工作台 · U3：轻量弹窗（分支名 / 远程表单 / 储藏创建共用）。
// 不引第三方 modal：固定在视口中央，Esc 关闭，点遮罩关闭；内容与按钮由调用方给。
import { useEffect, type ReactNode } from "react";

export interface GitModalProps {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  /** 阻止 Esc/遮罩关闭（操作进行中） */
  busy?: boolean;
}

export default function GitModal({ title, children, footer, onClose, busy }: GitModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <div
      className="git-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="git-modal" role="dialog" aria-label={title}>
        <div className="git-modal-title">{title}</div>
        <div className="git-modal-body">{children}</div>
        <div className="git-modal-actions">{footer}</div>
      </div>
    </div>
  );
}
