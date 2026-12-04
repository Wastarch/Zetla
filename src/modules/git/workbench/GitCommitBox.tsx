// Git 工作台 · U1：提交抽屉（折叠 / 拖高 120–320px / 摘要 / 规则草稿 / Amend / Ctrl+Enter）。
// 消息与 amend 留在本组件内；提交成功后清空、复位、焦点回到 textarea。
// AI 提交说明不接假入口：按钮置灰 + tooltip（方案 D7）。
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Icon } from "@/ui/Icon";
import {
  commitDraft,
  commitSummaryText,
  stagedNumstatSum,
  subjectTooLong,
  unstagedWarning,
  type NumstatMaps,
} from "./changesModel.ts";
import type { GitStatusEntry } from "@/types/git";

const UI_KEY = "zetla.git.commit.ui.v1";
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 320;

interface DrawerUi {
  collapsed: boolean;
  height: number;
}

function readUi(): DrawerUi {
  try {
    const raw = window.localStorage.getItem(UI_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<DrawerUi>) : null;
    const height = typeof parsed?.height === "number" ? parsed.height : 168;
    return {
      collapsed: parsed?.collapsed === true,
      height: Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)),
    };
  } catch {
    return { collapsed: false, height: 168 };
  }
}

export interface GitCommitBoxProps {
  /** 有未解决冲突时禁用输入与提交 */
  blocked: boolean;
  busy: boolean;
  identityReady: boolean;
  missingIdentity: boolean;
  staged: GitStatusEntry[];
  numstat: NumstatMaps | null;
  unstagedCount: number;
  /** 最近一次提交失败的错误原文（成功由调用方清空） */
  error: string | null;
  onCommit: (message: string, amend: boolean) => Promise<boolean>;
  /** U4：提交后立刻推送（Ctrl+Shift+Enter）；未接远程的项目返回 false 时不清空消息 */
  onCommitAndPush: (message: string, amend: boolean) => Promise<boolean>;
  onOpenTerminal: () => void;
}

export default function GitCommitBox({
  blocked,
  busy,
  identityReady,
  missingIdentity,
  staged,
  numstat,
  unstagedCount,
  error,
  onCommit,
  onCommitAndPush,
  onOpenTerminal,
}: GitCommitBoxProps) {
  const initial = useRef<DrawerUi>(readUi());
  const [collapsed, setCollapsed] = useState(initial.current.collapsed);
  const [height, setHeight] = useState(initial.current.height);
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<{ y: number; h: number } | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(UI_KEY, JSON.stringify({ collapsed, height }));
    } catch {
      // 隐私模式：抽屉偏好只在本次会话有效
    }
  }, [collapsed, height]);

  const sum = stagedNumstatSum(staged, numstat);
  const summary = commitSummaryText(staged.length, sum);
  // 未暂存数由调用方按 changes + untracked 合计传入；空暂存时同样要提示
  const unstagedNote = unstagedWarning(unstagedCount, 0);

  const commit = async () => {
    if (blocked || busy || !message.trim() || !identityReady) return;
    const ok = await onCommit(message, amend);
    if (ok) {
      setMessage("");
      setAmend(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  // Ctrl+Shift+Enter：提交成功后立即推送；提交本身失败时保留消息与勾选
  const commitAndPush = async () => {
    if (blocked || busy || !message.trim() || !identityReady) return;
    const ok = await onCommitAndPush(message, amend);
    if (ok) {
      setMessage("");
      setAmend(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const onDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, h: height };
  };
  const onDragMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const next = drag.current.h + (drag.current.y - e.clientY);
    setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, next)));
  };
  const onDragEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  if (collapsed) {
    return (
      <div className="git-commit collapsed">
        <button
          type="button"
          className="git-commit-toggle"
          title="展开提交抽屉"
          onClick={() => setCollapsed(false)}
        >
          <Icon name="edit" size={12} />
          <span className="git-commit-toggle-sum">{summary}</span>
          <Icon name="chev" size={12} />
        </button>
      </div>
    );
  }

  return (
    <div className="git-commit" style={{ height }}>
      <div
        className="git-commit-resizer"
        title="拖动调整提交抽屉高度（120–320px）"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
      />
      <div className="git-commit-head">
        <span>提交</span>
        <button
          type="button"
          className="git-commit-toggle"
          title="折叠提交抽屉"
          onClick={() => setCollapsed(true)}
        >
          <Icon name="chev" size={12} />
        </button>
      </div>
      <textarea
        ref={textareaRef}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            if (e.shiftKey) void commitAndPush();
            else void commit();
          }
        }}
        placeholder="提交消息（首行 subject，空行后正文；Ctrl+Enter 提交，Ctrl+Shift+Enter 提交并推送）"
        disabled={blocked}
      />
      {subjectTooLong(message) && (
        <div className="git-commit-hint">subject 超过 72 字符（不会阻止提交）</div>
      )}
      <div className="git-commit-summary">
        <span>{summary}</span>
        {unstagedNote && <span className="git-commit-warn">{unstagedNote}</span>}
      </div>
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
      {error && (
        <details className="git-commit-error">
          <summary>提交失败：{error.split("\n")[0]}</summary>
          <pre>{error}</pre>
        </details>
      )}
      <div className="git-commit-bar">
        <label className="git-amend" title="改写上一次提交（需已有提交）">
          <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} />
          amend
        </label>
        <div className="git-commit-actions">
          <button
            type="button"
            className="btn mini-btn"
            disabled={staged.length === 0}
            title="按已暂存文件与增删统计生成提交说明草稿"
            onClick={() => setMessage(commitDraft(staged, numstat))}
          >
            生成草稿
          </button>
          <button
            type="button"
            className="btn mini-btn"
            disabled
            title="AI 提交说明 · 未接通"
          >
            <Icon name="wand" size={12} /> AI
          </button>
          <button
            type="button"
            className="btn primary mini-btn"
            disabled={!message.trim() || !identityReady || busy || blocked}
            title={
              missingIdentity
                ? "请先配置 user.name / user.email"
                : "提交已暂存的变更（Ctrl+Enter）；Ctrl+Shift+Enter 提交并推送"
            }
            onClick={() => void commit()}
          >
            {busy ? "处理中…" : "提交"}
          </button>
        </div>
      </div>
    </div>
  );
}
