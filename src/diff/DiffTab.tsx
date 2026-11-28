// Diff 审阅 · diff 伪标签页容器。
// D1：会话 + 端点切换 + 结构化 hunk；提交视角（Git Graph 打开）仍走 v1 统一 diff。
// D2：挂载精算事件桥，头部显示两侧编译进度（事件带 side，两条进度各走各的键）。
// D3：左右分栏 —— 左源码 hunk、右「修改前 / 修改后」两个 PDF 窗格；
//     精算改为「进审阅即触发」（脏缓冲时暂停，保存后自动开跑）。
// D4：右栏换成词级比对的精确区域 + 页面裁剪图；卡头/高亮可点回跳源码行；
//     打开同步滚动（左栏滚动选改动、右栏翻页选该页首个改动）。
// D5：头部加「暂存此块 / 还原此块」（按选中 hunk 操作，已暂存视角变「取消暂存」），
//     操作结果就地提示；可不可用由 actionModel 判定（未跟踪/AI 会话给出原因）。
// 端点语义按 git：未暂存 = 工作区 vs 暂存区、已暂存 = 暂存区 vs HEAD（与 Rust git_diff_hunks 一致）。
import { useCallback, useEffect, useRef, useState } from "react";
import { bus } from "@/core/bus";
import { jumpToFile } from "@/editor/jump";
import { useBuffersStore } from "@/editor/useBuffers";
import { BusEvents } from "@/ipc/events";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { initReviewBridge, useReviewStore } from "./reviewStore";
import { refineComplete, stageLabel } from "./refineModel";
import { isTexSource, paneStatus } from "./pdfStageModel";
import { hunkIndex, neighborHunkId } from "./hunkModel";
import { sessionHunkActions, type HunkAction } from "./actionModel";
import PdfSidePane from "./PdfSidePane";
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

/** 分栏下限：源码 ≥320 / PDF 区 ≥300（§8「不侵占 App 级布局」） */
const MIN_SOURCE_W = 320;
const MIN_PDF_W = 300;
/** PDF 区占分栏宽度的比例（跨标签页记忆，切来切去不跳变） */
let lastPdfRatio = 0.46;

export default function DiffTab() {
  const payload = useBuffersStore(
    (s) => s.buffers.find((b) => b.kind === "diff")?.diff ?? null,
  );
  const root = useProjectStore((s) => s.root);
  const startSession = useReviewStore((s) => s.startSession);
  const ensureRefined = useReviewStore((s) => s.ensureRefined);
  const refine = useReviewStore((s) => s.refine);
  const session = useReviewStore((s) => (s.activeId ? s.sessions[s.activeId] ?? null : null));
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const progress = useReviewStore((s) => s.progress);
  const refining = useReviewStore((s) => (s.activeId ? !!s.refining[s.activeId] : false));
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
  const [showPdf, setShowPdf] = useState(true);
  const [pdfRatio, setPdfRatio] = useState(lastPdfRatio);
  const [retrying, setRetrying] = useState(false);
  const [dragging, setDragging] = useState(false);

  const splitRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef(false);

  const path = payload?.path ?? null;
  const untracked = !!payload?.untracked;
  const commit = payload?.commit ?? null;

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

  const switchable = !commit && !untracked;
  const meta = session?.meta ?? null;
  // 会话键含端点与路径：切视角后新会话到达前，旧会话不该被当成当前视角的数据渲染
  const fresh = !!session && session.path === payload?.path && session.meta.endpoint === ENDPOINT_OF[view];
  const hunks = fresh && session ? session.hunks : [];
  // 非 TeX 源文件（build/main.log、refs.bib…）没有 PDF 对照可做：synctex 里不会有它，
  // 跑两侧编译只是白等 20–60s，逐 hunk 正查也必然全 miss
  const pdfEligible = isTexSource(path);
  const showPdfLive = showPdf && pdfEligible;

  // D3：进审阅即触发精算。同一个 hunk 指纹只跑一次；脏缓冲时暂停（保存后自动开跑）。
  useEffect(() => {
    if (!fresh || !session || commit) return;
    if (session.hunks.length === 0 || dirty > 0) return;
    void ensureRefined(session.id);
  }, [fresh, session, commit, dirty, ensureRefined]);

  // 默认选中第一处改动：右栏立刻有页可看，不用先点一下才知道 PDF 在哪
  useEffect(() => {
    if (!fresh || !session) return;
    if (selectedHunkId && session.hunks.some((h) => h.id === selectedHunkId)) return;
    if (session.hunks.length > 0) selectHunk(session.hunks[0].id);
  }, [fresh, session, selectedHunkId, selectHunk]);

  // 分栏拖拽：指针事件 + window 监听（与项目内其它 resizer 一致）
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const el = splitRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pdfPx = rect.right - e.clientX;
      const minPdf = MIN_PDF_W / rect.width;
      const maxPdf = 1 - MIN_SOURCE_W / rect.width;
      const next = Math.min(Math.max(pdfPx / rect.width, Math.min(minPdf, maxPdf)), Math.max(minPdf, maxPdf));
      lastPdfRatio = next;
      setPdfRatio(next);
    };
    const onUp = () => {
      if (!dragRef.current) return;
      dragRef.current = false;
      setDragging(false);
      document.body.classList.remove("col-resizing");
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const onRetry = useCallback(async () => {
    if (!session) return;
    setRetrying(true);
    try {
      await refine(session.id);
    } finally {
      setRetrying(false);
    }
  }, [refine, session]);

  /** 当前选中 hunk 在「工作区文件」里的行号：跳转要落在编辑器打开的那份文件上 */
  const onJumpSource = useCallback(() => {
    if (!session || !selectedHunkId) return;
    const hunk = hunks.find((h) => h.id === selectedHunkId);
    if (!hunk) return;
    // 纯删除没有新侧行：落到删除点后一行（git 的 newStart 就是插入点）
    const line = hunk.newRange[1] > 0 ? hunk.newRange[0] : hunk.oldRange[0];
    if (line <= 0) return;
    const root = session.root.replace(/[\\/]+$/, "");
    jumpToFile(`${root}/${hunk.file.replace(/\\/g, "/")}`, line);
  }, [session, hunks, selectedHunkId]);

  const goNeighbor = useCallback(
    (dir: -1 | 1) => {
      const id = neighborHunkId(hunks, selectedHunkId, dir);
      if (id) selectHunk(id);
    },
    [hunks, selectedHunkId, selectHunk],
  );

  /** D5：操作条只作用于当前选中的 hunk（没选中就没有「这一块」可操作） */
  const onHunkAction = useCallback(
    (action: HunkAction) => {
      if (!session || !selectedHunkId) return;
      void (action === "stage" ? stageHunk : restoreHunk)(session.id, selectedHunkId);
    },
    [session, selectedHunkId, stageHunk, restoreHunk],
  );

  /** 右栏翻页 → 左栏选中该页首个改动（设计 §6 同步滚动；关掉开关即不联动） */
  const onPanePage = useCallback(
    (side: DiffSide, page: number) => {
      if (!syncScroll || !session) return;
      const hit = hunks.find((h) => session.anchors[`${h.id}:${side}`]?.page === page);
      if (hit) selectHunk(hit.id);
    },
    [syncScroll, session, hunks, selectHunk],
  );

  if (!payload) return <div className="side-empty">没有可显示的差异内容</div>;

  const selectedHunk = selectedHunkId ? (hunks.find((h) => h.id === selectedHunkId) ?? null) : null;
  const sides: DiffSide[] = ["before", "after"];
  const cardIndex = Math.max(1, hunkIndex(hunks, selectedHunkId) + 1);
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
        {fresh && meta && meta.stage !== "precise" && pdfEligible ? (
          <span className={`diff-stage ${meta.stage}`}>{stageLabel(session)}</span>
        ) : null}
        {!commit && pdfEligible ? (
          <button
            type="button"
            className={`diff-pane-toggle${syncScroll ? " on" : ""}`}
            title={syncScroll ? "关闭左右联动（左栏滚动 / 右栏翻页不再互相选中）" : "打开左右联动"}
            disabled={!showPdf}
            onClick={() => setSyncScroll(!syncScroll)}
          >
            <Icon name="sync" size={13} />
            联动
          </button>
        ) : null}
        {!commit && pdfEligible ? (
          <button
            type="button"
            className={`diff-pane-toggle${showPdf ? " on" : ""}`}
            title={showPdf ? "收起 PDF 对照（只留源码）" : "展开 PDF 对照"}
            onClick={() => setShowPdf((v) => !v)}
          >
            <Icon name="pdf" size={13} />
            PDF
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
          {retrying ? <span className="diff-refine-done">重新编译中…</span> : null}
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
          <div
            className={`diff-split${showPdfLive ? "" : " source-only"}`}
            ref={splitRef}
            style={showPdfLive ? { gridTemplateColumns: `minmax(0, 1fr) 5px ${Math.round(pdfRatio * 1000) / 10}%` } : undefined}
          >
            <SourceDiffView
              session={session}
              selectedHunkId={selectedHunkId}
              onHunkSelect={selectHunk}
              onHunkInView={syncScroll ? selectHunk : undefined}
            />
            {showPdfLive ? (
              <>
                <div
                  className={`diff-split-resizer${dragging ? " dragging" : ""}`}
                  title="拖拽调整源码/PDF 宽度"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    dragRef.current = true;
                    setDragging(true);
                    document.body.classList.add("col-resizing");
                  }}
                />
                <div className="diff-split-pdf">
                  <div className="pdf-compare">
                    {sides.map((side) => (
                      <PdfSidePane
                        key={side}
                        side={side}
                        session={session}
                        hunk={selectedHunk}
                        status={paneStatus({
                          session,
                          side,
                          compiling: refining || !!progress[`${session.id}:${side}`],
                          dirty,
                        })}
                        progress={progress[`${session.id}:${side}`]?.current ?? null}
                        dirty={dirty}
                        onRetry={() => void onRetry()}
                        retrying={retrying}
                        index={cardIndex}
                        total={hunks.length}
                        onPrev={() => goNeighbor(-1)}
                        onNext={() => goNeighbor(1)}
                        onJumpSource={onJumpSource}
                        onPageChange={(page) => onPanePage(side, page)}
                      />
                    ))}
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
