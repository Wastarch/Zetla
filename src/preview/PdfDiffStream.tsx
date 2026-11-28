// Preview 内嵌差异流 · 右侧预览面板「差异」模式显示的内容。
// 每个 hunk 一张改动卡：头部给「修改 n / 文件:行」与暂存/还原/折叠/跳源码，
// 正文是「修改前（红）/ 修改后（绿）」两条 band —— 优先贴 D4 排版裁剪图，
// 没有裁剪图就退回源码行并在词级差分算出的区间上加深高亮。
// 与 DiffTab 共享 reviewStore 的会话与选中 hunk：两侧选中态天然同步。
// 工具条 PdfDiffToolbar 由 PdfPreview 挂进统一的 .pv-tools，两种模式共用同一外壳。
// 样式原型 docs/dev/预览面板Diff样式原型.html；内容表面例外见 UI_INVENTORY I-11。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { jumpToFile } from "@/editor/jump";
import { Icon } from "@/ui/Icon";
import { neighborHunkId } from "@/diff/hunkModel";
import { sessionHunkActions, type HunkAction } from "@/diff/actionModel";
import { useReviewStore } from "@/diff/reviewStore";
import { bandPageText, buildDiffStream, type DiffStreamBlock } from "./diffStreamModel";
import type { ReviewSession } from "@/types/diff";

export const DIFF_ZOOM_MIN = 0.6;
export const DIFF_ZOOM_MAX = 1.8;

export interface PdfDiffToolbarProps {
  session: ReviewSession;
  zoom: number;
  onZoomBy: (dir: -1 | 1) => void;
}

/** 差异模式的工具条内容：直接嵌在 PdfPreview 的 .pv-tools 里，和 PDF 模式同一位置。 */
export function PdfDiffToolbar({ session, zoom, onZoomBy }: PdfDiffToolbarProps) {
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => !!s.actionBusy[session.id]);

  const hunks = session.hunks;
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
      <div className="spacer" />
      <button
        type="button"
        className="ibtn"
        title="缩小"
        disabled={zoom <= DIFF_ZOOM_MIN}
        onClick={() => onZoomBy(-1)}
      >
        <Icon name="zoom-out" />
      </button>
      <span className="pv-diff-zoom">{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        className="ibtn"
        title="放大"
        disabled={zoom >= DIFF_ZOOM_MAX}
        onClick={() => onZoomBy(1)}
      >
        <Icon name="zoom-in" />
      </button>
    </>
  );
}

export interface PdfDiffStreamProps {
  session: ReviewSession;
  /** 未保存缓冲数：精算有保存门控，头部给出提示 */
  dirty: number;
  /** 纸面缩放，由预览面板统一持有，切换模式时不丢 */
  zoom: number;
  /** 由预览面板持有的滚动容器：切换模式时保存/恢复阅读位置 */
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
}

export default function PdfDiffStream({ session, dirty, zoom, scrollRef, onScroll }: PdfDiffStreamProps) {
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => !!s.actionBusy[session.id]);
  const notice = useReviewStore((s) => s.actionNotice[session.id] ?? null);
  const refining = useReviewStore((s) => !!s.refining[session.id]);

  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const blockRefs = useRef(new Map<string, HTMLElement>());

  const model = useMemo(() => buildDiffStream(session), [session]);
  const actions = sessionHunkActions(session);

  // 选中变化 → 把改动块滚进视野（点左侧源码、工具条上一处/下一处都会走这里）
  useEffect(() => {
    if (!selectedHunkId) return;
    const el = blockRefs.current.get(selectedHunkId);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [selectedHunkId, model.length, session.id]);

  const onHunkAction = useCallback(
    (action: HunkAction, hunkId: string) => {
      if (acting) return;
      void (action === "stage" ? stageHunk : restoreHunk)(session.id, hunkId);
    },
    [session.id, acting, stageHunk, restoreHunk],
  );

  const onJumpSource = useCallback(
    (block: DiffStreamBlock) => {
      const line = block.hunk.newRange[1] > 0 ? block.hunk.newRange[0] : block.hunk.oldRange[0];
      if (line <= 0) return;
      jumpToFile(`${session.root.replace(/[\\/]+$/, "")}/${block.hunk.file.replace(/\\/g, "/")}`, line);
    },
    [session.root],
  );

  const toggleFold = useCallback((id: string) => {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  if (model.length === 0) {
    return (
      <div className="pv-diff-empty">
        <Icon name="git" size={26} />
        <p>这一处没有可显示的源码改动</p>
        {session.error ? <p className="hint">{session.error}</p> : null}
      </div>
    );
  }

  const isFolded = (id: string) => folded.has(id);
  const isSelected = (id: string) => selectedHunkId === id;

  return (
    <div className="pv-diff" style={{ ["--pv-diff-zoom" as string]: String(zoom) }}>
      {notice ? (
        <div className={`pv-diff-note${notice.ok ? " ok" : " err"}`} title={notice.text}>
          {notice.text}
        </div>
      ) : null}
      {refining || dirty > 0 ? (
        <div className="pv-diff-status" title="排版对照需要两侧 PDF 独立编译">
          {dirty > 0
            ? `有 ${dirty} 个文件未保存，保存后自动开始排版对照`
            : `排版对照中 · 修改前 ${session.compiled.before ? "✓" : "·"} 修改后 ${session.compiled.after ? "✓" : "·"}`}
        </div>
      ) : null}
      {session.preciseError ? (
        <div className="pv-diff-status warn" title={session.preciseError}>
          排版比对未完成：{session.preciseError}（下方仍显示源码对照）
        </div>
      ) : null}

      <div className="pv-diff-scroll" ref={scrollRef} onScroll={onScroll}>
        <article className="pv-diff-paper">
          <div className="pv-diff-doc-title">排版差异对照</div>
          <div className="pv-diff-doc-sub">
            {session.meta.baseLabel} → {session.meta.targetLabel} · {session.path}
          </div>

          {model.map((block) => {
            const b = block.before;
            const a = block.after;
            const line = block.hunk.newRange[1] > 0 ? block.hunk.newRange[0] : block.hunk.oldRange[0];
            return (
              <section
                key={block.hunk.id}
                ref={(el) => {
                  if (el) blockRefs.current.set(block.hunk.id, el);
                  else blockRefs.current.delete(block.hunk.id);
                }}
                className={`pv-diff-change${isSelected(block.hunk.id) ? " sel" : ""}`}
                data-state={isSelected(block.hunk.id) ? "sel" : "idle"}
                onClick={() => selectHunk(block.hunk.id)}
              >
                <div className="pv-diff-change-head">
                  <span className="pv-diff-no">修改 {block.index}</span>
                  <button
                    type="button"
                    className="pv-diff-where"
                    title={`${block.hunk.file}:${line} · 点击在编辑器中打开`}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectHunk(block.hunk.id);
                      onJumpSource(block);
                    }}
                  >
                    {block.hunk.file.split(/[\\/]/).pop()}:{line}
                  </button>
                  <span className="pv-diff-spacer" />
                  <button
                    type="button"
                    className="pv-diff-mini accept"
                    title={actions.stage ? "暂存此块" : actions.reason ?? ""}
                    disabled={!actions.stage || acting}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectHunk(block.hunk.id);
                      onHunkAction("stage", block.hunk.id);
                    }}
                  >
                    <Icon name="check" size={11} />
                  </button>
                  <button
                    type="button"
                    className="pv-diff-mini reject"
                    title={actions.restore ? actions.restoreHint : actions.reason ?? ""}
                    disabled={!actions.restore || acting}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectHunk(block.hunk.id);
                      onHunkAction("restore", block.hunk.id);
                    }}
                  >
                    <Icon name="x" size={11} />
                  </button>
                  <button
                    type="button"
                    className="pv-diff-mini"
                    title="折叠/展开这一处"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFold(block.hunk.id);
                    }}
                  >
                    <Icon name={isFolded(block.hunk.id) ? "plus" : "minus"} size={11} />
                  </button>
                </div>

                {!isFolded(block.hunk.id) ? (
                  <div className="pv-diff-bands">
                    <DiffBandView band={b} />
                    <DiffBandView band={a} />
                  </div>
                ) : null}
              </section>
            );
          })}
        </article>
      </div>
    </div>
  );
}

function DiffBandView({ band }: { band: DiffStreamBlock["before"] }) {
  return (
    <div className={`pv-diff-band ${band.side}`}>
      {band.crop ? (
        <img className="pv-diff-crop" src={band.crop} alt={`${band.side === "before" ? "修改前" : "修改后"}页面裁剪`} />
      ) : null}
      {band.hasLines ? (
        <div className="pv-diff-lines">
          {band.lines.map((line, i) => (
            <div className="pv-diff-line" key={i}>
              <span className="pv-diff-line-no">{line.no ?? ""}</span>
              <span className="pv-diff-line-sign">{line.sign}</span>
              <span className="pv-diff-line-text">
                {line.words.map((w, j) => (
                  <span key={j} className={w.changed ? "hl" : undefined}>
                    {w.text}
                  </span>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {!band.hasLines && !band.crop ? (
        <div className="pv-diff-none">
          {band.side === "before" ? "这一处是纯新增：修改前没有对应行" : "这一处是纯删除：修改后没有对应行"}
        </div>
      ) : null}
      <span className="pv-diff-band-tag">{band.side === "before" ? "修改前" : "修改后"} · {bandPageText(band)}</span>
    </div>
  );
}
