// Git 工作台 · U0：侧栏仓库头（分支 / ahead-behind / Graph / 变更总览 / 刷新）。
// 由 GitSCMView 传入快照，自身不拉数据（数据单源 = gitRepoStore）。
import { Icon } from "@/ui/Icon";
import { useBuffersStore } from "@/editor/useBuffers";
import type { GitStatusSnapshot } from "@/types/git";

export interface GitRepoHeaderProps {
  snapshot: GitStatusSnapshot;
  /** git --version 原文（tooltip） */
  version: string | null;
  onRefresh: () => void;
}

export default function GitRepoHeader({ snapshot, version, onRefresh }: GitRepoHeaderProps) {
  const ab = snapshot.ahead > 0 || snapshot.behind > 0;
  return (
    <div className="git-head" title={version ?? ""}>
      <Icon name="branch" />
      <span className="git-branch">
        {snapshot.branch ?? (snapshot.detached ? "分离 HEAD" : "未知分支")}
      </span>
      {ab && (
        <span className="git-ab">
          ↑{snapshot.ahead} ↓{snapshot.behind}
        </span>
      )}
      <button
        type="button"
        className="git-graph-open"
        title="打开 Git Graph 提交历史"
        onClick={() => useBuffersStore.getState().openGitGraph()}
      >
        <Icon name="graph" />
        <span>Graph</span>
      </button>
      <button
        type="button"
        className="git-head-btn"
        title="打开变更总览页"
        aria-label="打开变更总览页"
        onClick={() => useBuffersStore.getState().openGitPage("changes")}
      >
        <Icon name="list" />
      </button>
      <button
        type="button"
        className="git-head-btn"
        title="打开分支页"
        aria-label="打开分支页"
        onClick={() => useBuffersStore.getState().openGitPage("branches")}
      >
        <Icon name="branch" />
      </button>
      <button
        type="button"
        className="git-head-btn"
        title="打开远程页（Fetch / Pull / Push）"
        aria-label="打开远程页"
        onClick={() => useBuffersStore.getState().openGitPage("remotes")}
      >
        <Icon name="cloud" />
      </button>
      <button
        type="button"
        className="git-head-btn"
        title="打开储藏页"
        aria-label="打开储藏页"
        onClick={() => useBuffersStore.getState().openGitPage("stashes")}
      >
        <Icon name="archive" />
      </button>
      <button
        type="button"
        className="git-refresh"
        title="刷新状态"
        aria-label="刷新状态"
        onClick={onRefresh}
      >
        <Icon name="refresh" />
      </button>
    </div>
  );
}
