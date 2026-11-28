// Preview 内嵌差异流 · 右侧预览面板「差异」模式显示的内容。
// 每个 hunk 一张改动卡：头部给「修改 n / 文件:行」与暂存/还原/折叠/跳源码，
// 正文是「修改前（红）/ 修改后（绿）」两条 band —— 优先贴 D4 排版裁剪图，
// 没有裁剪图就退回源码行并在词级差分算出的区间上加深高亮。
// 与 DiffTab 共享 reviewStore 的会话与选中 hunk：两侧选中态天然同步。
// 工具条 PdfDiffToolbar 由 PdfPreview 挂进统一的 .pv-tools，两种模式共用同一外壳。
// 样式原型 docs/dev/预览面板Diff样式原型.html；内容表面例外见 UI_INVENTORY I-11。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { jumpToFile } from "@/editor/jump";
import { synctexApi } from "@/ipc/invoke";
import { Icon } from "@/ui/Icon";
import { neighborHunkId } from "@/diff/hunkModel";
import { sessionHunkActions, type HunkAction } from "@/diff/actionModel";
import { useReviewStore } from "@/diff/reviewStore";
import {
  bandPageText,
  buildDiffStream,
  inlinePlacement,
  placementFromRect,
  type DiffStreamBlock,
  type InlinePlacement,
} from "./diffStreamModel";
import { PdfPageView } from "./PdfPageView";
import type { PDFDocumentProxy } from "./pdfjs";
import type { PageLink } from "./pdfNav";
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
  /** 修改后 PDF：整页照常渲染，条带只覆盖在改动位置上 */
  doc: PDFDocumentProxy | null;
  baseSize: { w: number; h: number } | null;
  /** 当前预览 PDF 的磁盘路径：精算锚点没命中时用它自己的 Synctex 正查兜底 */
  pdfPath: string | null;
  onLink: (link: PageLink) => void;
  onTextRendered: (page: number) => void;
}

export default function PdfDiffStream({
  session,
  dirty,
  zoom,
  scrollRef,
  onScroll,
  doc,
  baseSize,
  pdfPath,
  onLink,
  onTextRendered,
}: PdfDiffStreamProps) {
  const selectedHunkId = useReviewStore((s) => s.selectedHunkId);
  const selectHunk = useReviewStore((s) => s.selectHunk);
  const stageHunk = useReviewStore((s) => s.stageHunk);
  const restoreHunk = useReviewStore((s) => s.restoreHunk);
  const acting = useReviewStore((s) => !!s.actionBusy[session.id]);
  const notice = useReviewStore((s) => s.actionNotice[session.id] ?? null);
  const refining = useReviewStore((s) => !!s.refining[session.id]);

  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [paperWidth, setPaperWidth] = useState(0);
  /** 主 PDF 的 Synctex 正查兜底：精算锚点没命中时仍能把红绿条带放回原位 */
  const [livePlacements, setLivePlacements] = useState<ReadonlyMap<string, InlinePlacement>>(
    () => new Map(),
  );
  const blockRefs = useRef(new Map<string, HTMLElement>());

  // 整页视图按容器宽度 fit-width，再乘外壳传进来的缩放
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => setPaperWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollRef, !!doc]);

  const model = useMemo(() => buildDiffStream(session), [session]);
  const actions = sessionHunkActions(session);

  // 精算锚点/region 命中的改动不需要兜底；只查「没有落点」的那些，一次 IPC 发完。
  // 右侧 PDF 就是工作区当前编译产物，源码行号与它一一对应，Synctex 正查可直接定位。
  const needFallback = useMemo(
    () =>
      model
        .filter((b) => !session.regions.some((r) => r.hunkId === b.hunk.id && r.after))
        .filter((b) => !session.anchors[`${b.hunk.id}:after`])
        .map((b) => b.hunk),
    [model, session.regions, session.anchors],
  );
  const fallbackKey = needFallback.map((h) => `${h.id}@${h.newRange[0]}`).join("|");
  useEffect(() => {
    if (!pdfPath || !baseSize || needFallback.length === 0) return;
    let alive = true;
    const root = session.root.replace(/[\\/]+$/, "");
    // request 与 hunkId 平行数组：即使两处改动同一行也不会互相串位
    const ids: string[] = [];
    const requests = needFallback
      .map((h) => ({
        id: h.id,
        file: `${root}/${h.file.replace(/\\/g, "/")}`,
        line: h.newRange[1] > 0 ? h.newRange[0] : h.oldRange[0],
      }))
      .filter((q) => {
        if (q.line <= 0) return false;
        ids.push(q.id);
        return true;
      })
      .map(({ file, line }) => ({ file, line }));
    if (requests.length === 0) return;
    void synctexApi
      .batchView(pdfPath, requests)
      .then((hits) => {
        if (!alive) return;
        const found = new Map<string, InlinePlacement>();
        hits.forEach((hit, i) => {
          const id = ids[i];
          if (!hit || !id) return;
          found.set(
            id,
            placementFromRect(
              { page: hit.page, x: hit.x, y: hit.y, width: hit.width, height: hit.height },
              baseSize.w,
            ),
          );
        });
        setLivePlacements(found);
      })
      .catch(() => {
        if (alive) setLivePlacements(new Map());
      });
    return () => {
      alive = false;
    };
    // fallbackKey 覆盖行号变化；pdfPath/session.root/baseSize 变化时重查
  }, [pdfPath, session.root, baseSize?.w, fallbackKey]);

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

  // 完整 PDF 页 + 原位条带：有「修改后」PDF 就走这条；否则退回纯源码纸面
  const fullPaper = !!doc && !!baseSize && paperWidth > 0;
  const pageScale =
    fullPaper && baseSize
      ? Math.min(4, Math.max(0.25, ((paperWidth - 40) / baseSize.w) * zoom))
      : 1;
  const pages = fullPaper && doc ? Array.from({ length: doc.numPages }, (_, i) => i + 1) : [];

  interface PlacedRow {
    block: DiffStreamBlock;
    top: number;
    left: number;
    width: number;
    height: number;
  }
  const placedByPage = new Map<number, PlacedRow[]>();
  const unplaced: DiffStreamBlock[] = [];
  if (fullPaper && baseSize) {
    for (const block of model) {
      const p = inlinePlacement(
        session,
        block.hunk.id,
        baseSize.w,
        livePlacements.get(block.hunk.id) ?? null,
      );
      if (!p || p.page > pages.length) {
        unplaced.push(block);
        continue;
      }
      const list = placedByPage.get(p.page) ?? [];
      // 同页多处改动依次下推，避免两条半透明条带叠在一起
      const top = Math.max(p.y, list.length > 0 ? list[list.length - 1]!.top + list[list.length - 1]!.height + 6 : 0);
      const height = Math.max(p.height, 30);
      list.push({ block, top, left: p.x, width: p.width, height });
      placedByPage.set(p.page, list);
    }
  }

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
        {fullPaper && doc && baseSize ? (
          <div className="pv-diff-full">
            {pages.map((n) => (
              <div
                key={n}
                className="pv-diff-page"
                style={{ width: baseSize.w * pageScale, height: baseSize.h * pageScale }}
              >
                <PdfPageView
                  doc={doc}
                  pageNo={n}
                  scale={pageScale}
                  baseW={baseSize.w}
                  baseH={baseSize.h}
                  scrollRoot={scrollRef.current}
                  findQuery=""
                  findCurOcc={null}
                  onLink={onLink}
                  onTextRendered={onTextRendered}
                />
                {(placedByPage.get(n) ?? []).map((row) => {
                  const b = row.block;
                  const line =
                    b.hunk.newRange[1] > 0 ? b.hunk.newRange[0] : b.hunk.oldRange[0];
                  return (
                    <section
                      key={b.hunk.id}
                      ref={(el) => {
                        if (el) blockRefs.current.set(b.hunk.id, el);
                        else blockRefs.current.delete(b.hunk.id);
                      }}
                      className={`pv-diff-inline${isSelected(b.hunk.id) ? " sel" : ""}`}
                      style={{
                        left: row.left * pageScale,
                        top: row.top * pageScale,
                        width: row.width * pageScale,
                      }}
                      onClick={() => selectHunk(b.hunk.id)}
                    >
                      <div className="pv-diff-inline-head">
                        <span className="pv-diff-no">修改 {b.index}</span>
                        <button
                          type="button"
                          className="pv-diff-where"
                          title={`${b.hunk.file}:${line} · 点击在编辑器中打开`}
                          onClick={(e) => {
                            e.stopPropagation();
                            selectHunk(b.hunk.id);
                            onJumpSource(b);
                          }}
                        >
                          {b.hunk.file.split(/[\\/]/).pop()}:{line}
                        </button>
                        <span className="pv-diff-spacer" />
                        <button
                          type="button"
                          className="pv-diff-mini accept"
                          title={actions.stage ? "暂存此块" : actions.reason ?? ""}
                          disabled={!actions.stage || acting}
                          onClick={(e) => {
                            e.stopPropagation();
                            onHunkAction("stage", b.hunk.id);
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
                            onHunkAction("restore", b.hunk.id);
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
                            toggleFold(b.hunk.id);
                          }}
                        >
                          <Icon name={isFolded(b.hunk.id) ? "plus" : "minus"} size={11} />
                        </button>
                      </div>
                      {!isFolded(b.hunk.id) ? (
                        <div className="pv-diff-inline-bands">
                          <InlineBandView band={b.before} />
                          <InlineBandView band={b.after} />
                        </div>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            ))}
            {unplaced.length > 0 ? (
              <div className="pv-diff-unplaced">
                <div className="pv-diff-unplaced-title">
                  以下 {unplaced.length} 处改动没有排版落点（源码对照 · 点行号跳编辑器）
                </div>
                {unplaced.map((b) => {
                  const line = b.hunk.newRange[1] > 0 ? b.hunk.newRange[0] : b.hunk.oldRange[0];
                  return (
                    <section
                      key={b.hunk.id}
                      ref={(el) => {
                        if (el) blockRefs.current.set(b.hunk.id, el);
                        else blockRefs.current.delete(b.hunk.id);
                      }}
                      className={`pv-diff-unplaced-card${isSelected(b.hunk.id) ? " sel" : ""}`}
                      onClick={() => selectHunk(b.hunk.id)}
                    >
                      <div className="pv-diff-unplaced-head">
                        <span className="pv-diff-no">修改 {b.index}</span>
                        <button
                          type="button"
                          className="pv-diff-where"
                          title={`${b.hunk.file}:${line} · 点击在编辑器中打开`}
                          onClick={(e) => {
                            e.stopPropagation();
                            selectHunk(b.hunk.id);
                            onJumpSource(b);
                          }}
                        >
                          {b.hunk.file.split(/[\\/]/).pop()}:{line}
                        </button>
                        <span className="pv-diff-spacer" />
                        <button
                          type="button"
                          className="pv-diff-mini accept"
                          title={actions.stage ? "暂存此块" : actions.reason ?? ""}
                          disabled={!actions.stage || acting}
                          onClick={(e) => {
                            e.stopPropagation();
                            onHunkAction("stage", b.hunk.id);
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
                            onHunkAction("restore", b.hunk.id);
                          }}
                        >
                          <Icon name="x" size={11} />
                        </button>
                      </div>
                      {!isFolded(b.hunk.id) ? (
                        <div className="pv-diff-inline-bands">
                          <InlineBandView band={b.before} />
                          <InlineBandView band={b.after} />
                        </div>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : (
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
        )}
      </div>
    </div>
  );
}

/** 整页视图里的紧凑条带：有排版裁剪图就贴图，否则显示带词级高亮的源码行 */
function InlineBandView({ band }: { band: DiffStreamBlock["before"] }) {
  return (
    <div className={`pv-diff-inline-band ${band.side}`}>
      {band.crop ? (
        <img className="pv-diff-crop" src={band.crop} alt={`${band.side === "before" ? "修改前" : "修改后"}页面裁剪`} />
      ) : null}
      {band.hasLines ? (
        <div className="pv-diff-inline-text">
          {band.lines.map((line, i) => (
            <div className="pv-diff-inline-line" key={i}>
              {line.words.map((w, j) => (
                <span key={j} className={w.changed ? "hl" : undefined}>
                  {w.text}
                </span>
              ))}
            </div>
          ))}
        </div>
      ) : null}
      {!band.hasLines && !band.crop ? (
        <span className="pv-diff-none">
          {band.side === "before" ? "纯新增：修改前没有对应行" : "纯删除：修改后没有对应行"}
        </span>
      ) : null}
      <span className="pv-diff-inline-tag">
        {band.side === "before" ? "修改前" : "修改后"} · {bandPageText(band)}
      </span>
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
