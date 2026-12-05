// Git 客户端集成 · V0/V1：源代码管理侧栏（仓库头 / 变更分组 / 页面导航 / 最近提交 / 快捷提交）。
// 数据单源 = gitRepoStore；提交输入已迁到工作台「更改」页的提交坞，这里只保留入口。
import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { bus } from "@/core/bus";
import { useBuffersStore } from "@/editor/useBuffers";
import { BusEvents } from "@/ipc/events";
import { gitApi } from "@/ipc/invoke";
import { notify, useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { initGitRepoBridge, useGitRepoStore } from "./workbench/gitRepoStore";
import GitSection, { type GitBatchAction, type GitSectionTone } from "./workbench/GitSection";
import GitFileRow from "./workbench/GitFileRow";
import { changeRowActions } from "./workbench/rowActions.ts";
import ChangeFilterBar from "./workbench/ChangeFilterBar";
import { useChangeFilterStore } from "./workbench/changeFilterStore.ts";
import { filterActive, filterGroups, formatNumstat, numstatFor } from "./workbench/changesModel.ts";
import { useChangeActions } from "./workbench/useChangeActions.ts";
import { openFileHistory } from "./workbench/historyActions.ts";
import { selectCommit } from "./workbench/commitActions.ts";
import { relativeTime } from "./workbench/commitActionModel.ts";
import { useGitWorkbenchStore } from "./workbench/gitWorkbenchStore";
import { GIT_PAGES, gitPageIcon, gitPageLabel } from "./workbench/pageModel";
import { baseName } from "./historyModel.ts";
import { parseLog } from "./logModel";
import type { GitLogEntry, GitMutatedPayload, GitPage, GitStatusEntry } from "@/types/git";

type GroupKind = "conflicts" | "staged" | "changes" | "untracked";

/** 侧栏导航：更改页由变更分组本身代表，导航只列其余工作台页面 */
const NAV_PAGES = GIT_PAGES.filter((p) => p !== "changes");

/** 分组状态 LED 语义色 */
const GROUP_TONE: Record<GroupKind, GitSectionTone> = {
  conflicts: "err",
  staged: "ok",
  changes: "warn",
  untracked: "info",
};

const RECENT_LIMIT = 4;

interface CtxState {
  x: number;
  y: number;
  entry: GitStatusEntry;
  group: GroupKind;
}

export default function GitSCMView() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const statusSlot = useGitRepoStore((s) => s.status);
  const numstatSlot = useGitRepoStore((s) => s.numstat);
  const branchRows = useGitRepoStore((s) => s.branchList.data) ?? [];
  const remoteRows = useGitRepoStore((s) => s.remotes.data) ?? [];
  const stashRows = useGitRepoStore((s) => s.stashes.data) ?? [];
  const filter = useChangeFilterStore((s) => s.filter);
  const resetFilter = useChangeFilterStore((s) => s.reset);
  const actions = useChangeActions();
  const buffers = useBuffersStore((s) => s.buffers);
  const activePath = useBuffersStore((s) => s.activePath);

  const [filterOpen, setFilterOpen] = useState(false);
  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [recent, setRecent] = useState<GitLogEntry[]>([]);

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("status");
    void st.ensure("identity");
    void st.ensure("numstat");
  }, [root, detect?.available]);

  // 最近提交：侧栏只取 HEAD 前 4 条；任何 git 动作后重取
  useEffect(() => {
    if (!root || !detect?.available) {
      setRecent([]);
      return;
    }
    let alive = true;
    const load = () => {
      void gitApi
        .logPage(root, 0, RECENT_LIMIT, "head", false)
        .then((raw) => {
          if (alive) setRecent(parseLog(raw.raw));
        })
        .catch(() => {
          if (alive) setRecent([]);
        });
    };
    load();
    const off = bus.on(BusEvents.gitMutated, (raw) => {
      const payload = raw as GitMutatedPayload | undefined;
      if (payload?.root && payload.root !== root) return;
      load();
    });
    return () => {
      alive = false;
      off();
    };
  }, [root, detect?.available]);

  const refresh = useCallback(() => {
    void useGitRepoStore.getState().reload("status");
    void useGitRepoStore.getState().reload("identity");
    void useGitRepoStore.getState().reload("numstat");
  }, []);

  const ctxActions = (state: CtxState): CtxAction[] => {
    const { entry, group } = state;
    const acts: CtxAction[] = [];
    if (group === "staged") {
      acts.push({ label: "查看暂存区差异", primary: true, onClick: () => actions.openDiff(entry, true) });
      acts.push({ label: "取消暂存", onClick: () => void actions.unstage([entry.path]) });
    } else if (group === "conflicts") {
      acts.push({ label: "标记为已解决", primary: true, hint: "git add 该文件", onClick: () => void actions.resolve([entry.path]) });
      acts.push({ label: "查看冲突内容", onClick: () => actions.openDiff(entry, false) });
    } else {
      acts.push({
        label: entry.untracked ? "查看文件内容" : "查看工作区差异",
        primary: true,
        onClick: () => actions.openDiff(entry, false),
      });
      acts.push({ label: "暂存", onClick: () => void actions.stage([entry.path]) });
      acts.push({
        label: entry.untracked ? "丢弃文件" : "丢弃变更",
        className: "danger",
        onClick: () => void actions.discard(entry),
      });
    }
    acts.push({ label: "复制路径", onClick: () => actions.copyPath(entry) });
    // U4：文件历史入口（侧栏行右键；与项目树/标签页入口同一动作）
    if (root) {
      const abs = `${root.replace(/[\\/]+$/, "")}/${entry.path}`;
      acts.push({ label: "查看文件历史", onClick: () => openFileHistory(abs) });
      acts.push({ label: "查看 Git Blame", onClick: () => openFileHistory(abs, "blame") });
    }
    return acts;
  };

  if (!detect) return <div className="side-loading">正在检测 Git…</div>;
  if (!detect.available) {
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{detect.error ?? "未检测到 Git"}</div>
        <button type="button" className="btn" onClick={() => void useGitRepoStore.getState().runDetect(true)}>
          重新检测
        </button>
      </div>
    );
  }
  if (!root) return <div className="side-empty">未打开项目</div>;
  if (statusSlot.error) {
    const notRepo = /not a git repository/i.test(statusSlot.error);
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{notRepo ? "当前项目尚未初始化 Git 仓库" : "读取仓库状态失败"}</div>
        <div title={statusSlot.error}>{statusSlot.error}</div>
        <button type="button" className="btn" onClick={refresh}>重试</button>
      </div>
    );
  }
  const snapshot = statusSlot.data;
  if (!snapshot) return <div className="side-loading">正在读取仓库状态…</div>;

  const groups = filterGroups(snapshot, filter);
  const filtered = filterActive(filter);
  const visibleTotal =
    groups.staged.length + groups.changes.length + groups.conflicts.length + groups.untracked.length;
  const anyVisible = visibleTotal > 0;
  const stagedCount = snapshot.staged.length;
  const conflictCount = snapshot.conflicts.length;
  const unstagedCount = snapshot.changes.length + snapshot.untracked.length;
  const dirty = stagedCount + conflictCount + unstagedCount > 0;
  const ab = snapshot.ahead > 0 || snapshot.behind > 0;
  const branchLabel = snapshot.branch ?? (snapshot.detached ? "分离 HEAD" : "未检出");
  const active = buffers.find((b) => b.path === activePath);
  const activePage: GitPage | null =
    active?.kind === "git-workbench" ? (active.page ?? "changes") : null;

  const openPage = (page: GitPage) => useBuffersStore.getState().openGitWorkbench(page);

  const navMeta = (page: GitPage): string => {
    switch (page) {
      case "branches": {
        if (branchRows.length === 0) return "";
        const locals = branchRows.filter((b) => !b.remote).length;
        const remotes = branchRows.length - locals;
        return remotes > 0 ? `${locals} 本地 · ${remotes} 远程` : `${locals} 本地`;
      }
      case "remotes":
        return remoteRows.length > 0 ? String(remoteRows.length) : "";
      case "stashes":
        return stashRows.length > 0 ? String(stashRows.length) : "";
      case "history":
        return "文件级";
      case "graph":
      case "changes":
        return "";
    }
  };

  const quickCommit = () => {
    openPage("changes");
    useGitWorkbenchStore.getState().requestCommitFocus();
  };

  const openRecent = (entry: GitLogEntry) => {
    openPage("graph");
    selectCommit(entry.oid, entry.parents, entry.subject);
  };

  const batch = (kind: GroupKind, label: string): GitBatchAction => ({
    label,
    disabled: actions.busy,
    onClick: () => {
      const paths = snapshot[kind].map((e) => e.path);
      if (kind === "staged") void actions.unstage(paths);
      else if (kind === "conflicts") void actions.resolve(paths);
      else void actions.stage(paths);
    },
  });

  const section = (
    title: string,
    rows: GitStatusEntry[],
    hint: string,
    kind: GroupKind,
    batchLabel?: string,
  ) => {
    if (rows.length === 0) return null;
    return (
      <GitSection
        key={kind}
        title={title}
        hint={hint}
        count={rows.length}
        tone={GROUP_TONE[kind]}
        batch={batchLabel ? batch(kind, batchLabel) : undefined}
      >
        {rows.map((entry) => (
          <GitFileRow
            key={`${kind}-${entry.path}-${entry.oldPath ?? ""}`}
            entry={entry}
            stat={formatNumstat(numstatFor(numstatSlot.data, entry, kind === "staged"))}
            actions={changeRowActions(actions, entry, kind)}
            onOpen={() => actions.openDiff(entry, kind === "staged")}
            onContextMenu={(e: ReactMouseEvent) =>
              setCtx({ x: e.clientX, y: e.clientY, entry, group: kind })
            }
          />
        ))}
      </GitSection>
    );
  };

  return (
    <div className="git-pane">
      <header className="git-sb-head">
        <div className="git-sb-repo-row">
          <span className="git-sb-mark" aria-hidden="true">
            <Icon name="commit" size={13} />
          </span>
          <span className="git-sb-repo" title={root}>
            {baseName(root)}
          </span>
          <div className="git-sb-head-acts">
            <button
              type="button"
              className="git-sb-icon-btn"
              title="打开 Git 工作台"
              aria-label="打开 Git 工作台"
              onClick={() => openPage("changes")}
            >
              <Icon name="layout" size={13} />
            </button>
            <button
              type="button"
              className="git-sb-icon-btn"
              title="刷新仓库状态"
              aria-label="刷新仓库状态"
              onClick={refresh}
            >
              <Icon name="refresh" size={13} />
            </button>
          </div>
        </div>
        <div className="git-sb-branch-row">
          <button
            type="button"
            className="git-sb-branch"
            title="打开分支页（切换 / 新建 / 删除）"
            onClick={() => openPage("branches")}
          >
            <Icon name="branch" size={11} />
            <span className="git-sb-branch-name">{branchLabel}</span>
          </button>
          {ab && (
            <span
              className="git-sb-ab"
              title={`领先上游 ${snapshot.ahead} · 落后上游 ${snapshot.behind}`}
            >
              {snapshot.ahead > 0 && <span className="ab-ahead">↑{snapshot.ahead}</span>}
              {snapshot.behind > 0 && <span className="ab-behind">↓{snapshot.behind}</span>}
            </span>
          )}
          <span
            className={`git-sb-upstream${snapshot.upstream ? "" : " is-none"}`}
            title={snapshot.upstream ?? "尚未设置上游分支"}
          >
            {snapshot.upstream ?? "未设置上游"}
          </span>
        </div>
      </header>

      {conflictCount > 0 && (
        <div className="git-conflict-banner" role="alert">
          <div className="git-conflict-head">
            <Icon name="alert" size={13} />
            <span>合并冲突 · {conflictCount} 个文件未解决</span>
          </div>
          <div className="git-conflict-actions">
            <button
              type="button"
              className="btn mini-btn"
              disabled={actions.busy}
              onClick={() => void actions.resolve(snapshot.conflicts.map((e) => e.path))}
            >
              全部标记已解决
            </button>
            <button
              type="button"
              className="btn mini-btn"
              disabled={actions.busy}
              onClick={async () => {
                const ok = await confirm("确定中止当前合并？未提交的合并改动将丢失。", {
                  title: "中止合并",
                  kind: "warning",
                  okLabel: "中止",
                  cancelLabel: "取消",
                });
                if (!ok) return;
                const res = await actions.abortMerge();
                if (!res.ok) notify(res.error ?? "中止合并失败", "err");
              }}
            >
              中止合并
            </button>
          </div>
        </div>
      )}

      <div className="git-scroll">
        <div className={`git-sb-filter${filtered ? " is-active" : ""}`}>
          <button
            type="button"
            className={`git-sb-filter-btn${filterOpen ? " is-open" : ""}`}
            title={filterOpen ? "收起过滤条" : "展开过滤条"}
            aria-expanded={filterOpen}
            onClick={() => setFilterOpen((v) => !v)}
          >
            <Icon name="search" size={12} />
            <span className="git-sb-filter-label">
              {filtered ? (
                <>
                  已筛选 · <span className="git-sb-filter-count">{visibleTotal}</span> 项
                </>
              ) : (
                "筛选变更"
              )}
            </span>
            <Icon name="chev-down" size={11} className="git-sb-filter-chev" />
          </button>
          {filtered && (
            <button
              type="button"
              className="git-sb-filter-x"
              title="清除筛选"
              aria-label="清除筛选"
              onClick={resetFilter}
            >
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
        {filterOpen && <ChangeFilterBar compact autoFocusSearch />}

        {!anyVisible ? (
          dirty ? (
            <div className="git-sb-empty is-filtered">
              <span className="git-sb-empty-seal" aria-hidden="true">
                <Icon name="search" size={13} />
              </span>
              <div className="git-sb-empty-title">没有匹配的变更</div>
              <div className="git-sb-empty-sub">当前筛选条件下没有变更文件</div>
              <button type="button" className="git-sb-link" onClick={resetFilter}>
                清除筛选 <span className="git-sb-link-arrow">→</span>
              </button>
            </div>
          ) : (
            <div className="git-sb-empty">
              <span className="git-sb-empty-seal" aria-hidden="true">
                <Icon name="check" size={13} />
              </span>
              <div className="git-sb-empty-title">工作区干净</div>
              <div className="git-sb-empty-sub">没有待提交的变更</div>
              <button type="button" className="git-sb-link" onClick={() => openPage("graph")}>
                查看图谱 <span className="git-sb-link-arrow">→</span>
              </button>
            </div>
          )
        ) : (
          <div className="git-sb-groups">
            {section("冲突", groups.conflicts, "需要先解决冲突再提交", "conflicts", "全部标记已解决")}
            {section("已暂存", groups.staged, "将随下次提交一起写入", "staged", "全部取消暂存")}
            {section("更改", groups.changes, "尚未暂存的工作区改动", "changes", "全部暂存")}
            {section("未跟踪", groups.untracked, "尚未加入版本控制", "untracked", "全部暂存")}
          </div>
        )}

        <nav className="git-sb-nav" aria-label="Git 页面导航">
          <div className="git-sb-label">导航</div>
          {NAV_PAGES.map((page) => {
            const meta = navMeta(page);
            return (
              <button
                key={page}
                type="button"
                className={`git-sb-nav-row${activePage === page ? " active" : ""}`}
                aria-current={activePage === page ? "page" : undefined}
                title={`打开${gitPageLabel(page)}页`}
                onClick={() => openPage(page)}
              >
                <Icon name={gitPageIcon(page)} size={13} />
                <span className="git-sb-nav-label">{gitPageLabel(page)}</span>
                {meta && <span className="git-sb-nav-meta">{meta}</span>}
              </button>
            );
          })}
        </nav>

        <section className="git-sb-recent" aria-label="最近提交">
          <div className="git-sb-label">最近提交</div>
          {recent.length === 0 ? (
            <div className="git-sb-recent-empty">暂无提交记录</div>
          ) : (
            <div className="git-sb-commit-list">
              {recent.map((entry) => (
                <button
                  key={entry.oid}
                  type="button"
                  className="git-sb-recent-row"
                  title={`${entry.oid}\n${entry.subject}`}
                  onClick={() => openRecent(entry)}
                >
                  <span className="git-sb-recent-oid">{entry.oid.slice(0, 7)}</span>
                  <span className="git-sb-recent-msg">{entry.subject}</span>
                  <span className="git-sb-recent-time">{relativeTime(entry.timestamp)}</span>
                </button>
              ))}
            </div>
          )}
          {recent.length > 0 && (
            <button type="button" className="git-sb-link" onClick={() => openPage("graph")}>
              查看完整图谱 <span className="git-sb-link-arrow">→</span>
            </button>
          )}
        </section>
      </div>

      {dirty && (
        <div className="git-sb-foot">
          {conflictCount > 0 ? (
            <button
              type="button"
              className="btn git-sb-commit is-warn"
              title="打开更改页处理冲突文件"
              onClick={() => openPage("changes")}
            >
              处理合并冲突（{conflictCount}）
            </button>
          ) : stagedCount > 0 ? (
            <button
              type="button"
              className="btn primary git-sb-commit"
              title="打开更改页并聚焦提交坞"
              onClick={quickCommit}
            >
              提交已暂存
              <span className="git-sb-commit-count">{stagedCount}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn git-sb-commit"
              title="打开更改页，先暂存要提交的文件"
              onClick={() => openPage("changes")}
            >
              去暂存变更（{unstagedCount}）
            </button>
          )}
          {conflictCount === 0 && stagedCount > 0 && unstagedCount > 0 && (
            <span className="git-sb-foot-hint">另有 {unstagedCount} 项未暂存</span>
          )}
        </div>
      )}

      {ctx && (
        <InsertCtxMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          actions={ctxActions(ctx).map((a) => ({
            ...a,
            onClick: () => {
              setCtx(null);
              a.onClick();
            },
          }))}
        />
      )}
    </div>
  );
}
