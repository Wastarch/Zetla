// Git 工作台 · U3：右栏储藏详情（来源分支 / 时间 / 消息 + 变更文件 + 应用·弹出·建分支·删除）。
// 选中态来自 gitWorkbenchStore（id = stash@{n}）；文件列表懒拉 git stash show --numstat。
import { useEffect, useState } from "react";
import { Icon } from "@/ui/Icon";
import { useProjectStore } from "@/project/useProject";
import { gitApi } from "@/ipc/invoke";
import { gitErrorText } from "../gitClient";
import { stashTimeLabel, stashTitle, type GitStashRow } from "../stashModel.ts";
import { parseNumstat } from "./changesModel.ts";
import { useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import { applyStash, dropStash, popStash, stashToBranch } from "./stashActions.ts";
import { branchNameError } from "../branchModel";
import GitModal from "./GitModal";

interface NumstatFile {
  path: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

export default function StashDetails() {
  const root = useProjectStore((s) => s.root);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const stashes = useGitRepoStore((s) => s.stashes.data) ?? [];
  const ref = selection?.kind === "stash" ? selection.id : null;
  const row: GitStashRow | undefined = ref ? stashes.find((r) => r.ref === ref) : undefined;

  const [files, setFiles] = useState<NumstatFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchName, setBranchName] = useState("");
  const [branchErr, setBranchErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const index = row?.index ?? null;

  // 换选中条目 / 换项目 → 重拉文件列表；过期回执丢弃
  useEffect(() => {
    setFiles(null);
    setError(null);
    setBranchOpen(false);
    if (!root || index === null) return;
    let alive = true;
    void gitApi
      .stashShow(root, index)
      .then((raw) => {
        if (alive) setFiles(parseNumstat(raw.raw));
      })
      .catch((err: unknown) => {
        if (alive) setError(gitErrorText(err));
      });
    return () => {
      alive = false;
    };
  }, [root, index]);

  if (!row) {
    return (
      <div className="ctx-details">
        <div className="ctx-details-head">
          <Icon name="archive" size={14} />
          <span>储藏详情</span>
        </div>
        <div className="ctx-details-empty">未选中储藏。在储藏页点选一条后，这里显示它的内容。</div>
      </div>
    );
  }

  const submitBranch = async () => {
    if (!root || busy) return;
    const name = branchName.trim();
    const localErr = branchNameError(name);
    if (localErr) {
      setBranchErr(localErr);
      return;
    }
    setBusy(true);
    const failure = await stashToBranch(root, row, name);
    setBusy(false);
    if (failure) {
      setBranchErr(failure);
      return;
    }
    setBranchOpen(false);
  };

  return (
    <div className="ctx-details">
      <div className="ctx-details-head">
        <Icon name="archive" size={14} />
        <span>储藏 · {row.ref}</span>
      </div>

      <div className="ctx-kv">
        <span>来源分支</span>
        <span>{row.branch ?? "未知"}</span>
      </div>
      <div className="ctx-kv">
        <span>时间</span>
        <span>{stashTimeLabel(row)}</span>
      </div>
      <div className="ctx-kv">
        <span>消息</span>
        <span className="ctx-kv-wrap">{stashTitle(row)}</span>
      </div>

      <div className="ctx-section-title">
        变更文件{files ? `（${files.length}）` : ""}
      </div>
      {error ? (
        <div className="ctx-details-empty">{error}</div>
      ) : !files ? (
        <div className="side-loading">正在读取储藏内容…</div>
      ) : files.length === 0 ? (
        <div className="ctx-details-empty">该储藏没有文件变更（可能只有空提交）</div>
      ) : (
        <div className="ctx-commit-list">
          {files.map((file) => (
            <div className="ctx-file-row" key={file.path} title={file.path}>
              <Icon name="file" size={12} />
              <span className="ctx-file-path">{file.path}</span>
              {file.binary ? (
                <span className="graph-stat">bin</span>
              ) : (
                <>
                  <span className="graph-stat add">+{file.added ?? "-"}</span>
                  <span className="graph-stat del">-{file.deleted ?? "-"}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="ctx-actions">
        <button type="button" className="btn mini-btn primary" onClick={() => void applyStash(root!, row)}>
          应用（保留储藏）
        </button>
        <button type="button" className="btn mini-btn" onClick={() => void popStash(root!, row)}>
          弹出
        </button>
        <button
          type="button"
          className="btn mini-btn"
          onClick={() => {
            setBranchErr(null);
            setBranchName("");
            setBranchOpen(true);
          }}
        >
          新建分支
        </button>
        <button type="button" className="btn mini-btn danger" onClick={() => void dropStash(root!, row)}>
          删除
        </button>
      </div>

      {branchOpen && (
        <GitModal
          title={`从 ${row.ref} 新建分支`}
          busy={busy}
          onClose={() => setBranchOpen(false)}
          footer={
            <>
              <button type="button" className="btn mini-btn" onClick={() => setBranchOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn mini-btn primary"
                disabled={busy || !branchName.trim()}
                onClick={() => void submitBranch()}
              >
                创建并切换
              </button>
            </>
          }
        >
          <input
            className="git-modal-input"
            autoFocus
            value={branchName}
            placeholder="新分支名"
            onChange={(e) => {
              setBranchName(e.target.value);
              setBranchErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitBranch();
            }}
          />
          {branchErr && <div className="git-modal-error">{branchErr}</div>}
        </GitModal>
      )}
    </div>
  );
}
