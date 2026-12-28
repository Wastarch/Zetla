// Git 工作台 · V1：更改页底部的提交坞（标题 / 正文分离，可折叠、可拖高、记忆偏好）。
// 提交成功后清空并复位；Ctrl+Enter 提交，Ctrl+Shift+Enter 提交并推送。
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
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import type { GitStatusEntry } from "@/types/git";

const UI_KEY = "zetla.git.commitdock.ui.v2";
const commitShortcut = __TAURI_PLATFORM__ === "darwin" ? "⌘ Return" : "Ctrl+Enter";
const pushShortcut = __TAURI_PLATFORM__ === "darwin" ? "⌘ ⇧ Return" : "Ctrl+Shift+Enter";
const MIN_HEIGHT = 132;
const MAX_HEIGHT = 380;

interface DockUi {
  collapsed: boolean;
  height: number;
}

function readUi(): DockUi {
  try {
    const raw = window.localStorage.getItem(UI_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<DockUi>) : null;
    const height = typeof parsed?.height === "number" ? parsed.height : 188;
    return {
      collapsed: parsed?.collapsed === true,
      height: Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)),
    };
  } catch {
    return { collapsed: false, height: 188 };
  }
}

export interface CommitDockProps {
  blocked: boolean;
  busy: boolean;
  identityReady: boolean;
  missingIdentity: boolean;
  staged: GitStatusEntry[];
  numstat: NumstatMaps | null;
  unstagedCount: number;
  error: string | null;
  onCommit: (message: string, amend: boolean) => Promise<boolean>;
  onCommitAndPush: (message: string, amend: boolean) => Promise<boolean>;
  onOpenTerminal: () => void;
}

export default function CommitDock({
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
}: CommitDockProps) {
  const initial = useRef<DockUi>(readUi());
  const [collapsed, setCollapsed] = useState(initial.current.collapsed);
  const [height, setHeight] = useState(initial.current.height);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [amend, setAmend] = useState(false);
  const subjectRef = useRef<HTMLInputElement>(null);
  const drag = useRef<{ y: number; h: number } | null>(null);
  const focusTick = useGitWorkbenchStore((s) => s.commitFocusTick);

  useEffect(() => {
    try {
      window.localStorage.setItem(UI_KEY, JSON.stringify({ collapsed, height }));
    } catch {
      // 隐私模式：偏好只在本次会话有效
    }
  }, [collapsed, height]);

  useEffect(() => {
    if (focusTick === 0) return;
    setCollapsed(false);
    requestAnimationFrame(() => subjectRef.current?.focus());
  }, [focusTick]);

  const sum = stagedNumstatSum(staged, numstat);
  const summary = commitSummaryText(staged.length, sum);
  const unstagedNote = unstagedWarning(unstagedCount, 0);
  const message = subject.trim() + (body.trim() ? `\n\n${body.trim()}` : "");
  const canCommit = !!message && identityReady && !blocked && !busy && staged.length > 0;

  const reset = () => {
    setSubject("");
    setBody("");
    setAmend(false);
    requestAnimationFrame(() => subjectRef.current?.focus());
  };

  const commit = async () => {
    if (!canCommit) return;
    if (await onCommit(message, amend)) reset();
  };
  const commitAndPush = async () => {
    if (!canCommit) return;
    if (await onCommitAndPush(message, amend)) reset();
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
      <div className="gw-dock collapsed">
        <button
          type="button"
          className="gw-dock-collapsed"
          title="展开提交坞"
          onClick={() => setCollapsed(false)}
        >
          <Icon name="commit" size={13} />
          <span>{staged.length > 0 ? summary : "暂存文件后可提交"}</span>
          <span className="gw-dock-collapsed-hint">{commitShortcut} 提交</span>
          <Icon name="chev-down" size={12} />
        </button>
      </div>
    );
  }

  return (
    <div className="gw-dock" style={{ height }}>
      <div
        className="gw-dock-grip"
        role="separator"
        aria-orientation="horizontal"
        aria-label="拖动调整提交坞高度"
        title="拖动调整提交坞高度（132–380px）"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
      />
      <div className="gw-dock-head">
        <Icon name="commit" size={13} />
        <span className="gw-dock-title">提交</span>
        <span className="gw-dock-summary">{summary}</span>
        <button
          type="button"
          className="gw-icon-btn"
          title="收起提交坞"
          aria-label="收起提交坞"
          onClick={() => setCollapsed(true)}
        >
          <Icon name="chev-down" size={13} />
        </button>
      </div>

      <div className="gw-dock-body">
        <div className="gw-dock-fields">
          <input
            ref={subjectRef}
            className="gw-input"
            value={subject}
            placeholder="提交标题（必填，建议 ≤72 字符）"
            aria-label="提交标题"
            disabled={blocked}
            onChange={(e) => setSubject(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (e.shiftKey) void commitAndPush();
                else void commit();
              }
            }}
          />
          <textarea
            className="gw-textarea"
            value={body}
            placeholder="提交正文（可选；空行自动分隔）"
            aria-label="提交正文"
            disabled={blocked}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (e.shiftKey) void commitAndPush();
                else void commit();
              }
            }}
          />
          <div className="gw-dock-opts">
            <label className="gw-check" title="改写上一次提交（需已有提交）">
              <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} />
              Amend
            </label>
            <button
              type="button"
              className="btn mini-btn"
              disabled={staged.length === 0}
              title="按已暂存文件与增删统计生成提交说明草稿"
              onClick={() => {
                const draft = commitDraft(staged, numstat);
                const [head, ...rest] = draft.split("\n");
                setSubject(head ?? "");
                setBody(rest.join("\n").trim());
              }}
            >
              生成草稿
            </button>
            <span className="gw-dock-ai" title="AI 提交说明 · 未接通">
              <Icon name="lock" size={11} /> AI 提交说明 · 未接通
            </span>
          </div>
          {subjectTooLong(subject) && (
            <div className="gw-dock-hint">标题超过 72 字符（不会阻止提交）</div>
          )}
        </div>

        <div className="gw-dock-side">
          <div className="gw-dock-staged">{summary}</div>
          {unstagedNote && (
            <div className="gw-dock-warn">
              <Icon name="alert" size={12} /> {unstagedNote}
            </div>
          )}
          {blocked && (
            <div className="gw-dock-warn err">
              <Icon name="alert" size={12} /> 存在未解决的冲突，先解决后才能提交
            </div>
          )}
          {staged.length === 0 && !blocked && (
            <div className="gw-dock-note">暂存区为空。先暂存要提交的文件。</div>
          )}
          {missingIdentity && (
            <div className="gw-dock-warn err">
              <Icon name="alert" size={12} /> 未配置 Git 身份。
              <button type="button" className="gw-link" onClick={onOpenTerminal}>
                打开终端
              </button>
            </div>
          )}
          {error && (
            <details className="gw-dock-error">
              <summary>提交失败：{error.split("\n")[0]}</summary>
              <pre>{error}</pre>
            </details>
          )}
          <div className="gw-dock-btns">
            <button
              type="button"
              className="btn primary"
              disabled={!canCommit}
              title={
                missingIdentity
                  ? `请先配置 user.name / user.email（${commitShortcut}）`
                  : blocked
                    ? `先解决冲突（${commitShortcut}）`
                    : `提交已暂存的变更（${commitShortcut}）`
              }
              onClick={() => void commit()}
            >
              {busy ? "处理中…" : "提交"}
            </button>
          </div>
          <button
            type="button"
            className="btn"
            disabled={!canCommit}
            title={`提交成功后立即推送（${pushShortcut}）`}
            onClick={() => void commitAndPush()}
          >
            提交并推送
          </button>
        </div>
      </div>
    </div>
  );
}
