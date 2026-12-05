// Diff 审阅 · D3/D4 单侧 PDF 窗格（修改前 / 修改后各一个）。
// 「用现有的预览改造」的落点：直接复用 src/preview 的加载与渲染内核
//   usePdfDoc（asset 协议 + no-store 取字节，重编译不缓存）
//   PdfPageView（canvas + 文本层 + synctex 高亮矩形）
// 去掉的是完整预览的面板外壳（工具栏 / 缩略图 / 目录 / 查找 / 双列翻页）——
// 窗格只有半栏宽，需要「单页 + 适合宽度 + 锚点跳页」，其余控件在这里是噪音。
// D4：高亮改用词级比对算出的精确矩形；点高亮或卡头直接回跳源码行。
// 边界：不调 Git API、不读 store（会话与状态由 DiffTab 传入），只做渲染与局部缩放/翻页。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/ui/Icon";
import { openExternal, resolveDestPage, type PageLink } from "@/preview/pdfNav";
import { usePdfDoc } from "@/preview/usePdfDoc";
import { PdfPageView } from "@/preview/PdfPageView";
import ChangeCard from "./ChangeCard";
import { anchorKey, anchorMark, cardPlacement, clampPage, fitScale, rectMark } from "./pdfStageModel";
import type { PaneStatus } from "./pdfStageModel";
import { cropKey, regionRect } from "./wordDiffModel";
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
  /** 卡头「修改 2 / 3」与上/下一处 */
  index: number;
  total: number;
  onPrev?: () => void;
  onNext?: () => void;
  /** 点卡头位置 / 点页面高亮 → 在编辑器里打开对应源码行 */
  onJumpSource?: () => void;
  /** 手动翻页（右栏翻页 → 左栏选中该页首个改动，设计 §6 同步滚动） */
  onPageChange?: (page: number) => void;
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
  index,
  total,
  onPrev,
  onNext,
  onJumpSource,
  onPageChange,
}: PdfSidePaneProps) {
  const pdfPath = session.pdfFiles[side];
  const { doc, err, reload } = usePdfDoc(pdfPath, 0);

  const anchor = hunk ? session.anchors[anchorKey(hunk.id, side)] ?? null : null;
  const region = hunk ? (session.regions.find((r) => r.hunkId === hunk.id) ?? null) : null;
  const precise = regionRect(region, side);
  const crop = hunk ? (session.crops[cropKey(hunk.id, side)] ?? null) : null;
  const typeset = region ? region.typeset : null;
  // 精确矩形优先：词级比对把「首行行盒」收紧/扩展到真正改动的那些字
  const mark = precise ? rectMark(precise) : anchor ? anchorMark(anchor) : null;
  const markPage = precise?.page ?? anchor?.page ?? null;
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
    if (markPage === null) return;
    setPage(clampPage(markPage, numPages || markPage));
  }, [markPage, numPages]);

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
  }, [hunk?.id, side, doc, crop]);

  // 锚点落地后把高亮滚进视野（只在本页生效）
  useEffect(() => {
    if (!mark || !markPage || !scrollEl || !base) return;
    if (page !== clampPage(markPage, numPages || markPage)) return;
    const top = mark.y * scale - scrollEl.clientHeight * 0.28;
    scrollEl.scrollTop = Math.max(0, top);
  }, [mark, markPage, base, page, numPages, scale, scrollEl]);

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

  /** 手动翻页：同步告诉父级（左栏据此选中该页首个改动） */
  const gotoPage = useCallback(
    (next: number) => {
      const target = clampPage(next, numPages || 1);
      // 回调不能放进 setPage 的 updater（StrictMode 下会执行两次）
      if (target !== page) {
        setPage(target);
        onPageChange?.(target);
      }
    },
    [numPages, page, onPageChange],
  );

  const ready = status.kind === "ready" && !!doc && !!base;
  const placement = ready && mark ? cardPlacement(mark, scale, cardH, base.w, base.h) : null;
  const showRetry = !retrying && (status.kind === "failed" || status.kind === "idle" || status.kind === "dirty");

  const card = (pageNo: number | null) => (
    <ChangeCard
      hunk={hunk}
      side={side}
      pageNo={pageNo}
      crop={crop}
      typeset={typeset}
      index={index}
      total={total}
      onPrev={onPrev}
      onNext={onNext}
      onJumpSource={onJumpSource}
    />
  );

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
              onClick={() => gotoPage(page - 1)}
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
              onClick={() => gotoPage(page + 1)}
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
            {hunk ? <div className="pdf-pane-card flow">{card(anchor?.page ?? null)}</div> : null}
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
            {/* 改动位置常驻高亮：不用 PdfPageView 的 highlight（那是 1.6s 闪现），
                这里要一直可见，直到用户换选另一处改动。D4 起可点，直接回跳源码。 */}
            {mark && markPage !== null && page === clampPage(markPage, numPages) ? (
              <button
                type="button"
                className="pdf-pane-mark"
                data-side={side}
                title={onJumpSource ? "点击跳到源码对应行" : undefined}
                disabled={!onJumpSource}
                style={{
                  left: mark.x * scale,
                  top: mark.y * scale,
                  width: mark.w * scale,
                  height: mark.h * scale,
                }}
                onClick={onJumpSource}
              />
            ) : null}
            {placement ? (
              <div
                className="pdf-pane-card"
                ref={cardRef}
                style={{ left: placement.left, top: placement.top, width: placement.width }}
              >
                {card(markPage)}
              </div>
            ) : null}
          </div>
        )}
        {/* 有 PDF 但没定位到候选页（无 .synctex.gz / 该处无同步数据）：卡片贴在窗格底部 */}
        {ready && hunk && !placement ? <div className="pdf-pane-card pinned">{card(null)}</div> : null}
      </div>

      {status.kind === "ready" && status.text ? <div className="pdf-pane-note">{status.text}</div> : null}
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
