// Diff 审阅 · D3 单侧 PDF 窗格（修改前 / 修改后各一个）。
// 「用现有的预览改造」的落点：直接复用 src/preview 的加载与渲染内核
//   usePdfDoc（asset 协议 + no-store 取字节，重编译不缓存）
//   PdfPageView（canvas + 文本层 + synctex 高亮矩形）
// 去掉的是完整预览的面板外壳（工具栏 / 缩略图 / 目录 / 查找 / 双列翻页）——
// 窗格只有半栏宽，需要「单页 + 适合宽度 + 锚点跳页」，其余控件在这里是噪音。
// 边界：不调 Git API、不读 store（会话与状态由 DiffTab 传入），只做渲染与局部缩放/翻页。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/ui/Icon";
import { openExternal, resolveDestPage, type PageLink } from "@/preview/pdfNav";
import { usePdfDoc } from "@/preview/usePdfDoc";
import { PdfPageView } from "@/preview/PdfPageView";
import ChangeCard from "./ChangeCard";
import { anchorKey, cardPlacement, clampPage, fitScale } from "./pdfStageModel";
import type { PaneStatus } from "./pdfStageModel";
import type { DiffSide, ReviewSession, SourceHunk } from "@/types/diff";

const SIDE_LABEL: Record<DiffSide, string> = { before: "修改前", after: "修改后" };
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 3;
/** 卡片高度的兜底估值（首帧还没量到时用；量到后由 ResizeObserver 覆盖） */
const CARD_FALLBACK_H = 168;

export interface PdfSidePaneProps {
  side: DiffSide;
  session: ReviewSession;
  /** 当前选中的 hunk（占位卡内容与锚点都来自它） */
  hunk: SourceHunk | null;
  status: PaneStatus;
  /** 该侧最近一条编译输出行（编译中显示，能看出卡在哪一步） */
  progress: string | null;
  dirty: number;
  /** 重新物化 + 编译（失败/未开始时可点） */
  onRetry: () => void;
  retrying: boolean;
}

export default function PdfSidePane({
  side,
  session,
  hunk,
  status,
  progress,
  dirty,
  onRetry,
  retrying,
}: PdfSidePaneProps) {
  const pdfPath = session.pdfFiles[side];
  const { doc, err, reload } = usePdfDoc(pdfPath, 0);

  const anchor = hunk ? session.anchors[anchorKey(hunk.id, side)] ?? null : null;
  const numPages = doc?.numPages ?? 0;

  const [page, setPage] = useState(1);
  const [base, setBase] = useState<{ w: number; h: number } | null>(null);
  const [availW, setAvailW] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [cardH, setCardH] = useState(CARD_FALLBACK_H);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  // 锚点变化 → 跳到候选页（选中的 hunk 换了就该看另一页）
  useEffect(() => {
    if (!anchor) return;
    setPage(clampPage(anchor.page, numPages || anchor.page));
  }, [anchor, numPages]);

  // 页码夹取（换文档后旧页码可能越界）
  useEffect(() => {
    if (numPages > 0) setPage((p) => clampPage(p, numPages));
  }, [numPages]);

  // 当前页的基准尺寸（pt）：切页要重取，不同页的纸张大小可能不同
  useEffect(() => {
    if (!doc) {
      setBase(null);
      return;
    }
    let alive = true;
    void doc
      .getPage(clampPage(page, doc.numPages))
      .then((p) => {
        if (!alive) return;
        const vp = p.getViewport({ scale: 1 });
        setBase({ w: vp.width, h: vp.height });
      })
      .catch(() => {
        /* 取页失败由渲染层兜底（PdfPageView 自己会打 warning） */
      });
    return () => {
      alive = false;
    };
  }, [doc, page]);

  // 窗格宽度 → 适合宽度（实时跟随分栏拖拽）
  useEffect(() => {
    const el = scrollEl;
    if (!el) return;
    const update = () => setAvailW(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollEl]);

  const scale = useMemo(() => {
    const fit = fitScale(availW, base?.w ?? 0, 14, ZOOM_MIN, ZOOM_MAX);
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number((fit * zoom).toFixed(4))));
  }, [availW, base, zoom]);

  // 卡片高度实测：落点上下翻转要用真实高度，估不准会遮住高亮块
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setCardH(el.offsetHeight || CARD_FALLBACK_H));
    ro.observe(el);
    return () => ro.disconnect();
  }, [hunk?.id, side, doc]);

  // 锚点落地后把高亮滚进视野（只在本页生效）
  useEffect(() => {
    if (!anchor || !scrollEl || !base) return;
    if (page !== clampPage(anchor.page, numPages || anchor.page)) return;
    const top = anchor.y * scale - scrollEl.clientHeight * 0.28;
    scrollEl.scrollTop = Math.max(0, top);
  }, [anchor, base, page, numPages, scale, scrollEl]);

  const onTextRendered = useCallback(() => {}, []);

  const handleLink = useCallback(
    (link: PageLink) => {
      if (link.url) {
        void openExternal(link.url);
        return;
      }
      if (link.dest != null && doc) {
        void resolveDestPage(doc, link.dest).then((p) => {
          if (p) setPage(clampPage(p, doc.numPages));
        });
      }
    },
    [doc],
  );

  const ready = status.kind === "ready" && !!doc && !!base;
  const placement =
    ready && anchor ? cardPlacement(anchor, scale, cardH, base.w, base.h) : null;
  const showRetry = !retrying && (status.kind === "failed" || status.kind === "idle" || status.kind === "dirty");

  return (
    <section className="pdf-pane" data-side={side} aria-label={`${SIDE_LABEL[side]} PDF`}>
      <header className="pdf-pane-head">
        <span className="pdf-pane-label" data-side={side}>
          {SIDE_LABEL[side]}
        </span>
        {ready ? (
          <span className="pdf-pane-page">
            <button
              type="button"
              className="pdf-pane-ibtn"
              title="上一页"
              disabled={page <= 1}
              onClick={() => setPage((p) => clampPage(p - 1, numPages))}
            >
              <Icon name="chev" size={11} style={{ transform: "rotate(180deg)" }} />
            </button>
            <span className="pdf-pane-pageno">
              {page} / {numPages}
            </span>
            <button
              type="button"
              className="pdf-pane-ibtn"
              title="下一页"
              disabled={page >= numPages}
              onClick={() => setPage((p) => clampPage(p + 1, numPages))}
            >
              <Icon name="chev" size={11} />
            </button>
          </span>
        ) : null}
        <span className="pdf-pane-spacer" />
        {ready ? (
          <span className="pdf-pane-zoom">
            <button
              type="button"
              className="pdf-pane-ibtn"
              title="缩小"
              onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.15).toFixed(2))))}
            >
              <Icon name="zoom-out" size={12} />
            </button>
            <button
              type="button"
              className="pdf-pane-ibtn"
              title="适合宽度"
              onClick={() => setZoom(1)}
            >
              <Icon name="fit" size={12} />
            </button>
            <button
              type="button"
              className="pdf-pane-ibtn"
              title="放大"
              onClick={() => setZoom((z) => Math.min(3, Number((z + 0.15).toFixed(2))))}
            >
              <Icon name="zoom-in" size={12} />
            </button>
          </span>
        ) : null}
      </header>

      <div className="pdf-pane-body" ref={setScrollEl}>
        {!pdfPath || !ready ? (
          <div className={`pdf-pane-empty ${status.kind}`}>
            <Icon
              name={status.kind === "failed" ? "alert" : status.kind === "empty" ? "file" : "pdf"}
              size={22}
            />
            <p className="pdf-pane-msg">{err ?? status.text}</p>
            {status.kind === "compiling" ? (
              <p className="pdf-pane-progress" title={progress ?? undefined}>
                {progress ?? "正在启动编译…"}
              </p>
            ) : null}
            {showRetry ? (
              <button type="button" className="btn btn-sm" disabled={retrying} onClick={onRetry}>
                {retrying ? "重新编译中…" : "重新编译"}
              </button>
            ) : null}
            {/* 还没有 PDF 时也把「这一侧的源码占位」摆出来：粗阶段的可读信息不依赖编译完成 */}
            {hunk ? (
              <div className="pdf-pane-card flow">
                <ChangeCard hunk={hunk} side={side} pageNo={anchor?.page ?? null} />
              </div>
            ) : null}
          </div>
        ) : (
          <div
            className="pdf-pane-stage"
            style={{ width: base.w * scale, height: base.h * scale }}
          >
            <PdfPageView
              doc={doc}
              pageNo={page}
              scale={scale}
              baseW={base.w}
              baseH={base.h}
              scrollRoot={scrollEl}
              findQuery=""
              findCurOcc={null}
              onLink={handleLink}
              onTextRendered={onTextRendered}
            />
            {/* 候选位置常驻高亮：不用 PdfPageView 的 highlight（那是 1.6s 闪现），
                这里要一直可见，直到用户换选另一处改动 */}
            {anchor && page === clampPage(anchor.page, numPages) ? (
              <div
                className="pdf-pane-mark"
                data-side={side}
                style={{
                  left: anchor.x * scale,
                  top: anchor.y * scale,
                  width: Math.max(anchor.w, 4) * scale,
                  height: Math.max(anchor.h, 10) * scale,
                }}
              />
            ) : null}
            {placement ? (
              <div
                className="pdf-pane-card"
                ref={cardRef}
                style={{ left: placement.left, top: placement.top, width: placement.width }}
              >
                <ChangeCard hunk={hunk} side={side} pageNo={anchor?.page ?? null} />
              </div>
            ) : null}
          </div>
        )}
        {/* 有 PDF 但没定位到候选页（无 .synctex.gz / 该处无同步数据）：卡片贴在窗格底部 */}
        {ready && hunk && !placement ? (
          <div className="pdf-pane-card pinned">
            <ChangeCard hunk={hunk} side={side} pageNo={null} />
          </div>
        ) : null}
      </div>

      {status.kind === "ready" && status.text ? (
        <div className="pdf-pane-note">{status.text}</div>
      ) : null}
      {status.kind === "ready" && dirty > 0 ? (
        <div className="pdf-pane-note">有 {dirty} 个文件未保存：这里显示的是上次保存后的编译结果</div>
      ) : null}
      {pdfPath && err ? (
        <button type="button" className="pdf-pane-reload" title="重新读取 PDF 文件" onClick={reload}>
          重新读取
        </button>
      ) : null}
    </section>
  );
}
