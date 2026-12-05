// Git 工作台 · V0：单一伪 buffer 外壳（顶栏 / 状态带 / 页面导航 / 页面主体）。
// 页面切换只改 buffer.page，不新建标签；数据仍由 gitRepoStore 单源提供。
import { useEffect, useMemo, useRef, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { gitApi } from "@/ipc/invoke";
import { notify, useProjectStore } from "@/project/useProject";
import { useBuffersStore } from "@/editor/useBuffers";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { switchableBranches } from "../branchModel";
import { formatElapsed, lastFetchLabel, syncAvailability } from "../remoteModel";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import GitBootstrapPane from "./GitBootstrapPane.tsx";
import { classifyRepoState } from "./repoBootstrapModel.ts";
import {
  fetchRemote,
  primaryRemote,
  pullRemote,
  pushRemote,
  readLastFetch,
} from "./remoteActions.ts";
import { openTerminal } from "./branchActions.ts";
import { useNetStore } from "./netStore";
import { changeCounts } from "./repoSummary";
import { GIT_PAGES, gitPageIcon, gitPageLabel } from "./pageModel";
import ChangesPage from "./ChangesPage";
import GraphPage from "./GraphPage";
import BranchesPage from "./BranchesPage";
import RemotesPage from "./RemotesPage";
import StashesPage from "./StashesPage";
import HistoryPage from "./HistoryPage";
import type { GitPage } from "@/types/git";

const PULL_MODE_KEY = "zetla.git.pull.mode";

function readPullMode(): "merge" | "rebase" {
  try {
    return localStorage.getItem(PULL_MODE_KEY) === "rebase" ? "rebase" : "merge";
  } catch {
    return "merge";
  }
}

function writePullMode(mode: "merge" | "rebase"): void {
  try {
    localStorage.setItem(PULL_MODE_KEY, mode);
  } catch {
    // 隐私模式：仅本次会话生效
  }
}

function repoName(root: string | null): string {
  if (!root) return "未打开项目";
  const segs = root.split(/[\\/]/).filter(Boolean);
  return segs[segs.length - 1] ?? root;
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

export default function GitWorkbenchTab({ page }: { page: GitPage }) {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const detecting = useGitRepoStore((s) => s.detecting);
  const statusSlot = useGitRepoStore((s) => s.status);
  const branches = useGitRepoStore((s) => s.branches.data) ?? [];
  const remotes = useGitRepoStore((s) => s.remotes.data) ?? [];
  const preview = useGitRepoStore((s) => s.syncPreview.data);
  const busy = useNetStore((s) => s.busy);
  const netLabel = useNetStore((s) => s.label);
  const netError = useNetStore((s) => s.error);
  const lines = useNetStore((s) => s.lines);
  const startedAt = useNetStore((s) => s.startedAt);
  const elapsed = useElapsed(startedAt, busy);
  const [branchMenu, setBranchMenu] = useState<{ x: number; y: number } | null>(null);
  const [pullMenu, setPullMenu] = useState<{ x: number; y: number } | null>(null);
  const [branchBusy, setBranchBusy] = useState(false);
  const branchBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("status");
    void st.ensure("identity");
    void st.ensure("branches");
    void st.ensure("remotes");
    void st.ensure("syncPreview");
  }, [root, detect?.available]);

  const snapshot = statusSlot.data;
  const counts = changeCounts(snapshot);
  const branch = snapshot?.branch ?? null;
  const upstream = preview?.upstream ?? snapshot?.upstream ?? null;
  const ahead = preview?.ahead ?? snapshot?.ahead ?? 0;
  const behind = preview?.behind ?? snapshot?.behind ?? 0;
  const remote = upstream?.split("/")[0] ?? primaryRemote();
  const availability = useMemo(
    () =>
      syncAvailability({
        detached: snapshot?.detached ?? false,
        upstream,
        dirty: snapshot ? !snapshot.clean : false,
        hasRemote: remotes.length > 0,
        busy,
      }),
    [snapshot, upstream, remotes.length, busy],
  );

  const navMeta =
    page === "changes" && snapshot
      ? `${counts.total} 文件 · 已暂存 ${counts.staged}`
      : page === "remotes"
        ? `${remotes.length} 个远程${upstream ? ` · ${upstream}` : ""}`
        : branch
          ? `${branch}${ahead || behind ? ` · ↑${ahead} ↓${behind}` : ""}`
          : "Git 工作台";

  const go = (next: GitPage) => {
    useBuffersStore.getState().openGitWorkbench(next);
  };

  const checkout = async (name: string) => {
    if (!root || branchBusy) return;
    setBranchBusy(true);
    try {
      const result = await gitApi.checkoutRef(root, name);
      publishGitMutation(root, "checkout", result);
      notify(`已切换到 ${name}`);
    } catch (err) {
      notify(gitErrorText(err), "err");
    } finally {
      setBranchBusy(false);
    }
  };

  const branchActions: CtxAction[] = [
    ...switchableBranches(branches).map<CtxAction>((b) => ({
      label: b.name,
      primary: b.current,
      hint: b.current ? "当前分支" : `切换到 ${b.name}`,
      disabled: branchBusy || b.current,
      onClick: () => void checkout(b.name),
    })),
    {
      label: "管理分支…",
      hint: "打开分支页（新建 / 重命名 / 合并 / 删除）",
      onClick: () => go("branches"),
    },
  ];

  const doFetch = () => {
    if (root) void fetchRemote(root, remote || null, false);
  };
  const doPull = () => {
    if (root) void pullRemote(root, readPullMode());
  };
  const doPush = () => {
    if (!root || !branch) return;
    void pushRemote(root, {
      remote: remote || primaryRemote(),
      branch,
      publish: !upstream,
      forceWithLease: false,
    });
  };

  const bootstrapState = classifyRepoState({
    detect,
    root,
    statusError: statusSlot.error,
    statusErrorKind: statusSlot.errorKind,
    detecting,
  });
  if (bootstrapState !== "ready") {
    return (
      <GitBootstrapPane
        detect={detect}
        root={root}
        statusError={statusSlot.error}
        statusErrorKind={statusSlot.errorKind}
        detecting={detecting}
      />
    );
  }
  if (!root) return <div className="side-empty">未打开项目</div>;

  const PageBody =
    page === "graph"
      ? GraphPage
      : page === "branches"
        ? BranchesPage
        : page === "remotes"
          ? RemotesPage
          : page === "stashes"
            ? StashesPage
            : page === "history"
              ? HistoryPage
              : ChangesPage;

  return (
    <div className="gw">
      <header className="gw-top">
        <span className="gw-repo" title={root}>
          {repoName(root)}
        </span>
        <button
          ref={branchBtnRef}
          type="button"
          className="gw-branch"
          title={branch ? `当前分支：${branch} · 点击切换` : "切换分支"}
          onClick={() => {
            void useGitRepoStore.getState().ensure("branches");
            const r = branchBtnRef.current?.getBoundingClientRect();
            setBranchMenu({ x: r?.left ?? 0, y: (r?.bottom ?? 0) + 2 });
          }}
        >
          <Icon name="branch" size={12} />
          <span>{branch ?? (snapshot?.detached ? "分离 HEAD" : "未检出")}</span>
          {(ahead > 0 || behind > 0) && <span className="gw-mono">↑{ahead} ↓{behind}</span>}
          <Icon name="chev-down" size={11} />
        </button>
        <span className="gw-sync" title="上游与最后 Fetch 时间">
          {upstream ?? "未设置上游"} · {lastFetchLabel(readLastFetch(root, remote || null))}
        </span>
        <div className="gw-top-actions">
          {remotes.length === 0 ? (
            <span
              className="gw-state-chip"
              title="还没有远程仓库。到「远程」页接入后，这里会出现 Fetch / Pull / Push。"
            >
              <Icon name="cloud" size={11} />
              未连接远程
            </span>
          ) : (
            <>
              <button
                type="button"
                className="btn mini-btn"
                title={availability.fetchReason ?? "git fetch"}
                disabled={!availability.fetch}
                onClick={doFetch}
              >
                Fetch
              </button>
              <span className="gw-pull-group">
                <button
                  type="button"
                  className="btn mini-btn gw-pull-main"
                  title={availability.pullReason ?? `git pull ${readPullMode() === "rebase" ? "--rebase" : "--no-rebase"}`}
                  disabled={!availability.pull}
                  onClick={doPull}
                >
                  Pull {behind > 0 && <span className="gw-mono">↓{behind}</span>}
                </button>
                <button
                  type="button"
                  className="btn mini-btn gw-pull-split"
                  title="Pull 策略（merge / rebase）"
                  aria-label="选择 Pull 策略"
                  disabled={!availability.pull}
                  onClick={(e) => {
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setPullMenu({ x: r.left, y: r.bottom + 2 });
                  }}
                >
                  <Icon name="chev-down" size={11} />
                </button>
              </span>
              <button
                type="button"
                className="btn primary mini-btn"
                title={availability.pushReason ?? (upstream ? "git push" : "首次推送会设置 upstream")}
                disabled={!availability.push}
                onClick={doPush}
              >
                {upstream ? "Push" : "发布分支"} {ahead > 0 && <span className="gw-mono">↑{ahead}</span>}
              </button>
            </>
          )}
          <button
            type="button"
            className="gw-icon-btn"
            title="打开内置终端"
            aria-label="打开内置终端"
            onClick={openTerminal}
          >
            <Icon name="terminal" size={13} />
          </button>
          <button
            type="button"
            className="gw-icon-btn"
            title="打开远程页（同步日志与远程配置）"
            aria-label="打开远程页"
            onClick={() => go("remotes")}
          >
            <Icon name="more" size={13} />
          </button>
        </div>
      </header>

      {(snapshot?.conflicts.length ?? 0) > 0 && (
        <div className="gw-band err">
          <Icon name="alert" size={13} />
          合并冲突：{snapshot!.conflicts.length} 个文件未解决
          <div className="gw-band-actions">
            <button type="button" className="gw-band-btn" onClick={openTerminal}>
              打开终端
            </button>
            <button
              type="button"
              className="gw-band-btn"
              disabled={busy}
              onClick={() => go("changes")}
            >
              去解决
            </button>
            <button
              type="button"
              className="gw-band-btn"
              onClick={async () => {
                const ok = await confirm("确定中止当前合并？未提交的合并改动将丢失。", {
                  title: "中止合并",
                  kind: "warning",
                  okLabel: "中止",
                  cancelLabel: "取消",
                });
                if (ok) void gitApi.abortMerge(root).then(
                  (res) => {
                    publishGitMutation(root, "abort", res);
                    notify("已中止当前操作");
                  },
                  (err: unknown) => notify(gitErrorText(err), "err"),
                );
              }}
            >
              中止合并
            </button>
          </div>
        </div>
      )}

      {busy && (
        <div className="gw-band info">
          <span className="gw-spinner" />
          {netLabel ?? "网络操作进行中"}… {formatElapsed(elapsed)}
          <div className="gw-band-actions">
            <button type="button" className="gw-band-btn" onClick={() => go("remotes")}>
              查看日志
            </button>
          </div>
        </div>
      )}
      {!busy && netError && (
        <div className="gw-band err">
          <Icon name="alert" size={13} />
          上次同步失败：{netError.split("\n")[0]}
          <div className="gw-band-actions">
            <button type="button" className="gw-band-btn" onClick={() => go("remotes")}>
              查看日志
            </button>
            <button type="button" className="gw-band-btn" onClick={doFetch}>
              重试 Fetch
            </button>
          </div>
        </div>
      )}
      {busy && lines.length === 0 && netLabel && <span className="gw-sr-only">{netLabel}</span>}

      <div
        className="gw-nav"
        role="tablist"
        aria-label="Git 工作台页面"
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
            return;
          }
          const tabs = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
          );
          const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
          if (idx < 0) return;
          e.preventDefault();
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? tabs.length - 1
                : (idx + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
          const target = tabs[next]!;
          target.focus();
          const nextPage = GIT_PAGES[next];
          if (nextPage) go(nextPage);
        }}
      >
        {GIT_PAGES.map((item) => (
          <button
            key={item}
            id={`gw-tab-${item}`}
            type="button"
            role="tab"
            aria-selected={page === item}
            aria-controls="gw-page-body"
            tabIndex={page === item ? 0 : -1}
            className={`gw-tab${page === item ? " active" : ""}`}
            onClick={() => go(item)}
          >
            <Icon name={gitPageIcon(item)} size={13} />
            {gitPageLabel(item)}
          </button>
        ))}
        <span className="gw-nav-meta">{navMeta}</span>
      </div>

      <div
        id="gw-page-body"
        className="gw-body"
        role="tabpanel"
        aria-labelledby={`gw-tab-${page}`}
      >
        <PageBody />
      </div>

      {branchMenu && (
        <InsertCtxMenu
          x={branchMenu.x}
          y={branchMenu.y}
          actions={branchActions.map((a) => ({
            ...a,
            onClick: () => {
              setBranchMenu(null);
              a.onClick();
            },
          }))}
          onClose={() => setBranchMenu(null)}
        />
      )}

      {pullMenu && (
        <InsertCtxMenu
          x={pullMenu.x}
          y={pullMenu.y}
          onClose={() => setPullMenu(null)}
          actions={[
            {
              label: "Pull（merge）",
              hint: "把远端提交合并进来",
              primary: readPullMode() === "merge",
              disabled: branchBusy,
              onClick: () => {
                writePullMode("merge");
                if (root) void pullRemote(root, "merge");
              },
            },
            {
              label: "Pull（rebase）",
              hint: "把本地提交变基到远端之上",
              primary: readPullMode() === "rebase",
              disabled: branchBusy,
              onClick: () => {
                writePullMode("rebase");
                if (root) void pullRemote(root, "rebase");
              },
            },
          ].map((a) => ({
            ...a,
            onClick: () => {
              setPullMenu(null);
              a.onClick();
            },
          }))}
        />
      )}
    </div>
  );
}
