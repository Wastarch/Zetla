import { useGitRepoStore } from "./gitRepoStore";
// Git 工作台 · U2/U2b：右栏「提交详情」——元信息 / 完整消息 / 父提交 / 文件列表 / 动作条。
// 由 ContextDetails 在 Graph 且选中提交时挂载；选中态来自 gitWorkbenchStore（Graph 与父提交跳转共用）。
import { useEffect, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { notify } from "@/project/useProject";
import { gitApi } from "@/ipc/invoke";
import { Icon } from "@/ui/Icon";
import { Button, DialogShell } from "@/ui/kit";
import { parseCommitDetail } from "../logModel";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import {
  branchFromCommitHint,
  commitActionsAvailable,
  conflictHint,
  parentLabels,
  relativeTime,
  revertConfirm,
} from "./commitActionModel.ts";
import { pickCommitPdfFile } from "@/diff/commitDiffModel";
import {
  clearCommitSelection,
  openCommitDiff,
  openCommitPdfDiff,
  selectCommit,
} from "./commitActions.ts";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import type { GitCommitDetail, GitErrorPayload } from "@/types/git";

function formatDateTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

export default function CommitDetails() {
  const root = useGitRepoStore((s) => s.root);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const oid = selection?.kind === "commit" ? selection.id : null;
  const parents = selection?.kind === "commit" ? (selection.parents ?? []) : [];
  const subject = selection?.kind === "commit" ? (selection.subject ?? "") : "";

  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchName, setBranchName] = useState("");

  // 换选中提交 / 换项目 → 重拉详情；过期回执丢弃，避免快速点选时旧详情盖住新提交
  useEffect(() => {
    setDetail(null);
    setError(null);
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

  const available = commitActionsAvailable(detail, busy);
  // PDF 对照只挑提交里真正编译得出来的 TeX 文件；没有时按钮置灰而不是打开空壳
  const pdfFile = pickCommitPdfFile(detail?.files ?? []);

  const doRevert = async () => {
    if (!root || !oid || busy) return;
    const ask = revertConfirm(oid, subject || detail?.message.split("\n")[0] || "");
    const ok = await confirm(ask.message, {
      title: ask.title,
      kind: "warning",
      okLabel: ask.okLabel,
      cancelLabel: "取消",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const res = await gitApi.revert(root, oid);
      publishGitMutation(root, "revert", res);
      notify(`已撤销提交 ${oid.slice(0, 7)}`);
    } catch (err) {
      const payload = err as GitErrorPayload | null;
      setError(conflictHint(payload));
      if (payload?.conflicts?.length) {
        notify(`Revert 冲突：${payload.conflicts.join("、")}。请在内置终端处理后再继续。`, "err");
      }
    } finally {
      setBusy(false);
    }
  };

  const doCreateBranch = async () => {
    if (!root || !oid || busy) return;
    const name = branchName.trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      const res = await gitApi.branchCreateAt(root, name, oid);
      publishGitMutation(root, "branch", res);
      notify(`已从 ${oid.slice(0, 7)} 创建分支 ${name}（未切换）`);
      setBranchOpen(false);
      setBranchName("");
    } catch (err) {
      setError(gitErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const copyOid = () => {
    if (!oid) return;
    void navigator.clipboard?.writeText(oid).then(
      () => notify("已复制完整提交哈希"),
      () => notify("复制失败，请手动选择哈希", "err"),
    );
  };

  if (!oid) {
    return (
      <div className="ctx-details">
        <div className="ctx-details-head">
          <Icon name="graph" size={14} />
          <span>提交详情</span>
        </div>
        <div className="ctx-details-empty">未选中提交。在提交图谱中点选一条提交后，这里显示它的详情。</div>
      </div>
    );
  }

  return (
    <div className="ctx-details commit-details">
      <div className="ctx-details-head">
        <Icon name="graph" size={14} />
        <span>提交详情</span>
        <span className="cd-oid" title={oid}>{oid.slice(0, 7)}</span>
        <Button variant="icon" className="x" title="清除选中" onClick={clearCommitSelection}>
          <Icon name="x" />
        </Button>
      </div>

      {error && <div className="cd-error" title={error}>{error}</div>}

      {loading ? (
        <div className="side-loading">加载提交详情…</div>
      ) : detail ? (
        <div className="cd-scroll">
          <div className="cd-message">{detail.message}</div>
          <div className="cd-meta">
            <div>{detail.author} &lt;{detail.email}&gt;</div>
            <div title={formatDateTime(detail.timestamp)}>
              {formatDateTime(detail.timestamp)} · {relativeTime(detail.timestamp)}
            </div>
            <div className="cd-parents">
              父提交：
              {parents.length === 0 ? (
                <span className="cd-parent-root">{parentLabels([])[0]}</span>
              ) : (
                parentLabels(parents).map((label, i) => (
                  <button
                    type="button"
                    className="cd-parent"
                    key={`${parents[i]}-${i}`}
                    title={`跳转到 ${parents[i]}`}
                    onClick={() => selectCommit(parents[i]!, [])}
                  >
                    {label}
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="cd-section-title">变更文件（{detail.files.length}）</div>
          <div className="cd-files">
            {detail.files.length === 0 ? (
              <div className="diff-pane-empty">该提交没有文件变更</div>
            ) : (
              detail.files.map((file) => (
                <button
                  type="button"
                  className="cd-file"
                  key={file.path}
                  disabled={!available.sourceDiff}
                  title={`查看 ${file.path} 在此提交的源码差异`}
                  onClick={() => void openCommitDiff(root!, oid, file.path)}
                >
                  <Icon name="file" />
                  <span className="cd-file-path">{file.path}</span>
                  {file.binary ? (
                    <span className="graph-stat">bin</span>
                  ) : (
                    <>
                      <span className="graph-stat add">+{file.added ?? "-"}</span>
                      <span className="graph-stat del">-{file.deleted ?? "-"}</span>
                    </>
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="ctx-details-empty">无法读取提交详情</div>
      )}

      <div className="cd-actions">
        <Button
          variant="mini"
          disabled={!available.sourceDiff}
          title={available.sourceDiff ? "打开第一个变更文件的源码差异" : "该提交没有可查看的源码差异"}
          onClick={() => {
            if (detail?.files[0]) void openCommitDiff(root!, oid, detail.files[0].path);
          }}
        >
          <Icon name="eye" size={12} /> 查看源码 Diff
        </Button>
        <Button
          variant="mini"
          disabled={!available.pdfDiff || !pdfFile}
          title={
            available.pdfDiff && pdfFile
              ? `排版对照：${pdfFile.path}（${parents[0]?.slice(0, 7) ?? "根提交空树"} → ${oid.slice(0, 7)}）`
              : "该提交没有可用于 PDF 对照的 TeX 文件"
          }
          onClick={() => {
            if (!root || !pdfFile) return;
            void openCommitPdfDiff(root, oid, parents[0] ?? "", pdfFile.path);
          }}
        >
          <Icon name="pdf" size={12} /> 查看 PDF Diff
        </Button>
        <Button
          variant="mini"
          disabled={!available.branch}
          title="从该提交新建分支，不自动切换"
          onClick={() => {
            setError(null);
            setBranchOpen(true);
          }}
        >
          <Icon name="branch" size={12} /> 从此刻创建分支
        </Button>
        <Button
          variant="mini"
          disabled={!available.revert}
          title="生成一条新提交来撤销该提交"
          onClick={() => void doRevert()}
        >
          <Icon name="undo" size={12} /> Revert
        </Button>
        <Button
          variant="mini"
          disabled={!available.copyOid}
          title="复制完整提交哈希"
          onClick={copyOid}
        >
          <Icon name="copy" size={12} /> 复制哈希
        </Button>
      </div>

      {branchOpen && (
        <DialogShell
          className="modal sm"
          headClassName="modal-head"
          bodyClassName="modal-body entry-body"
          footerClassName="modal-foot"
          label="从提交创建分支"
          onBackdropDown={() => setBranchOpen(false)}
          onPanelDown={(e) => e.stopPropagation()}
          head={
            <>
              <h2>从提交创建分支</h2>
              <Button variant="icon" className="x" title="关闭" onClick={() => setBranchOpen(false)}>
                <Icon name="x" />
              </Button>
            </>
          }
          footer={
            <>
              <Button onClick={() => setBranchOpen(false)}>取消</Button>
              <Button
                variant="primary"
                disabled={busy || !branchName.trim()}
                onClick={() => void doCreateBranch()}
              >
                创建分支
              </Button>
            </>
          }
        >
          <p className="entry-hint">{branchFromCommitHint(oid, subject || detail?.message.split("\n")[0] || "")}</p>
          <label className="entry-label" htmlFor="cd-branch-name">新分支名</label>
          <input
            id="cd-branch-name"
            className="entry-input"
            value={branchName}
            autoFocus
            placeholder="feature/from-commit"
            onChange={(e) => setBranchName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void doCreateBranch();
            }}
          />
          {error && <div className="cd-error">{error}</div>}
        </DialogShell>
      )}
    </div>
  );
}
