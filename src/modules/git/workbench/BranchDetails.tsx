// Git 工作台 · U3：右栏分支详情（tip / upstream / ↑↓ / 最近 5 条提交 / 动作）。
// 选中态读 gitWorkbenchStore.selection；分支数据仍在 gitRepoStore.branchList（单源）。
import { useEffect, useState } from "react";
import { gitApi } from "@/ipc/invoke";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { parseLog } from "../logModel";
import {
  branchActionsAvailable,
  branchRemoteOf,
  branchShortName,
  branchTimeLabel,
  branchTrackLabel,
} from "../branchListModel.ts";
import { branchNameError } from "../branchModel";
import { useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import GitModal from "./GitModal";
import {
  checkoutBranch,
  copyBranchName,
  createBranchAt,
  deleteBranch,
  mergeBranch,
  rebaseBranch,
  renameBranch,
} from "./branchActions.ts";
import type { GitLogEntry } from "@/types/git";

type Dialog = { kind: "rename" } | { kind: "from" } | null;

export default function BranchDetails() {
  const root = useProjectStore((s) => s.root);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const rows = useGitRepoStore((s) => s.branchList.data) ?? [];
  const row = selection?.kind === "branch" ? rows.find((r) => r.name === selection.id) : undefined;
  const [recent, setRecent] = useState<GitLogEntry[]>([]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!root || !row) {
      setRecent([]);
      return;
    }
    let cancelled = false;
    void gitApi
      .logPage(root, 0, 5, "head", false, row.fullRef)
      .then((raw) => {
        if (!cancelled) setRecent(parseLog(raw.raw).slice(0, 5));
      })
      .catch(() => {
        if (!cancelled) setRecent([]);
      });
    return () => {
      cancelled = true;
    };
  }, [root, row?.fullRef]);

  if (selection?.kind !== "branch") {
    return (
      <div className="ctx-details">
        <div className="ctx-details-head">
          <Icon name="branch" size={14} />
          <span>分支详情</span>
        </div>
        <div className="ctx-details-empty">未选中分支。在分支页点选一行后，这里显示它的详情。</div>
      </div>
    );
  }

  if (!row) {
    return (
      <div className="ctx-details">
        <div className="ctx-details-head">
          <Icon name="branch" size={14} />
          <span>分支详情</span>
        </div>
        <div className="ctx-details-empty">分支「{selection.id}」已不存在，可能已被删除或重命名。</div>
        <button
          type="button"
          className="btn mini-btn"
          onClick={() => useGitWorkbenchStore.getState().setSelection(null)}
        >
          清除选中
        </button>
      </div>
    );
  }

  const available = branchActionsAvailable(row);
  const track = branchTrackLabel(row.track);
  const openDialog = (kind: "rename" | "from") => {
    setDialog(kind === "rename" ? { kind } : { kind });
    setName(kind === "rename" ? row.name : "");
    setErr(null);
  };

  const submit = async () => {
    if (!root || !dialog) return;
    const value = name.trim();
    const localErr = branchNameError(value);
    if (localErr) {
      setErr(localErr);
      return;
    }
    setBusy(true);
    const ok =
      dialog.kind === "rename"
        ? await renameBranch(root, row.name, value)
        : await createBranchAt(root, value, row.oid);
    setBusy(false);
    if (ok) {
      setDialog(null);
      if (dialog.kind === "rename") {
        useGitWorkbenchStore.getState().setSelection({ kind: "branch", id: value });
      }
    } else {
      setErr("操作失败（详见提示）");
    }
  };

  return (
    <div className="ctx-details">
      <div className="ctx-details-head">
        <Icon name={row.remote ? "cloud" : "branch"} size={14} />
        <span>{row.remote ? "远程分支" : "本地分支"}</span>
        {row.current && <span className="ctx-badge">当前</span>}
      </div>

      <div className="ctx-branch-name" title={row.name}>
        {row.remote ? branchShortName(row) : row.name}
        {row.remote && <span className="ctx-muted"> · {branchRemoteOf(row)}</span>}
      </div>

      <div className="ctx-kv">
        <span>tip 提交</span>
        <code title={row.oid}>{row.oid.slice(0, 7)}</code>
      </div>
      <div className="ctx-kv">
        <span>upstream</span>
        <span>{row.upstream ?? (row.remote ? "—" : "未设置")}</span>
      </div>
      <div className="ctx-kv">
        <span>ahead / behind</span>
        <span>{track || "同步"}</span>
      </div>
      <div className="ctx-kv">
        <span>最近提交</span>
        <span>{branchTimeLabel(row.timestamp)}</span>
      </div>
      {row.subject && <div className="ctx-branch-subject">{row.subject}</div>}

      <div className="ctx-actions">
        {available.checkout && (
          <button type="button" className="btn mini-btn primary" onClick={() => void checkoutBranch(root!, row.name)}>
            切换到此分支
          </button>
        )}
        {available.createFrom && (
          <button type="button" className="btn mini-btn" onClick={() => openDialog("from")}>
            从此新建分支…
          </button>
        )}
        {available.merge && (
          <button type="button" className="btn mini-btn" onClick={() => void mergeBranch(root!, row.name)}>
            合并到当前
          </button>
        )}
        {available.rebase && (
          <button type="button" className="btn mini-btn" onClick={() => void rebaseBranch(root!, row.name)}>
            当前分支变基到此
          </button>
        )}
        {available.rename && (
          <button type="button" className="btn mini-btn" onClick={() => openDialog("rename")}>
            重命名…
          </button>
        )}
        {available.delete && (
          <button
            type="button"
            className="btn mini-btn danger"
            onClick={() => void deleteBranch(root!, row).then((ok) => ok && useGitWorkbenchStore.getState().setSelection(null))}
          >
            删除分支…
          </button>
        )}
        <button type="button" className="btn mini-btn" onClick={() => copyBranchName(row.name)}>
          复制名称
        </button>
      </div>

      <div className="ctx-section-title">最近 5 条提交</div>
      {recent.length === 0 ? (
        <div className="ctx-details-empty">该分支还没有提交。</div>
      ) : (
        <div className="ctx-commit-list">
          {recent.map((c) => (
            <button
              key={c.oid}
              type="button"
              className="ctx-commit-row"
              title={`${c.oid.slice(0, 7)} · ${c.author}`}
              onClick={() => {
                useGitWorkbenchStore.getState().setSelection({
                  kind: "commit",
                  id: c.oid,
                  parents: c.parents,
                  subject: c.subject,
                });
                useGitWorkbenchStore.getState().setTab("details", true);
              }}
            >
              <code>{c.oid.slice(0, 7)}</code>
              <span>{c.subject}</span>
            </button>
          ))}
        </div>
      )}

      {dialog && (
        <GitModal
          title={dialog.kind === "rename" ? `重命名 ${row.name}` : `从 ${row.name} 新建分支（不切换）`}
          busy={busy}
          onClose={() => setDialog(null)}
          footer={
            <>
              <button type="button" className="btn mini-btn" onClick={() => setDialog(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn mini-btn primary"
                disabled={busy || !name.trim()}
                onClick={() => void submit()}
              >
                {dialog.kind === "rename" ? "重命名" : "创建"}
              </button>
            </>
          }
        >
          <input
            className="git-modal-input"
            autoFocus
            value={name}
            placeholder="分支名（支持中文 / 斜杠）"
            onChange={(e) => {
              setName(e.target.value);
              setErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submit();
            }}
          />
          {err && <div className="git-modal-error">{err}</div>}
        </GitModal>
      )}
    </div>
  );
}
