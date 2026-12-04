// Git 工作台 · U3：远程同步卡（upstream / ahead-behind / Fetch·Pull·Push / 网络日志）。
// 禁用规则与文案来自 remoteModel.syncAvailability（纯函数）；执行全部走 remoteActions。
import { useEffect, useMemo, useState } from "react";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { formatElapsed, lastFetchLabel, syncAvailability } from "../remoteModel";
import {
  readLastFetch,
  fetchRemote,
  pullRemote,
  pushRemote,
  confirmForcePush,
  primaryRemote,
} from "./remoteActions.ts";
import { useNetStore, tailLines } from "./netStore";
import { useGitRepoStore } from "./gitRepoStore";
import { abortOperation, openTerminal } from "./branchActions.ts";
import { useBuffersStore } from "@/editor/useBuffers";
import type { GitStatusSnapshot } from "@/types/git";

const PULL_MODE_KEY = "zetla.git.pull.mode";

type PullMode = "merge" | "rebase";

function readPullMode(): PullMode {
  try {
    return localStorage.getItem(PULL_MODE_KEY) === "rebase" ? "rebase" : "merge";
  } catch {
    return "merge";
  }
}

function useElapsed(startedAt: number | null, busy: boolean): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!busy || !startedAt) return;
    const id = window.setInterval(() => tick((n) => n + 1), 500);
    return () => window.clearInterval(id);
  }, [busy, startedAt]);
  return busy && startedAt ? Date.now() - startedAt : 0;
}

export interface RemoteSyncCardProps {
  root: string;
  snapshot: GitStatusSnapshot;
  onAddRemote: () => void;
}

export default function RemoteSyncCard({ root, snapshot, onAddRemote }: RemoteSyncCardProps) {
  const remotes = useGitRepoStore((s) => s.remotes.data) ?? [];
  const preview = useGitRepoStore((s) => s.syncPreview.data);
  const busy = useNetStore((s) => s.busy);
  const lines = useNetStore((s) => s.lines);
  const netError = useNetStore((s) => s.error);
  const startedAt = useNetStore((s) => s.startedAt);
  const elapsed = useElapsed(startedAt, busy);
  const [mode, setMode] = useState<PullMode>(readPullMode);
  const [more, setMore] = useState<{ x: number; y: number } | null>(null);

  const remote = preview?.upstream?.split("/")[0] ?? primaryRemote();
  const branch = snapshot.branch ?? "";
  const upstream = preview?.upstream ?? snapshot.upstream;
  const ahead = preview?.ahead ?? snapshot.ahead;
  const behind = preview?.behind ?? snapshot.behind;
  const dirty = !snapshot.clean;
  const availability = useMemo(
    () =>
      syncAvailability({
        detached: snapshot.detached,
        upstream,
        dirty,
        hasRemote: remotes.length > 0,
        busy,
      }),
    [snapshot.detached, upstream, dirty, remotes.length, busy],
  );

  const doPush = async (forceWithLease: boolean) => {
    if (!branch) return;
    const opts = {
      remote: remote || primaryRemote(),
      branch,
      publish: !upstream,
      forceWithLease,
    };
    if (forceWithLease && !(await confirmForcePush(opts))) return;
    await pushRemote(root, opts);
  };

  const moreActions: CtxAction[] = [
    {
      label: "Fetch --prune",
      hint: "清理远程已删除的分支引用",
      disabled: !availability.fetch,
      onClick: () => void fetchRemote(root, remote || null, true),
    },
    {
      label: "发布分支（-u）",
      hint: "首次推送并设置 upstream",
      disabled: !availability.publish,
      onClick: () => void doPush(false),
    },
    {
      label: "强制推送（with lease）…",
      className: "danger",
      hint: "只覆盖 lease 允许的提交，绝不使用裸 --force",
      disabled: !availability.push || !upstream,
      onClick: () => void doPush(true),
    },
    { label: "添加远程…", onClick: onAddRemote },
  ];

  return (
    <div className="git-sync-card">
      <div className="git-sync-head">
        <Icon name="cloud" size={14} />
        <span className="git-sync-branch">{snapshot.branch ?? (snapshot.detached ? "分离 HEAD" : "未检出")}</span>
        <span className="git-sync-upstream">{upstream ?? "未设置上游"}</span>
        <span className="git-sync-ab">
          {ahead > 0 ? `↑${ahead}` : ""} {behind > 0 ? `↓${behind}` : ""}
        </span>
        <span className="git-sync-last" title="最后 Fetch 时间（本机记录）">
          {lastFetchLabel(readLastFetch(root, remote))}
        </span>
      </div>

      <div className="git-sync-actions">
        <button
          type="button"
          className="btn mini-btn"
          disabled={!availability.fetch}
          title={availability.fetchReason ?? "git fetch"}
          onClick={() => void fetchRemote(root, remote || null, false)}
        >
          Fetch
        </button>
        <button
          type="button"
          className="btn mini-btn primary"
          disabled={!availability.pull}
          title={availability.pullReason ?? `git pull ${mode === "rebase" ? "--rebase" : "--no-rebase"}`}
          onClick={() => void pullRemote(root, mode)}
        >
          Pull
        </button>
        <button
          type="button"
          className="btn mini-btn primary"
          disabled={!availability.push}
          title={availability.pushReason ?? (upstream ? "git push" : "首次推送会设置 upstream")}
          onClick={() => void doPush(false)}
        >
          {upstream ? "Push" : "发布分支"}
        </button>
        <button
          type="button"
          className="btn mini-btn"
          disabled={busy}
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setMore({ x: r.left, y: r.bottom + 2 });
          }}
        >
          更多
        </button>
        <label className="git-sync-mode" title="Pull 模式（记忆在本机）">
          <span>Pull</span>
          <select
            value={mode}
            onChange={(e) => {
              const next = e.target.value === "rebase" ? "rebase" : "merge";
              setMode(next);
              try {
                localStorage.setItem(PULL_MODE_KEY, next);
              } catch {
                // 隐私模式：仅本次会话生效
              }
            }}
          >
            <option value="merge">merge</option>
            <option value="rebase">rebase</option>
          </select>
        </label>
      </div>

      {preview && (ahead > 0 || behind > 0) && (
        <div className="git-sync-preview">
          <span>待推送 {preview.outgoingTotal}</span>
          <span>待拉取 {preview.incomingTotal}</span>
          <button
            type="button"
            className="btn mini-btn"
            title="在 Git Graph 中查看 incoming / outgoing 提交"
            onClick={() => useBuffersStore.getState().openGitWorkbench("graph")}
          >
            查看提交
          </button>
        </div>
      )}

      {busy && (
        <div className="git-sync-progress">
          <div className="git-sync-progress-bar" />
          <span>网络操作进行中 · {formatElapsed(elapsed)}</span>
          <div className="git-sync-log">
            {tailLines(lines, 5).map((line, i) => (
              <div key={`${i}-${line}`}>{line}</div>
            ))}
          </div>
        </div>
      )}

      {!busy && netError && (
        <div className="git-sync-error">
          <span>{netError}</span>
          <button type="button" className="btn mini-btn" onClick={openTerminal}>
            在内置终端打开
          </button>
        </div>
      )}

      {snapshot.conflicts.length > 0 && (
        <div className="git-sync-conflict">
          <div>冲突文件（{snapshot.conflicts.length}）：{snapshot.conflicts.map((e) => e.path).join("、")}</div>
          <button type="button" className="btn mini-btn" onClick={() => void abortOperation(root)}>
            中止当前操作
          </button>
        </div>
      )}

      {more && (
        <InsertCtxMenu
          x={more.x}
          y={more.y}
          onClose={() => setMore(null)}
          actions={moreActions.map((a) => ({
            ...a,
            onClick: () => {
              setMore(null);
              a.onClick();
            },
          }))}
        />
      )}
    </div>
  );
}
