// Git 工作台 · U4：右栏「文件历史」详情 —— 选中提交的元信息 / 该文件的改动 / 历史版本预览与恢复。
// 选中态来自 gitWorkbenchStore（kind=history，id=oid，path=文件相对路径），与 HistoryPage 同源。
import { useEffect, useState } from "react";
import { gitApi } from "@/ipc/invoke";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { gitErrorText } from "../gitClient";
import { parseCommitDetail } from "../logModel";
import { formatBytes, historyFileStat } from "../historyModel";
import { relativeTime } from "./commitActionModel.ts";
import { copyHash, openCommitInGraph, restoreFileVersion } from "./historyActions.ts";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import GitModal from "./GitModal";
import type { GitCommitDetail, GitFileAtRaw } from "@/types/git";

function formatDateTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

export default function HistoryDetails() {
  const root = useProjectStore((s) => s.root);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const oid = selection?.kind === "history" ? selection.id : null;
  const path = selection?.kind === "history" ? (selection.path ?? null) : null;

  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [previewBusy, setPreviewBusy] = useState(false);
  const [preview, setPreview] = useState<GitFileAtRaw | null>(null);

  useEffect(() => {
    setDetail(null);
    setError(null);
    setPreview(null);
    if (!oid || !root) return;
    let alive = true;
    setLoading(true);
    void gitApi
      .showCommit(root, oid)
      .then((raw) => {
        if (alive) setDetail(parseCommitDetail(raw));
      })
      .catch((err: unknown) => {
        if (alive) setError(gitErrorText(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [oid, root]);

  const stat = detail && path ? historyFileStat(detail.files, path) : null;

  const openPreview = async () => {
    if (!root || !path || !oid || previewBusy) return;
    setPreviewBusy(true);
    setError(null);
    try {
      setPreview(await gitApi.showFileAt(root, path, oid));
    } catch (err) {
      setError(gitErrorText(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  const doRestore = async () => {
    if (!root || !path || !oid || !detail || busy) return;
    setBusy(true);
    setError(null);
    const out = await restoreFileVersion(root, path, oid, detail.author, detail.timestamp);
    setBusy(false);
    if (!out.ok && out.error) setError(out.error);
  };

  if (!oid || !path) {
    return (
      <div className="ctx-details">
        <div className="ctx-details-head">
          <Icon name="history" size={14} />
          <span>历史提交</span>
        </div>
        <div className="ctx-details-empty">
          未选中提交。在文件历史里点选一条提交后，这里显示它的详情与该文件的改动。
        </div>
      </div>
    );
  }

  return (
    <div className="ctx-details hist-details">
      <div className="ctx-details-head">
        <Icon name="history" size={14} />
        <span>历史提交</span>
        <span className="cd-oid" title={oid}>
          {oid.slice(0, 7)}
        </span>
        <button
          type="button"
          className="btn mini-btn hist-clear"
          title="清除选中"
          onClick={() => useGitWorkbenchStore.getState().setSelection(null)}
        >
          <Icon name="x" size={11} />
        </button>
      </div>

      {error && (
        <div className="ctx-net-error" title={error}>
          {error}
        </div>
      )}

      {loading ? (
        <div className="side-loading">加载提交详情…</div>
      ) : detail ? (
        <div className="hist-detail-scroll">
          <div className="ctx-branch-name" title={path}>
            {path}
          </div>
          <div className="ctx-branch-subject">{detail.message.split("\n")[0]}</div>
          <div className="ctx-kv">
            <span>作者</span>
            <span>
              {detail.author} &lt;{detail.email}&gt;
            </span>
          </div>
          <div className="ctx-kv">
            <span>时间</span>
            <span title={formatDateTime(detail.timestamp)}>
              {formatDateTime(detail.timestamp)} · {relativeTime(detail.timestamp)}
            </span>
          </div>
          <div className="ctx-kv">
            <span>本文件改动</span>
            <span>
              {stat ? (
                stat.binary ? (
                  "二进制"
                ) : (
                  <>
                    <span className="graph-stat add">+{stat.added ?? "-"}</span>{" "}
                    <span className="graph-stat del">-{stat.deleted ?? "-"}</span>
                  </>
                )
              ) : (
                "该提交未改动此文件"
              )}
            </span>
          </div>

          <div className="ctx-section-title">完整消息</div>
          <div className="ctx-kv-wrap hist-message">{detail.message}</div>
        </div>
      ) : (
        <div className="ctx-details-empty">无法读取提交详情</div>
      )}

      <div className="ctx-actions">
        <button
          type="button"
          className="btn mini-btn"
          title="只读预览该提交下这个文件的内容"
          disabled={!detail || previewBusy}
          onClick={() => void openPreview()}
        >
          <Icon name="eye" size={12} /> 查看此版本
        </button>
        <button
          type="button"
          className="btn mini-btn"
          title={
            stat === null
              ? "该提交里这个文件是改名前的旧路径，无法按当前路径恢复；可先在 Graph 里查看该提交"
              : "把工作区中的该文件恢复成这个提交的版本（会覆盖当前内容）"
          }
          disabled={!detail || busy || stat === null}
          onClick={() => void doRestore()}
        >
          <Icon name="undo" size={12} /> 恢复到此版本
        </button>
        <button
          type="button"
          className="btn mini-btn"
          title="在 Git Graph 中查看该提交"
          onClick={() => openCommitInGraph(oid)}
        >
          <Icon name="graph" size={12} /> Graph
        </button>
        <button
          type="button"
          className="btn mini-btn"
          title="复制完整提交哈希"
          onClick={() => copyHash(oid)}
        >
          <Icon name="copy" size={12} /> 复制哈希
        </button>
      </div>

      {preview && (
        <GitModal
          title={`${path} @ ${oid.slice(0, 7)}`}
          busy={previewBusy}
          onClose={() => setPreview(null)}
          footer={
            <>
              <button type="button" className="btn mini-btn" onClick={() => setPreview(null)}>
                关闭
              </button>
              <button
                type="button"
                className="btn mini-btn"
                disabled={busy || stat === null}
                title="把工作区中的该文件恢复成这个版本"
                onClick={() => void doRestore()}
              >
                恢复到此版本
              </button>
            </>
          }
        >
          <div className="hist-preview-meta">
            {preview.binary
              ? `二进制文件（${formatBytes(preview.size)}），不提供文本预览`
              : `${formatBytes(preview.size)} · 只读预览`}
          </div>
          {!preview.binary && <pre className="hist-preview">{preview.content}</pre>}
        </GitModal>
      )}
    </div>
  );
}
