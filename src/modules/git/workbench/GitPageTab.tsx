// Git 工作台 · git-page 伪 buffer 的页面渲染入口。
// changes（U1）：摘要 + 过滤 + 分组 + 批量 + 增删统计 + 构建产物建议 + 干净时空态；
// branches / remotes / stashes（U3）：交给各自页面组件；history 仍为 U4 占位说明。
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { gitApi } from "@/ipc/invoke";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { parseLog } from "../logModel";
import GitSection, { type GitBatchAction } from "./GitSection";
import GitFileRow from "./GitFileRow";
import { changeRowActions } from "./rowActions.ts";
import ChangeFilterBar from "./ChangeFilterBar";
import GitBuildArtifactBar from "./GitBuildArtifactBar";
import { useChangeFilterStore } from "./changeFilterStore.ts";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { changeCounts, changeSummaryText } from "./repoSummary";
import {
  commitSummaryText,
  filterActive,
  filterGroups,
  formatNumstat,
  isBuildArtifact,
  numstatFor,
  stagedNumstatSum,
  type NumstatMaps,
} from "./changesModel.ts";
import { useChangeActions } from "./useChangeActions.ts";
import { gitPageIcon, gitPageLabel } from "./pageModel";
import BranchesPage from "./BranchesPage";
import RemotesPage from "./RemotesPage";
import StashesPage from "./StashesPage";
import type { GitLogEntry, GitPage, GitStatusEntry } from "@/types/git";

type GroupKind = "conflicts" | "staged" | "changes" | "untracked";

const GROUPS: Array<{ kind: GroupKind; title: string; hint: string; batch?: string }> = [
  { kind: "conflicts", title: "冲突", hint: "需要先解决冲突再提交", batch: "全部标记已解决" },
  { kind: "staged", title: "已暂存", hint: "将随下次提交一起写入", batch: "全部取消" },
  { kind: "changes", title: "更改", hint: "尚未暂存的工作区改动", batch: "全部暂存" },
  { kind: "untracked", title: "未跟踪", hint: "尚未加入版本控制", batch: "全部暂存" },
];

export default function GitPageTab({ page }: { page: GitPage }) {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const slot = useGitRepoStore((s) => s.status);
  const numstatSlot = useGitRepoStore((s) => s.numstat);
  const filter = useChangeFilterStore((s) => s.filter);
  const resetFilter = useChangeFilterStore((s) => s.reset);
  const actions = useChangeActions();
  const [recent, setRecent] = useState<GitLogEntry[]>([]);
  const snapshot = slot.data;

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("status");
    void st.ensure("numstat");
  }, [root, detect?.available]);

  // 干净态才拉最近 5 条提交；换项目 / 不再干净时清掉，避免旧仓库提交串页。
  // 只在 changes 页需要（其余页有自己的数据源），避免挂载时白发一次 log IPC。
  useEffect(() => {
    if (page !== "changes" || !root || !detect?.available || !snapshot?.clean) {
      setRecent([]);
      return;
    }
    let cancelled = false;
    void gitApi
      .logPage(root, 0, 5, "head", false)
      .then((raw) => {
        if (!cancelled) setRecent(parseLog(raw.raw).slice(0, 5));
      })
      .catch(() => {
        if (!cancelled) setRecent([]);
      });
    return () => {
      cancelled = true;
    };
  }, [page, root, detect?.available, snapshot?.clean]);

  // U3 页面各自管理数据加载与动作；这里只做分派，避免 GitPageTab 膨胀
  if (page === "branches") return <BranchesPage />;
  if (page === "remotes") return <RemotesPage />;
  if (page === "stashes") return <StashesPage />;

  if (page !== "changes") {
    // history 属 U4（文件历史），保持「未接通」说明而不是假入口
    return (
      <div className="git-page">
        <div className="git-page-head">
          <Icon name={gitPageIcon(page)} />
          <span>{gitPageLabel(page)}</span>
        </div>
        <div className="git-page-empty">
          该页面尚未接通（U4）。当前可用：变更总览、分支、远程、储藏、Git Graph。
        </div>
      </div>
    );
  }

  const counts = changeCounts(snapshot);
  const groups = filterGroups(snapshot ?? { staged: [], changes: [], conflicts: [], untracked: [] }, filter);
  const filtered = filterActive(filter);
  const anyVisible = groups.staged.length + groups.changes.length + groups.conflicts.length + groups.untracked.length > 0;
  const artifacts = (snapshot?.untracked ?? []).filter((e) => isBuildArtifact(e.path)).map((e) => e.path);

  const batchFor = (kind: GroupKind, label: string): GitBatchAction => ({
    label,
    disabled: actions.busy,
    onClick: () => {
      const paths = snapshot?.[kind].map((e) => e.path) ?? [];
      if (kind === "staged") void actions.unstage(paths);
      else if (kind === "conflicts") void actions.resolve(paths);
      else void actions.stage(paths);
    },
  });

  const row = (entry: GitStatusEntry, kind: GroupKind) => (
    <GitFileRow
      key={`${kind}-${entry.path}-${entry.oldPath ?? ""}`}
      entry={entry}
      compact={false}
      stat={formatNumstat(numstatFor(numstatSlot.data as NumstatMaps | null, entry, kind === "staged"))}
      actions={changeRowActions(actions, entry, kind)}
      onOpen={() => actions.openDiff(entry, kind === "staged")}
      onContextMenu={(e: ReactMouseEvent) => {
        // 全宽页沿用文件行 hover 动作；右键不另开菜单，避免与侧栏菜单行为分叉
        e.preventDefault();
      }}
    />
  );

  return (
    <div className="git-page">
      <div className="git-page-head">
        <Icon name={gitPageIcon(page)} />
        <span>{gitPageLabel(page)}</span>
        <span className="git-page-counts">
          {counts.total} 个文件 ·{" "}
          {commitSummaryText(counts.staged, stagedNumstatSum(snapshot?.staged ?? [], numstatSlot.data))}
          {counts.conflicts > 0 ? ` · 冲突 ${counts.conflicts}` : ""}
        </span>
        <button
          type="button"
          className="btn mini-btn"
          title="暂存所有未暂存与未跟踪文件（冲突文件除外）"
          disabled={actions.busy}
          onClick={() =>
            void actions.stage([
              ...(snapshot?.changes ?? []).map((e) => e.path),
              ...(snapshot?.untracked ?? []).map((e) => e.path),
            ])
          }
        >
          全部暂存
        </button>
        <button
          type="button"
          className="btn mini-btn"
          title="打开 Git Graph 提交历史"
          onClick={() => useBuffersStore.getState().openGitGraph()}
        >
          打开 Graph
        </button>
      </div>

      <ChangeFilterBar />

      {slot.error ? (
        <div className="git-page-empty">{slot.error}</div>
      ) : !snapshot ? (
        <div className="side-loading">正在读取仓库状态…</div>
      ) : (
        <div className="git-page-body">
          {artifacts.length > 0 && (
            <GitBuildArtifactBar paths={artifacts} onAppend={actions.appendGitignore} busy={actions.busy} />
          )}
          {!anyVisible ? (
            <div className="git-page-empty">
              {counts.total === 0 ? (
                <>
                  <div>{changeSummaryText(counts)}</div>
                  {recent.length > 0 && (
                    <div className="git-page-recent">
                      <div className="git-page-recent-title">最近提交</div>
                      {recent.map((c) => (
                        <button
                          key={c.oid}
                          type="button"
                          className="git-page-recent-row"
                          title={`${c.oid.slice(0, 7)} · ${c.author}`}
                          onClick={() => useBuffersStore.getState().openGitGraph()}
                        >
                          <span className="git-page-recent-oid">{c.oid.slice(0, 7)}</span>
                          <span>{c.subject}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div>没有符合当前过滤条件的变更</div>
                  {filtered && (
                    <button type="button" className="btn mini-btn" onClick={resetFilter}>
                      清除过滤
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            GROUPS.map((g) => {
              const rows = groups[g.kind];
              if (rows.length === 0) return null;
              return (
                <GitSection
                  key={g.kind}
                  title={g.title}
                  hint={g.hint}
                  count={rows.length}
                  batch={g.batch ? batchFor(g.kind, g.batch) : undefined}
                >
                  {rows.map((entry) => row(entry, g.kind))}
                </GitSection>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
