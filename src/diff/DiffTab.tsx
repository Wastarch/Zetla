// Diff 审阅 · diff 伪标签页容器。
// D1：会话 + 端点切换 + 结构化 hunk；提交视角（Git Graph 打开）仍走 v1 统一 diff。
// D2：挂载精算事件桥，头部显示两侧编译进度（事件带 side，两条进度各走各的键）。
// D3/D4：排版对照已移到右侧 PDF 预览面板（diff 流）显示；本标签只保留源码 hunk。
//     精算仍在「进审阅即触发」时跑（脏缓冲暂停，保存后自动开跑），供右侧预览消费。
// D5：头部加「暂存此块 / 还原此块」（按选中 hunk 操作，已暂存视角变「取消暂存」），
//     操作结果就地提示；可不可用由 actionModel 判定（未跟踪/AI 会话给出原因）。
// 端点语义按 git：未暂存 = 工作区 vs 暂存区、已暂存 = 暂存区 vs HEAD（与 Rust git_diff_hunks 一致）。
import { useCallback, useEffect, useState } from "react";
import { bus } from "@/core/bus";
import { useBuffersStore } from "@/editor/useBuffers";
import { BusEvents } from "@/ipc/events";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { initReviewBridge, useReviewStore } from "./reviewStore";
import {
  COMMIT_DIFF_ENDPOINT,
  commitDiffLabels,
  isCommitDiffEndpoint,
} from "./commitDiffModel";
import { refineComplete, stageLabel } from "./refineModel";
import { isTexSource } from "./pdfStageModel";
import { sessionHunkActions, type HunkAction } from "./actionModel";
import SourceDiffView from "./SourceDiffView";
import UnifiedDiffView from "./UnifiedDiffView";
import type { DiffEndpoint, DiffSide } from "@/types/diff";

type View = "worktree" | "index";

const ENDPOINT_OF: Record<View, DiffEndpoint> = {
  worktree: "worktree-vs-head",
  index: "index-vs-head",
};

/** 精算两侧的显示名（进度条与徽章共用） */
const SIDE_LABEL: Record<DiffSide, string> = {
  before: "修改前",
  after: "修改后",
};

export default function DiffTab() {
  const payload = useBuffersStore(
    (s) => s.buffers.find((b) => b.kind === "diff")?.diff ?? null,
  );
  const root = useProjectStore((s) => s.root);
  const startSession = useReviewStore((s) => s.startSession);
  const ensureRefined = useReviewStore((s) => s.ensureRefined);
  const session = useReviewStore((s) => (s.activeId ? s.sessions[s.activeId] ?? null : null));
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const progress = useReviewStore((s) => s.progress);
  const refining = useReviewStore((s) => (s.activeId ? !!s.refining[s.activeId] : false));
  // 源码滚动 → 选中 hunk → 右侧预览差异流定位（PDF 对照已移到预览面板）
  const syncScroll = useReviewStore((s) => s.syncScroll);
  const setSyncScroll = useReviewStore((s) => s.setSyncScroll);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => (s.activeId ? !!s.actionBusy[s.activeId] : false));
  const notice = useReviewStore((s) => (s.activeId ? s.actionNotice[s.activeId] ?? null : null));
  // 未保存缓冲数：精算取的是工作区快照，脏时先等用户保存（设计 §5 保存门控）
  const dirty = useBuffersStore((s) => s.dirtyCount());

  const [view, setView] = useState<View>(payload?.staged ? "index" : "worktree");
  const [busy, setBusy] = useState(true);
  /** 改盘代次：SCM 暂存/丢弃后只发总线事件，不重开标签，靠它触发重拉 */
  const [revision, setRevision] = useState(0);

  const path = payload?.path ?? null;
  const untracked = !!payload?.untracked;
  const commit = payload?.commit ?? null;
  // U2b：带 sessionId + commit-vs-parent 的载荷走新审阅链路（两侧 PDF 对照），
  // 只有 commit 字段的仍是 U2 的 v1 统一源码 diff，不能混为一谈。
  const commitSession = !!payload?.sessionId && isCommitDiffEndpoint(payload.endpoint);
  const endpoint: DiffEndpoint = commitSession ? COMMIT_DIFF_ENDPOINT : ENDPOINT_OF[view];
  const commitLabels = commitSession
    ? commitDiffLabels(payload?.baseOid, payload?.targetOid)
    : null;

  useEffect(() => bus.on(BusEvents.gitMutated, () => setRevision((n) => n + 1)), []);

  // D2：精算事件桥全局只挂一次（监听器只写 store，不需要随标签卸载）
  useEffect(() => initReviewBridge(), []);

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
    if (!root || !path || (commit && !commitSession)) return;
    let alive = true;
    setBusy(true);
    void startSession({
      root,
      path,
      endpoint,
      untracked,
      baseOid: payload?.baseOid,
      targetOid: payload?.targetOid,
    }).then(() => {
      if (alive) setBusy(false);
    });
    return () => {
      alive = false;
    };
  }, [
    root,
    path,
    untracked,
    commit,
    commitSession,
    endpoint,
    payload?.baseOid,
    payload?.targetOid,
    revision,
    startSession,
  ]);

  const switchable = !commit && !untracked;
  const meta = session?.meta ?? null;
  // 会话键含端点与路径：切视角后新会话到达前，旧会话不该被当成当前视角的数据渲染
  const fresh = !!session && session.path === payload?.path && session.meta.endpoint === endpoint;
  // 非 TeX 源文件（build/main.log、refs.bib…）没有 PDF 对照可做：synctex 里不会有它，
  // 跑两侧编译只是白等 20–60s，逐 hunk 正查也必然全 miss
  const pdfEligible = isTexSource(path);

  // D3：进审阅即触发精算。同一个 hunk 指纹只跑一次；脏缓冲时暂停（保存后自动开跑）。
  useEffect(() => {
    if (!fresh || !session || (commit && !commitSession)) return;
    // 提交对照两侧都来自 Git 对象库，工作区脏缓冲不影响 PDF，不该挡住历史审阅
    if (session.hunks.length === 0 || (dirty > 0 && !commitSession)) return;
    void ensureRefined(session.id);
  }, [fresh, session, commit, commitSession, dirty, ensureRefined]);

  // 默认选中第一处改动：右侧预览的差异流立刻有卡可看，不用先点一下
  useEffect(() => {
    if (!fresh || !session) return;
    if (selectedHunkId && session.hunks.some((h) => h.id === selectedHunkId)) return;
    if (session.hunks.length > 0) selectHunk(session.hunks[0].id);
  }, [fresh, session, selectedHunkId, selectHunk]);

  /** D5：操作条只作用于当前选中的 hunk（没选中就没有「这一块」可操作） */
  const onHunkAction = useCallback(
    (action: HunkAction) => {
      if (!session || !selectedHunkId) return;
      void (action === "stage" ? stageHunk : restoreHunk)(session.id, selectedHunkId);
    },
    [session, selectedHunkId, stageHunk, restoreHunk],
  );

  if (!payload) return <div className="side-empty">没有可显示的差异内容</div>;

  const sides: DiffSide[] = ["before", "after"];
  const actions = fresh && session && !commit ? sessionHunkActions(session) : null;
  const actionDisabled = !selectedHunkId || acting || busy;

  return (
    <div className="diff-pane">
      <div className="diff-pane-head">
        <span className="diff-pane-path" title={payload.path}>
          {payload.path}
        </span>
        <span className="diff-pane-view">
          {commit ? (
            commitLabels
              ? `${commitLabels.baseLabel} → ${commitLabels.targetLabel}`
              : `提交 ${commit.slice(0, 7)}`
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
        {fresh && meta && meta.stage !== "precise" && pdfEligible ? (
          <span className={`diff-stage ${meta.stage}`}>{stageLabel(session)}</span>
        ) : null}
        {!commit && pdfEligible ? (
          <button
            type="button"
            className={`diff-pane-toggle${syncScroll ? " on" : ""}`}
            title={syncScroll ? "关闭滚动联动（源码滚动不再定位右侧预览的改动）" : "打开滚动联动"}
            onClick={() => setSyncScroll(!syncScroll)}
          >
            <Icon name="sync" size={13} />
            联动
          </button>
        ) : null}
        {actions ? (
          <span className="diff-hunk-actions" title={actions.reason ?? undefined}>
            <button
              type="button"
              className="diff-pane-toggle"
              disabled={!actions.stage || actionDisabled}
              title={actions.stage ? "只把这一处改动写进暂存区（其它改动留在工作区）" : actions.reason ?? ""}
              onClick={() => onHunkAction("stage")}
            >
              <Icon name="check" size={12} />
              暂存此块
            </button>
            <button
              type="button"
              className="diff-pane-toggle danger"
              disabled={!actions.restore || actionDisabled}
              title={
                actions.restore
                  ? `${actions.restoreHint}（只影响这一处，其它改动保留）`
                  : actions.reason ?? ""
              }
              onClick={() => onHunkAction("restore")}
            >
              <Icon name="x" size={12} />
              {session?.meta.endpoint === "index-vs-head" ? "取消暂存" : "还原此块"}
            </button>
            {acting ? <span className="diff-hunk-acting">处理中…</span> : null}
          </span>
        ) : null}
        {!commit && !pdfEligible ? (
          <span className="diff-pane-meta" title="Synctex 索引里只有 TeX 真正读入的源文件，这个文件做不了 PDF 对照">
            非 TeX 源文件 · 无 PDF 对照
          </span>
        ) : null}
      </div>

      {notice ? (
        <div className={`diff-action-note${notice.ok ? " ok" : " err"}`} title={notice.text}>
          {notice.text}
        </div>
      ) : null}

      {fresh && session && pdfEligible && (refining || meta?.stage === "refining") ? (
        <div className="diff-refine-bar" title="两侧 PDF 独立编译；事件按侧区分，互不取消">
          <span className="diff-refine-title">精算</span>
          {sides.map((side) => {
            const p = progress[`${session.id}:${side}`];
            const done = session.compiled[side];
            return (
              <span key={side} className={`diff-refine-side${done ? " done" : ""}`}>
                {done ? "✓" : "·"} {SIDE_LABEL[side]}
                {done ? "" : p?.current ? ` · ${p.current}` : " · 等待"}
              </span>
            );
          })}
          {refineComplete(session) ? <span className="diff-refine-done">两侧已编译</span> : null}
        </div>
      ) : null}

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
          {session.error && !session.sideErrors.before && !session.sideErrors.after ? (
            <div className="diff-pane-warn">{session.error}</div>
          ) : null}
          {pdfEligible && session.preciseError ? (
            <div className="diff-pane-warn">词级比对未完成：{session.preciseError}</div>
          ) : null}
          <div className="diff-split">
            <SourceDiffView
              session={session}
              selectedHunkId={selectedHunkId}
              onHunkSelect={selectHunk}
              onHunkInView={syncScroll ? selectHunk : undefined}
            />
          </div>
        </>
      )}
    </div>
  );
}
