// Git 客户端集成 · G1 → U1：源代码管理侧栏容器。
// U0 起只编排：数据来自 gitRepoStore（状态单源）；U1 接通分节批量、过滤、行内统计与提交抽屉。
// 动作语义与 G1 一致：暂存 / 取消暂存 / 丢弃 / 提交 / 标记已解决 / 中止合并。
import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { initGitRepoBridge, useGitRepoStore } from "./workbench/gitRepoStore";
import GitRepoHeader from "./workbench/GitRepoHeader";
import GitSection, { type GitBatchAction } from "./workbench/GitSection";
import GitFileRow from "./workbench/GitFileRow";
import { changeRowActions } from "./workbench/rowActions.ts";
import GitCommitBox from "./workbench/GitCommitBox";
import ChangeFilterBar from "./workbench/ChangeFilterBar";
import { useChangeFilterStore } from "./workbench/changeFilterStore.ts";
import { filterActive, filterGroups, formatNumstat, numstatFor } from "./workbench/changesModel.ts";
import { useChangeActions } from "./workbench/useChangeActions.ts";
import { currentBranch, hasRemotes, primaryRemote, pushRemote } from "./workbench/remoteActions.ts";
import { openFileHistory } from "./workbench/historyActions.ts";
import type { GitStatusEntry } from "@/types/git";

type GroupKind = "conflicts" | "staged" | "changes" | "untracked";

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
  const identitySlot = useGitRepoStore((s) => s.identity);
  const filter = useChangeFilterStore((s) => s.filter);
  const resetFilter = useChangeFilterStore((s) => s.reset);
  const actions = useChangeActions();
  const [filterOpen, setFilterOpen] = useState(false);
  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [commitError, setCommitError] = useState<string | null>(null);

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

  const refresh = useCallback(() => {
    void useGitRepoStore.getState().reload("status");
    void useGitRepoStore.getState().reload("identity");
    void useGitRepoStore.getState().reload("numstat");
  }, []);

  const commit = useCallback(
    async (message: string, amend: boolean): Promise<boolean> => {
      const res = await actions.commit(message, amend);
      setCommitError(res.ok ? null : (res.error ?? "提交失败"));
      return res.ok;
    },
    [actions],
  );

  /**
   * U4 收尾：Ctrl+Shift+Enter「提交并推送」。
   * 提交成功即返回 true（清空消息），推送失败只写错误条 —— 已提交的事实不能被一条推送错误掩盖。
   * 远程列表可能还没懒加载过，这里按需拉一次再解析目标远程。
   */
  const commitAndPush = useCallback(
    async (message: string, amend: boolean): Promise<boolean> => {
      if (!root) return false;
      const res = await actions.commit(message, amend);
      if (!res.ok) {
        setCommitError(res.error ?? "提交失败");
        return false;
      }
      setCommitError(null);
      const branch = currentBranch();
      if (!branch) {
        setCommitError("已提交，但当前是 detached HEAD，无法推送");
        return true;
      }
      const repo = useGitRepoStore.getState();
      if (!repo.remotes.data) await repo.ensure("remotes");
      if (!hasRemotes()) {
        setCommitError("已提交，但没有配置远程。到「远程」页添加后即可推送");
        return true;
      }
      const remote = primaryRemote();
      const upstream = useGitRepoStore.getState().status.data?.upstream ?? null;
      const out = await pushRemote(root, {
        remote,
        branch,
        publish: !upstream,
        forceWithLease: false,
      });
      if (!out.ok) setCommitError(`已提交，但推送失败：${out.error?.text ?? "未知错误"}`);
      return true;
    },
    [actions, root],
  );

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

  const identity = identitySlot.data;
  const identityReady = !!identity?.name && !!identity?.email;
  const missingIdentity = identity !== null && !identityReady;
  const groups = filterGroups(snapshot, filter);
  const filtered = filterActive(filter);
  const anyVisible = groups.staged.length + groups.changes.length + groups.conflicts.length + groups.untracked.length > 0;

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

  const section = (title: string, rows: GitStatusEntry[], hint: string, kind: GroupKind, batchLabel?: string) => {
    if (rows.length === 0) return null;
    return (
      <GitSection key={kind} title={title} hint={hint} count={rows.length} batch={batchLabel ? batch(kind, batchLabel) : undefined}>
        {rows.map((entry) => (
          <GitFileRow
            key={`${kind}-${entry.path}-${entry.oldPath ?? ""}`}
            entry={entry}
            stat={formatNumstat(numstatFor(numstatSlot.data, entry, kind === "staged"))}
            actions={changeRowActions(actions, entry, kind)}
            onOpen={() => actions.openDiff(entry, kind === "staged")}
            onContextMenu={(e: ReactMouseEvent) => setCtx({ x: e.clientX, y: e.clientY, entry, group: kind })}
          />
        ))}
      </GitSection>
    );
  };

  return (
    <div className="git-pane">
      <GitRepoHeader snapshot={snapshot} version={detect.version} onRefresh={refresh} />

      {snapshot.conflicts.length > 0 && (
        <div className="git-conflict-banner">
          <div>检测到 {snapshot.conflicts.length} 个未解决冲突，提交前请先处理</div>
          <div className="git-conflict-actions">
            <button type="button" className="btn mini-btn" disabled={actions.busy} onClick={() => void actions.resolve(snapshot.conflicts.map((e) => e.path))}>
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
                if (!res.ok) setCommitError(res.error ?? "中止合并失败");
              }}
            >
              中止合并
            </button>
          </div>
        </div>
      )}

      <div className="git-filter-toggle">
        <button
          type="button"
          className="btn mini-btn"
          title={filterOpen ? "收起过滤条" : "展开过滤条"}
          onClick={() => setFilterOpen((v) => !v)}
        >
          <Icon name="search" size={12} /> 过滤{filtered ? " · 已启用" : ""}
        </button>
      </div>
      {filterOpen && <ChangeFilterBar compact />}

      <div className="git-scroll">
        {!anyVisible ? (
          <div className="git-clean">
            {snapshot.clean ? (
              <>
                <div>工作区干净，没有待提交的变更</div>
                <button
                  type="button"
                  className="btn mini-btn"
                  onClick={() => useBuffersStore.getState().openGitGraph()}
                >
                  查看最近提交
                </button>
              </>
            ) : (
              <>
                <div>没有符合当前过滤条件的变更</div>
                {filtered && (
                  <button type="button" className="btn mini-btn" onClick={resetFilter}>清除过滤</button>
                )}
              </>
            )}
          </div>
        ) : (
          <>
            {section("冲突", groups.conflicts, "需要先解决冲突再提交", "conflicts", "全部标记已解决")}
            {section("已暂存", groups.staged, "将随下次提交一起写入", "staged", "全部取消")}
            {section("更改", groups.changes, "尚未暂存的工作区改动", "changes", "全部暂存")}
            {section("未跟踪", groups.untracked, "尚未加入版本控制", "untracked", "全部暂存")}
          </>
        )}
      </div>

      <GitCommitBox
        blocked={snapshot.conflicts.length > 0}
        busy={actions.busy}
        identityReady={identityReady}
        missingIdentity={missingIdentity}
        staged={snapshot.staged}
        numstat={numstatSlot.data}
        unstagedCount={snapshot.changes.length + snapshot.untracked.length}
        error={commitError}
        onCommit={commit}
        onCommitAndPush={commitAndPush}
        onOpenTerminal={actions.openTerminal}
      />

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
