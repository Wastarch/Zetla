// Git 工作台 · U3：右栏远程详情（URL / 默认分支 / 跟踪分支 / 最后 fetch / 最近一次网络结果）。
// 远程操作按钮仍以远程页行内为主，这里只提供安全的 Fetch 与终端兜底，避免两套语义分叉。
import { Icon } from "@/ui/Icon";
import {
  lastFetchLabel,
  maskUrl,
  type GitRemoteRow,
} from "../remoteModel";
import { useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import { useNetStore, tailLines } from "./netStore";
import { fetchRemote, readLastFetch } from "./remoteActions.ts";
import { abortOperation, openTerminal } from "./branchActions.ts";
import { useProjectStore } from "@/project/useProject";
import { useBuffersStore } from "@/editor/useBuffers";

export default function RemoteDetails() {
  const root = useProjectStore((s) => s.root);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const remotes = useGitRepoStore((s) => s.remotes.data) ?? [];
  const branches = useGitRepoStore((s) => s.branchList.data) ?? [];
  const snapshot = useGitRepoStore((s) => s.status.data);
  const net = useNetStore();
  const row: GitRemoteRow | undefined =
    selection?.kind === "remote" ? remotes.find((r) => r.name === selection.id) : undefined;

  if (!row) {
    return (
      <div className="ctx-details">
        <div className="ctx-details-head">
          <Icon name="cloud" size={14} />
          <span>远程详情</span>
        </div>
        <div className="ctx-details-empty">未选中远程。在远程页点选一行后，这里显示它的详情。</div>
      </div>
    );
  }

  const tracking = branches.filter((b) => b.remote && b.name.startsWith(`${row.name}/`));
  const pushDifferent = row.pushUrl && row.pushUrl !== row.fetchUrl;
  const lines = tailLines(net.lines, 8);

  return (
    <div className="ctx-details">
      <div className="ctx-details-head">
        <Icon name="cloud" size={14} />
        <span>远程 · {row.name}</span>
      </div>

      <div className="ctx-kv">
        <span>fetch URL</span>
        <code title={maskUrl(row.fetchUrl)}>{maskUrl(row.fetchUrl)}</code>
      </div>
      {pushDifferent && (
        <div className="ctx-kv">
          <span>push URL</span>
          <code title={maskUrl(row.pushUrl)}>{maskUrl(row.pushUrl)}</code>
        </div>
      )}
      <div className="ctx-kv">
        <span>默认分支</span>
        <span>{row.defaultBranch ?? "未知（尚未 fetch）"}</span>
      </div>
      <div className="ctx-kv">
        <span>跟踪分支</span>
        <span>{tracking.length} 个</span>
      </div>
      <div className="ctx-kv">
        <span>最后 Fetch</span>
        <span>{lastFetchLabel(readLastFetch(root ?? "", row.name))}</span>
      </div>

      {tracking.length > 0 && (
        <>
          <div className="ctx-section-title">跟踪分支（前 20 个）</div>
          <div className="ctx-commit-list">
            {tracking.slice(0, 20).map((b) => (
              <button
                key={b.fullRef}
                type="button"
                className="ctx-commit-row"
                title={`${b.name}\n${b.subject}`}
                onClick={() => {
                  // 切到分支页再选中，避免右栏停在「未选中远程」的空态
                  useGitWorkbenchStore.getState().setSelection({ kind: "branch", id: b.name });
                  useBuffersStore.getState().openGitWorkbench("branches");
                  useGitWorkbenchStore.getState().setTab("details", true);
                }}
              >
                <code>{b.name.slice(row.name.length + 1)}</code>
                <span>{b.track?.ahead ? `↑${b.track.ahead}` : b.subject}</span>
              </button>
            ))}
          </div>
        </>
      )}

      <div className="ctx-actions">
        <button type="button" className="btn mini-btn primary" onClick={() => void fetchRemote(root!, row.name, false)}>
          Fetch 此远程
        </button>
        <button type="button" className="btn mini-btn" onClick={openTerminal}>
          在内置终端打开
        </button>
        {snapshot && snapshot.conflicts.length > 0 && (
          <button type="button" className="btn mini-btn danger" onClick={() => void abortOperation(root!)}>
            中止当前操作
          </button>
        )}
      </div>

      {(net.label || net.error) && (
        <>
          <div className="ctx-section-title">最近一次网络操作</div>
          <div className="ctx-net-result">
            <div className="ctx-kv">
              <span>操作</span>
              <span>{net.label ?? "—"}</span>
            </div>
            <div className="ctx-kv">
              <span>结果</span>
              <span>{net.busy ? "进行中" : net.lastResult === "ok" ? "成功" : net.lastResult === "err" ? "失败" : "—"}</span>
            </div>
            {net.error && <div className="ctx-net-error">{net.error}</div>}
            {lines.length > 0 && (
              <details className="ctx-net-log">
                <summary>stderr / 日志（最近 {lines.length} 行）</summary>
                {lines.map((line, i) => (
                  <div key={`${i}-${line}`}>{line}</div>
                ))}
              </details>
            )}
          </div>
        </>
      )}
    </div>
  );
}
