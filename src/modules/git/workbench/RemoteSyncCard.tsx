// Git 工作台 · U3/V5：远程同步概览（只读）。
// 同步动作只保留在顶栏（同一动作同屏只出现一次）；这里只展示状态：
// 分支 / 上游 / 待推送 / 待拉取 / Pull 策略 / 最后 Fetch，以及进度、错误、冲突的就地反馈。
import { useEffect, useState } from "react";
import { Icon } from "@/ui/Icon";
import { formatElapsed, lastFetchLabel } from "../remoteModel";
import { primaryRemote, readLastFetch } from "./remoteActions.ts";
import { useNetStore, tailLines } from "./netStore";
import { useGitRepoStore } from "./gitRepoStore";
import { abortOperation, openTerminal } from "./branchActions.ts";
import { useBuffersStore } from "@/editor/useBuffers";
import type { GitStatusSnapshot } from "@/types/git";

const PULL_MODE_KEY = "zetla.git.pull.mode";

/** Pull 策略只读展示（与顶栏 split 按钮共用同一记忆键） */
function readPullMode(): "merge" | "rebase" {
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
}

export default function RemoteSyncCard({ root, snapshot }: RemoteSyncCardProps) {
  const preview = useGitRepoStore((s) => s.syncPreview.data);
  const busy = useNetStore((s) => s.busy);
  const lines = useNetStore((s) => s.lines);
  const netError = useNetStore((s) => s.error);
  const startedAt = useNetStore((s) => s.startedAt);
  const elapsed = useElapsed(startedAt, busy);

  const remote = preview?.upstream?.split("/")[0] ?? primaryRemote();
  const upstream = preview?.upstream ?? snapshot.upstream;
  const ahead = preview?.ahead ?? snapshot.ahead;
  const behind = preview?.behind ?? snapshot.behind;
  const mode = readPullMode();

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

      <div className="git-sync-preview">
        <span>待推送 {ahead}</span>
        <span>待拉取 {behind}</span>
        <span title="Pull 使用 merge 还是 rebase（记忆在本机）">Pull 策略 {mode}</span>
        {(ahead > 0 || behind > 0) && (
          <button
            type="button"
            className="btn mini-btn"
            title="在 Git Graph 中查看 incoming / outgoing 提交"
            onClick={() => useBuffersStore.getState().openGitWorkbench("graph")}
          >
            查看提交
          </button>
        )}
      </div>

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
    </div>
  );
}
