// Preview 差异审阅：工具条 + 插进 PDF 页缺口里的 before/after 对照卡。
// 和 Papilot 的 stacked 视图同一形态：after 页在改动带处切成上下两段，
// 卡片插进缺口（切片逻辑在 PdfPageView），页面正文不被卡片覆盖，卡片也不压后文。
// 卡片共用 DiffCard；MuPDF SVG/PNG 裁图、词级数据与会话语义全部沿用。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { jumpToFile } from "@/editor/jump";
import { Icon } from "@/ui/Icon";
import { neighborHunkId } from "@/diff/hunkModel";
import { sessionHunkActions, type HunkAction } from "@/diff/actionModel";
import { useReviewStore } from "@/diff/reviewStore";
import { visibleHunks, type DiffStreamBlock } from "./diffStreamModel";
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

export interface DiffCutCardsProps {
  session: ReviewSession;
  /** 这个缺口里要显示的改动（通常一处，相邻改动合并时多张卡） */
  blocks: DiffStreamBlock[];
  scale: number;
  /** 页面基准宽度（pt）：卡片按版心列宽收进正文，而不是铺满整纸 */
  pageW: number;
  dirty: number;
}

/**
 * 页面缺口里的改动卡。卡片在正常文档流里（不是绝对定位），
 * 高度由裁图决定，因此上下页面切片会自然让位。
 */
export function DiffCutCards({ session, blocks, scale, pageW, dirty }: DiffCutCardsProps) {
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => !!s.actionBusy[session.id]);
  const refining = useReviewStore((s) => !!s.refining[session.id]);

  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const actions = sessionHunkActions(session);
  const awaiting = dirty > 0 || refining || !session.compiled.before || !session.compiled.after;

  // 工具条/左侧点选 → 把该处卡片滚进视野
  useEffect(() => {
    if (!selectedHunkId) return;
    blockRefs.current.get(selectedHunkId)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [selectedHunkId, blocks.length, session.id]);

  const toggleFold = useCallback((id: string) => {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // 卡片收进正文版心：优先用 after 侧的裁剪矩形（缺 after 的纯删除用 before）
  const geo = blocks.flatMap((b) => [b.after, b.before]).find((b) => b.ptW != null);
  const cardLeft = Math.max(0, geo?.ptX ?? 0);
  const cardWidth = geo?.ptW ?? null;
  const padRight =
    cardWidth != null && pageW > cardLeft + cardWidth ? pageW - cardLeft - cardWidth : 0;

  return (
    <div
      className="dc-cut"
      style={{
        paddingLeft: cardLeft * scale,
        paddingRight: padRight * scale,
      }}
    >
      {blocks.map((block) => (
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
            awaitingTypeset={awaiting}
            scale={scale}
            cardLeft={cardLeft}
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
          />
        </div>
      ))}
    </div>
  );
}

export type { DiffStreamBlock };
