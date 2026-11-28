// Diff 审阅 · diff 伪标签页容器。
// D1：改为「会话 + 端点切换 + 结构化 hunk」；提交视角（Git Graph 打开）仍走 v1 统一 diff。
// 端点语义按 git：未暂存 = 工作区 vs 暂存区、已暂存 = 暂存区 vs HEAD（与 Rust git_diff_hunks 一致）。
import { useEffect, useState } from "react";
import { bus } from "@/core/bus";
import { useBuffersStore } from "@/editor/useBuffers";
import { BusEvents } from "@/ipc/events";
import { useProjectStore } from "@/project/useProject";
import { useReviewStore } from "./reviewStore";
import SourceDiffView from "./SourceDiffView";
import UnifiedDiffView from "./UnifiedDiffView";
import type { DiffEndpoint, DiffStage } from "@/types/diff";

type View = "worktree" | "index";

const ENDPOINT_OF: Record<View, DiffEndpoint> = {
  worktree: "worktree-vs-head",
  index: "index-vs-head",
};

const STAGE_LABEL: Record<DiffStage, string> = {
  coarse: "粗结果",
  refining: "精算中",
  precise: "精确",
};

export default function DiffTab() {
  const payload = useBuffersStore(
    (s) => s.buffers.find((b) => b.kind === "diff")?.diff ?? null,
  );
  const root = useProjectStore((s) => s.root);
  const startSession = useReviewStore((s) => s.startSession);
  const session = useReviewStore((s) => (s.activeId ? s.sessions[s.activeId] ?? null : null));
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);

  const [view, setView] = useState<View>(payload?.staged ? "index" : "worktree");
  const [busy, setBusy] = useState(true);
  /** 改盘代次：SCM 暂存/丢弃后只发总线事件，不重开标签，靠它触发重拉 */
  const [revision, setRevision] = useState(0);

  const path = payload?.path ?? null;
  const untracked = !!payload?.untracked;
  const commit = payload?.commit ?? null;

  useEffect(() => bus.on(BusEvents.gitMutated, () => setRevision((n) => n + 1)), []);

  // 换文件（或 SCM 侧改了暂存态）时把视角拉回该条目默认值，并清掉旧选中
  useEffect(() => {
    setView(payload?.staged ? "index" : "worktree");
    selectHunk(null);
  }, [path, payload?.staged, selectHunk]);

  /** 切视角 = 换会话：同时清选中，避免旧 hunk 选中态落到新端点数据上 */
  const pickView = (next: View) => {
    if (next === view) return;
    selectHunk(null);
    setView(next);
  };

  // 粗结果：进页面即触发，不设「精算」按钮；失败保留会话里的 error，允许重试（切视角即重拉）
  useEffect(() => {
    if (!root || !path || commit) return;
    let alive = true;
    setBusy(true);
    void startSession({
      root,
      path,
      endpoint: ENDPOINT_OF[view],
      untracked,
    }).then(() => {
      if (alive) setBusy(false);
    });
    return () => {
      alive = false;
    };
  }, [root, path, untracked, commit, view, revision, startSession]);

  if (!payload) return <div className="side-empty">没有可显示的差异内容</div>;

  const switchable = !commit && !untracked;
  const meta = session?.meta ?? null;
  // 会话键含端点与路径：切视角后新会话到达前，旧会话不该被当成当前视角的数据渲染
  const fresh = !!session && session.path === payload.path && session.meta.endpoint === ENDPOINT_OF[view];

  return (
    <div className="diff-pane">
      <div className="diff-pane-head">
        <span className="diff-pane-path" title={payload.path}>
          {payload.path}
        </span>
        <span className="diff-pane-view">
          {commit ? (
            `提交 ${commit.slice(0, 7)}`
          ) : switchable ? (
            <>
              <button
                type="button"
                className={view === "worktree" ? "active" : ""}
                disabled={busy}
                title="查看工作区与暂存区的差异"
                onClick={() => pickView("worktree")}
              >
                未暂存
              </button>
              <button
                type="button"
                className={view === "index" ? "active" : ""}
                disabled={busy}
                title="查看暂存区与 HEAD 的差异"
                onClick={() => pickView("index")}
              >
                已暂存
              </button>
            </>
          ) : untracked ? (
            "未跟踪文件"
          ) : (
            "已暂存"
          )}
        </span>
        {fresh && meta ? (
          <span className="diff-pane-meta" title={`对比：${meta.baseLabel} → ${meta.targetLabel}`}>
            {meta.baseLabel} → {meta.targetLabel}
          </span>
        ) : null}
        {fresh && meta && meta.stage !== "precise" ? (
          <span className={`diff-stage ${meta.stage}`}>{STAGE_LABEL[meta.stage]}</span>
        ) : null}
      </div>

      {commit ? (
        <UnifiedDiffView path={payload.path} text={payload.text} />
      ) : !root ? (
        <div className="diff-pane-empty">当前没有打开的项目</div>
      ) : !fresh || (busy && (session?.hunks.length ?? 0) === 0) ? (
        <div className="diff-pane-empty">{busy ? "正在读取差异…" : "没有可显示的差异内容"}</div>
      ) : session.hunks.length === 0 ? (
        <div className={`diff-pane-empty${session.error ? " err" : ""}`}>
          {session.error ?? "此文件在当前视角没有差异"}
        </div>
      ) : (
        <>
          {session.error ? <div className="diff-pane-warn">{session.error}</div> : null}
          <SourceDiffView session={session} selectedHunkId={selectedHunkId} onHunkSelect={selectHunk} />
        </>
      )}
    </div>
  );
}
