// Git 工作台 · U3：分支页（本地 / 最近使用 / 远程三组 + 右键动作 + 新建/重命名弹窗）。
// 选中态写 gitWorkbenchStore.selection，右栏 BranchDetails 读同一份；不复制第二份数据。
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import GitSection from "./GitSection";
import GitModal from "./GitModal";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import {
  branchActionsAvailable,
  branchRemoteOf,
  branchShortName,
  branchTimeLabel,
  branchTrackLabel,
  groupBranches,
  type GitBranchRow,
} from "../branchListModel.ts";
import { branchNameError } from "../branchModel";
import {
  checkoutBranch,
  copyBranchName,
  createBranch,
  createBranchAt,
  deleteBranch,
  mergeBranch,
  rebaseBranch,
  renameBranch,
} from "./branchActions.ts";

type Dialog =
  | { kind: "new" }
  | { kind: "from"; oid: string; label: string }
  | { kind: "rename"; row: GitBranchRow };

interface CtxState {
  x: number;
  y: number;
  row: GitBranchRow;
}

export default function BranchesPage() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const slot = useGitRepoStore((s) => s.branchList);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const [query, setQuery] = useState("");
  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("branchList");
    void st.ensure("status");
    void st.ensure("remotes");
  }, [root, detect?.available]);

  const rows = useMemo(() => slot.data ?? [], [slot.data]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.name.toLowerCase().includes(q) || r.subject.toLowerCase().includes(q));
  }, [rows, query]);
  const groups = useMemo(() => groupBranches(filtered), [filtered]);

  const select = (row: GitBranchRow) => {
    useGitWorkbenchStore.getState().setSelection({ kind: "branch", id: row.name });
    useGitWorkbenchStore.getState().setTab("details", true);
  };

  const openDialog = (next: Dialog) => {
    setDialog(next);
    setName(next.kind === "rename" ? next.row.name : "");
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
    let ok = false;
    if (dialog.kind === "new") {
      // 从 HEAD 新建并切换：与状态栏 chip 的「新建分支」同语义
      ok = await createBranch(root, value);
    } else if (dialog.kind === "from") {
      ok = await createBranchAt(root, value, dialog.oid);
      if (!ok) setErr("创建失败（详见提示）");
    } else {
      ok = await renameBranch(root, dialog.row.name, value);
      if (!ok) setErr("重命名失败（详见提示）");
    }
    setBusy(false);
    if (ok) setDialog(null);
  };

  const ctxActions = (row: GitBranchRow): CtxAction[] => {
    const a = branchActionsAvailable(row);
    const acts: CtxAction[] = [];
    if (a.checkout) {
      acts.push({
        label: "切换到此分支",
        primary: true,
        onClick: () => void checkoutBranch(root!, row.name),
      });
    }
    if (a.createFrom) {
      acts.push({
        label: row.remote ? "从此远程分支新建本地分支…" : "从此分支新建分支…",
        onClick: () => openDialog({ kind: "from", oid: row.oid, label: row.name }),
      });
    }
    if (a.merge) {
      acts.push({
        label: "合并到当前分支",
        hint: `git merge ${row.name}`,
        onClick: () => void mergeBranch(root!, row.name),
      });
    }
    if (a.rebase) {
      acts.push({
        label: "当前分支变基到此分支",
        className: "danger",
        hint: `git rebase ${row.name}`,
        onClick: () => void rebaseBranch(root!, row.name),
      });
    }
    if (a.rename) {
      acts.push({ label: "重命名…", onClick: () => openDialog({ kind: "rename", row }) });
    }
    if (a.delete) {
      acts.push({
        label: "删除分支…",
        className: "danger",
        onClick: () => void deleteBranch(root!, row),
      });
    }
    acts.push({ label: "复制分支名", onClick: () => copyBranchName(row.name) });
    return acts;
  };

  const rowNode = (row: GitBranchRow, compact = false) => {
    const track = branchTrackLabel(row.track);
    const selected = selection?.kind === "branch" && selection.id === row.name;
    return (
      <div
        key={row.fullRef}
        className={`git-ref-row${selected ? " selected" : ""}${row.current ? " current" : ""}`}
        role="button"
        tabIndex={0}
        title={`${row.name}\n${row.subject || "（无提交摘要）"}`}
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
        <span className="git-ref-mark">{row.current ? "●" : row.remote ? "☁" : "○"}</span>
        <span className="git-ref-main">
          <span className="git-ref-name">{row.remote ? branchShortName(row) : row.name}</span>
          {row.remote && <span className="git-ref-remote">{branchRemoteOf(row)}</span>}
          {row.upstream && !row.remote && <span className="git-ref-upstream">{row.upstream}</span>}
        </span>
        {track && <span className="git-ref-track">{track}</span>}
        {!compact && <span className="git-ref-subject">{row.subject}</span>}
        <span className="git-ref-time">{branchTimeLabel(row.timestamp)}</span>
        <button
          type="button"
          className="git-ref-more"
          title="更多分支动作"
          onClick={(e) => {
            e.stopPropagation();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setCtx({ x: r.left, y: r.bottom + 2, row });
          }}
        >
          ⋯
        </button>
      </div>
    );
  };

  if (!root) return <div className="git-page-empty">未打开项目</div>;
  if (slot.error) {
    return (
      <div className="git-page">
        <div className="git-page-head">
          <Icon name="branch" />
          <span>分支</span>
        </div>
        <div className="git-page-empty">{slot.error}</div>
      </div>
    );
  }

  return (
    <div className="git-page">
      <div className="git-page-head">
        <Icon name="branch" />
        <span>分支</span>
        <span className="git-page-counts">
          本地 {groups.local.length} · 远程 {groups.remote.length}
        </span>
        <input
          className="git-page-search"
          value={query}
          placeholder="筛选分支 / 摘要"
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="btn mini-btn" onClick={() => openDialog({ kind: "new" })}>
          ＋ 新建分支
        </button>
      </div>

      <div className="git-page-body">
        {!slot.loaded && !slot.data ? (
          <div className="side-loading">正在读取分支…</div>
        ) : rows.length === 0 ? (
          <div className="git-page-empty">仓库还没有任何分支（空仓库）。</div>
        ) : (
          <>
            <GitSection title="本地分支" hint="当前分支优先，其余按最近提交排序" count={groups.local.length}>
              {groups.local.map((r) => rowNode(r))}
            </GitSection>
            {groups.recent.length > 0 && (
              <GitSection title="最近使用" hint="按最近一次提交时间取前 5 条本地分支" count={groups.recent.length}>
                {groups.recent.map((r) => rowNode(r, true))}
              </GitSection>
            )}
            {groups.remote.length > 0 && (
              <GitSection title="远程分支" hint="远程跟踪分支；右键可从此新建本地分支" count={groups.remote.length}>
                {groups.remote.map((r) => rowNode(r))}
              </GitSection>
            )}
          </>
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

      {dialog && (
        <GitModal
          title={
            dialog.kind === "new"
              ? "新建分支（从当前 HEAD，创建后切换）"
              : dialog.kind === "from"
                ? `从 ${dialog.label} 新建分支（不切换）`
                : `重命名 ${dialog.row.name}`
          }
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
