// Git 工作台 · U0：侧栏提交框（消息 / amend / 身份提示 / 提交）。
// 消息与 amend 状态留在本组件内（提交成功后清空）；提交动作由容器提供，成功返回 true。
import { useState } from "react";
import { Icon } from "@/ui/Icon";

export interface GitCommitBoxProps {
  /** 有未解决冲突时禁用输入与提交 */
  blocked: boolean;
  busy: boolean;
  identityReady: boolean;
  missingIdentity: boolean;
  onCommit: (message: string, amend: boolean) => Promise<boolean>;
  onOpenTerminal: () => void;
}

export default function GitCommitBox({
  blocked,
  busy,
  identityReady,
  missingIdentity,
  onCommit,
  onOpenTerminal,
}: GitCommitBoxProps) {
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);

  const commit = async () => {
    if (blocked || busy || !message.trim() || !identityReady) return;
    const ok = await onCommit(message, amend);
    if (ok) {
      setMessage("");
      setAmend(false);
    }
  };

  return (
    <div className="git-commit">
      <textarea
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void commit();
          }
        }}
        placeholder="提交消息（Ctrl+Enter 提交）"
        rows={3}
        disabled={blocked}
      />
      {missingIdentity && (
        <div className="git-identity-hint">
          <span>
            <Icon name="alert" size={12} /> 未配置 Git 身份。请在终端执行 git config user.name
            "姓名" 与 git config user.email "邮箱"。
          </span>
          <button type="button" className="btn mini-btn" onClick={onOpenTerminal}>
            打开内置终端
          </button>
        </div>
      )}
      <div className="git-commit-bar">
        <label className="git-amend" title="改写上一次提交（需已有提交）">
          <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} />
          amend
        </label>
        <button
          type="button"
          className="btn primary mini-btn"
          disabled={!message.trim() || !identityReady || busy || blocked}
          title={missingIdentity ? "请先配置 user.name / user.email" : "提交已暂存的变更"}
          onClick={() => void commit()}
        >
          {busy ? "处理中…" : "提交"}
        </button>
      </div>
    </div>
  );
}
