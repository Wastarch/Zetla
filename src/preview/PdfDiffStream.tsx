// Preview 差异审阅：工具条 + 直接嵌在 PDF 页原位置的 before/after 对照卡。
// 不再有独立的「差异流」视图，也不再有 PDF / 差异切换：差异会话可用时，卡片按
// region.after/before 的 PDF pt 坐标挂到对应页上，像 Papilot 那样长在原文里。
// 卡片共用 DiffCard；MuPDF SVG/PNG 裁图、词级数据与会话语义全部沿用。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { jumpToFile } from "@/editor/jump";
import { Icon } from "@/ui/Icon";
import { neighborHunkId } from "@/diff/hunkModel";
import { sessionHunkActions, type HunkAction } from "@/diff/actionModel";
import { commentKey, useReviewStore } from "@/diff/reviewStore";
import {
  groupInlineDiffs,
  inlineDiffItems,
  visibleHunks,
  type DiffStreamBlock,
} from "./diffStreamModel";
import DiffCard from "./DiffCard";
import type { ReviewSession } from "@/types/diff";

export interface PdfDiffToolbarProps {
  session: ReviewSession;
  /** 省略时不显示工具条里的缩放段（PDF 外壳已有自己的缩放控件） */
  zoom?: number;
  onZoomBy?: (dir: -1 | 1) => void;
}

/** 差异导航与决策，嵌在 PdfPreview 统一的 .pv-tools 里。 */
export function PdfDiffToolbar({ session, zoom, onZoomBy }: PdfDiffToolbarProps) {
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => !!s.actionBusy[session.id]);
  const notice = useReviewStore((s) => s.actionNotice[session.id] ?? null);

  const hunks = useMemo(() => visibleHunks(session), [session]);
  const index = Math.max(1, hunks.findIndex((h) => h.id === selectedHunkId) + 1);
  const actions = sessionHunkActions(session);

  const goNeighbor = useCallback(
    (dir: -1 | 1) => {
      const id = neighborHunkId(hunks, selectedHunkId, dir);
      if (id) selectHunk(id);
    },
    [hunks, selectedHunkId, selectHunk],
  );

  const onHunkAction = useCallback(
    (action: HunkAction) => {
      if (!selectedHunkId || acting) return;
      void (action === "stage" ? stageHunk : restoreHunk)(session.id, selectedHunkId);
    },
    [session.id, selectedHunkId, acting, stageHunk, restoreHunk],
  );

  return (
    <>
      <button
        type="button"
        className="ibtn"
        title="上一处改动"
        disabled={index <= 1}
        onClick={() => goNeighbor(-1)}
      >
        <Icon name="chev" style={{ transform: "rotate(180deg)" }} />
      </button>
      <span className="pv-diff-pos">修改 {index} / {hunks.length}</span>
      <button
        type="button"
        className="ibtn"
        title="下一处改动"
        disabled={index >= hunks.length}
        onClick={() => goNeighbor(1)}
      >
        <Icon name="chev" />
      </button>
      <div className="sep" />
      <button
        type="button"
        className="ibtn diff-stage-accept"
        title={actions.stage ? "把这一处改动写进暂存区（其它改动留在工作区）" : actions.reason ?? ""}
        disabled={!actions.stage || acting || !selectedHunkId}
        onClick={() => onHunkAction("stage")}
      >
        <Icon name="check" size={13} />
      </button>
      <button
        type="button"
        className="ibtn diff-stage-restore"
        title={actions.restore ? actions.restoreHint : actions.reason ?? ""}
        disabled={!actions.restore || acting || !selectedHunkId}
        onClick={() => onHunkAction("restore")}
      >
        <Icon name="x" size={13} />
      </button>
      {acting ? <span className="pv-diff-acting">处理中…</span> : null}
      {notice ? <span className={`pv-diff-note${notice.ok ? " ok" : " err"}`} title={notice.text}>{notice.text}</span> : null}
      {zoom != null && onZoomBy ? (
        <>
          <div className="spacer" />
          <button type="button" className="ibtn" title="缩小" disabled={zoom <= 0.6} onClick={() => onZoomBy(-1)}>
            <Icon name="zoom-out" />
          </button>
          <span className="pv-diff-zoom">{Math.round(zoom * 100)}%</span>
          <button type="button" className="ibtn" title="放大" disabled={zoom >= 1.8} onClick={() => onZoomBy(1)}>
            <Icon name="zoom-in" />
          </button>
        </>
      ) : null}
    </>
  );
}

export interface InlineDiffOverlayProps {
  session: ReviewSession;
  /** 当前页码（1-based），只渲染这一页的改动 */
  pageNo: number;
  /** 页面基准宽度（PDF pt，scale=1） */
  pageW: number;
  /** 当前缩放，和 PdfPageView 一致 */
  scale: number;
  dirty: number;
}

/** 挂在 PdfPageView 内部的原位覆盖层：只拦截卡片区域，页内其余文本/链接照常可用。 */
export function InlineDiffOverlay({
  session,
  pageNo,
  pageW,
  scale,
  dirty,
}: InlineDiffOverlayProps) {
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => !!s.actionBusy[session.id]);
  const refining = useReviewStore((s) => !!s.refining[session.id]);
  const hunkComments = useReviewStore((s) => s.hunkComments);
  const setHunkComment = useReviewStore((s) => s.setHunkComment);

  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const groups = useMemo(
    () => groupInlineDiffs(inlineDiffItems(session, pageW).filter((i) => i.page === pageNo)),
    [session, pageW, pageNo],
  );
  const actions = sessionHunkActions(session);
  const awaiting = dirty > 0 || refining || !session.compiled.before || !session.compiled.after;

  // 工具条/左侧点选 → 把该处原位卡滚进视野
  useEffect(() => {
    if (!selectedHunkId) return;
    blockRefs.current.get(selectedHunkId)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [selectedHunkId, groups.length, session.id]);

  const toggleFold = useCallback((id: string) => {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  if (groups.length === 0) return null;

  return (
    <div className="dc-inline-layer">
      {groups.map((g, gi) => (
        <div
          className="dc-inline"
          key={`${pageNo}:${g.y}:${gi}`}
          style={{
            left: g.x * scale,
            top: g.y * scale,
            width: g.width * scale,
          }}
        >
          {g.items.map(({ block }) => (
            <div
              key={block.hunk.id}
              ref={(el) => {
                if (el) blockRefs.current.set(block.hunk.id, el);
                else blockRefs.current.delete(block.hunk.id);
              }}
            >
              <DiffCard
                block={block}
                selected={selectedHunkId === block.hunk.id}
                folded={folded.has(block.hunk.id)}
                actions={actions}
                acting={acting}
                comment={hunkComments[commentKey(session.id, block.hunk.id)] ?? ""}
                awaitingTypeset={awaiting}
                scale={scale}
                onSelect={() => selectHunk(block.hunk.id)}
                onJumpSource={() => {
                  const line =
                    block.hunk.newRange[1] > 0 ? block.hunk.newRange[0] : block.hunk.oldRange[0];
                  if (line <= 0) return;
                  jumpToFile(`${session.root.replace(/[\\/]+$/, "")}/${block.hunk.file.replace(/\\/g, "/")}`, line);
                }}
                onAction={(action) => {
                  if (acting) return;
                  void (action === "stage" ? stageHunk : restoreHunk)(session.id, block.hunk.id);
                }}
                onToggleFold={() => toggleFold(block.hunk.id)}
                onComment={(text) => setHunkComment(session.id, block.hunk.id, text)}
              />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export type { DiffStreamBlock };
