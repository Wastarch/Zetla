// Git 工作台 · U3：储藏页（列表 + 新建储藏 + 应用/弹出/删除/建分支 + 右键菜单）。
// 选中态写 gitWorkbenchStore.selection（kind=stash，id=stash@{n}），右栏 StashDetails 读同一份。
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import GitModal from "./GitModal";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import { stashMessageError, stashTimeLabel, stashTitle, type GitStashRow } from "../stashModel.ts";
import { branchNameError } from "../branchModel";
import { applyStash, createStash, dropStash, popStash, stashToBranch } from "./stashActions.ts";

type Dialog =
  | { kind: "new" }
  | { kind: "branch"; row: GitStashRow };

interface CtxState {
  x: number;
  y: number;
  row: GitStashRow;
}

export default function StashesPage() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const slot = useGitRepoStore((s) => s.stashes);
  const snapshot = useGitRepoStore((s) => s.status.data);
  const selection = useGitWorkbenchStore((s) => s.selection);

  const [query, setQuery] = useState("");
  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [branchName, setBranchName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("stashes");
    void st.ensure("status");
  }, [root, detect?.available]);

  const rows = useMemo(() => slot.data ?? [], [slot.data]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.message.toLowerCase().includes(q) ||
        (r.branch ?? "").toLowerCase().includes(q) ||
        r.ref.toLowerCase().includes(q),
    );
  }, [rows, query]);

  const dirty = snapshot ? !snapshot.clean : false;

  const select = (row: GitStashRow) => {
    useGitWorkbenchStore.getState().setSelection({ kind: "stash", id: row.ref });
    useGitWorkbenchStore.getState().setTab("details", true);
  };

  const openDialog = (next: Dialog) => {
    setDialog(next);
    setErr(null);
    setMessage("");
    setIncludeUntracked(true);
    setBranchName("");
  };

  const submitNew = async () => {
    if (!root || busy) return;
    const localErr = stashMessageError(message);
    if (localErr) {
      setErr(localErr);
      return;
    }
    setBusy(true);
    const failure = await createStash(root, message, includeUntracked);
    setBusy(false);
    if (failure) {
      setErr(failure);
      return;
    }
    setDialog(null);
  };

  const submitBranch = async () => {
    if (!root || !dialog || dialog.kind !== "branch" || busy) return;
    const name = branchName.trim();
    const localErr = branchNameError(name);
    if (localErr) {
      setErr(localErr);
      return;
    }
    setBusy(true);
    const failure = await stashToBranch(root, dialog.row, name);
    setBusy(false);
    if (failure) {
      setErr(failure);
      return;
    }
    setDialog(null);
  };

  const ctxActions = (row: GitStashRow): CtxAction[] => {
    const acts: CtxAction[] = [
      {
        label: "应用到工作区（保留储藏）",
        primary: true,
        hint: `git stash apply ${row.ref}`,
        onClick: () => void applyStash(root!, row),
      },
      {
        label: "弹出（应用并删除）…",
        hint: `git stash pop ${row.ref}`,
        onClick: () => void popStash(root!, row),
      },
      {
        label: "从此储藏新建分支…",
        hint: "在当前 HEAD 上新建分支，再应用该储藏",
        onClick: () => openDialog({ kind: "branch", row }),
      },
      {
        label: "删除储藏…",
        className: "danger",
        hint: `git stash drop ${row.ref}`,
        onClick: () => void dropStash(root!, row),
      },
      {
        label: "复制引用",
        onClick: () =>
          void navigator.clipboard
            ?.writeText(row.ref)
            .then(() => setErr(null))
            .catch(() => setErr("复制失败")),
      },
    ];
    return acts;
  };

  if (!root) return <div className="git-page-empty">未打开项目</div>;
  if (slot.error) {
    return (
      <div className="git-page">
        <div className="git-page-head">
          <Icon name="archive" />
          <span>储藏</span>
        </div>
        <div className="git-page-empty">{slot.error}</div>
      </div>
    );
  }

  return (
    <div className="git-page">
      <div className="git-page-head">
        <Icon name="archive" />
        <span>储藏</span>
        <span className="git-page-counts">
          {rows.length} 条
          {dirty ? " · 工作区有未提交改动" : ""}
        </span>
        <input
          className="git-page-search"
          value={query}
          placeholder="筛选消息 / 分支"
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="btn mini-btn primary"
          title={dirty ? "把当前改动收进储藏" : "当前没有可储藏的改动"}
          disabled={!dirty}
          onClick={() => openDialog({ kind: "new" })}
        >
          ＋ 储藏当前改动
        </button>
      </div>

      <div className="git-page-body">
        {!slot.loaded && !slot.data ? (
          <div className="side-loading">正在读取储藏…</div>
        ) : rows.length === 0 ? (
          <div className="git-page-empty">
            {dirty ? "还没有储藏。点右上「储藏当前改动」把改动暂时收起来。" : "还没有储藏，且工作区干净。"}
          </div>
        ) : filtered.length === 0 ? (
          <div className="git-page-empty">没有符合筛选条件的储藏</div>
        ) : (
          <div className="git-stash-list">
            {filtered.map((row) => {
              const selected = selection?.kind === "stash" && selection.id === row.ref;
              return (
                <div
                  key={row.ref}
                  className={`git-stash-row${selected ? " selected" : ""}`}
                  role="button"
                  tabIndex={0}
                  title={`${row.ref}\n${row.rawMessage}`}
                  onClick={() => select(row)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      select(row);
                    }
                  }}
                  onContextMenu={(e: ReactMouseEvent) => {
                    e.preventDefault();
                    setCtx({ x: e.clientX, y: e.clientY, row });
                  }}
                >
                  <span className="git-stash-index">{row.ref}</span>
                  <span className="git-stash-main">
                    <span className="git-stash-title">{stashTitle(row)}</span>
                    {row.branch && <span className="git-stash-branch">{row.branch}</span>}
                  </span>
                  <span className="git-stash-time">{stashTimeLabel(row)}</span>
                  <span className="git-stash-actions">
                    <button
                      type="button"
                      className="btn mini-btn"
                      title="应用到工作区（保留储藏）"
                      onClick={(e) => {
                        e.stopPropagation();
                        void applyStash(root, row);
                      }}
                    >
                      应用
                    </button>
                    <button
                      type="button"
                      className="btn mini-btn"
                      title="应用并删除该储藏"
                      onClick={(e) => {
                        e.stopPropagation();
                        void popStash(root, row);
                      }}
                    >
                      弹出
                    </button>
                    <button
                      type="button"
                      className="git-ref-more"
                      title="更多储藏动作"
                      onClick={(e) => {
                        e.stopPropagation();
                        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        setCtx({ x: r.left, y: r.bottom + 2, row });
                      }}
                    >
                      ⋯
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {ctx && (
        <InsertCtxMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          actions={ctxActions(ctx.row).map((a) => ({
            ...a,
            onClick: () => {
              setCtx(null);
              a.onClick();
            },
          }))}
        />
      )}

      {dialog?.kind === "new" && (
        <GitModal
          title="储藏当前改动"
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
                disabled={busy}
                onClick={() => void submitNew()}
              >
                储藏
              </button>
            </>
          }
        >
          <input
            className="git-modal-input"
            autoFocus
            value={message}
            placeholder="消息（可留空：自动生成 WIP on <分支>）"
            onChange={(e) => {
              setMessage(e.target.value);
              setErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitNew();
            }}
          />
          <label className="git-modal-check">
            <input
              type="checkbox"
              checked={includeUntracked}
              onChange={(e) => setIncludeUntracked(e.target.checked)}
            />
            <span>包含未跟踪文件（--include-untracked）</span>
          </label>
          {err && <div className="git-modal-error">{err}</div>}
        </GitModal>
      )}

      {dialog?.kind === "branch" && (
        <GitModal
          title={`从 ${dialog.row.ref} 新建分支`}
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
              setErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitBranch();
            }}
          />
          {err && <div className="git-modal-error">{err}</div>}
        </GitModal>
      )}
    </div>
  );
}
