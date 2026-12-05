// M0-10b · 单页渲染：canvas + 文本层（可选中复制）+ 链接热区
// 仅当页面进入滚动视口 ±400px 才真正渲染；缩放/换页自动重绘并取消旧任务。
// M1-4：synctex 正向高亮（highlight）+ Ctrl/⌘+点击反向跳转（onSyncClick）。
// D7：cuts 非空时按 Papilot 的 paperPlan 形态渲染 —— 在改动带处把页面切成
// 上下几段，改动卡插进缺口，页面正文与卡片互不覆盖。
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import {
  TextLayer,
  Util,
  type PDFDocumentProxy,
  type RenderTask,
} from "./pdfjs";
import type { PageLink } from "./pdfNav";
import { applyFindMarks } from "./pdfFind";

interface RawLink {
  subtype?: string;
  rect?: number[];
  url?: string | null;
  dest?: unknown;
}

/** 页面上的一个改动缺口：top..bottom 之间的页面内容被挖掉，换成 content（卡片） */
export interface PdfPageCut {
  /** 页内坐标（pt，y 自页顶向下） */
  top: number;
  bottom: number;
  content: ReactNode;
}

export interface PdfPageViewProps {
  doc: PDFDocumentProxy;
  pageNo: number;
  scale: number;
  /** 页面基准尺寸（PDF pt，scale=1），用于首帧占位与同步布局 */
  baseW: number;
  baseH: number;
  scrollRoot: HTMLElement | null;
  findQuery: string;
  findCurOcc: number | null;
  onLink: (link: PageLink) => void;
  onTextRendered: (page: number) => void;
  /** M1-4：synctex 正向跳转高亮（pt 坐标，scale=1 基准；仅目标页传入） */
  highlight?: { x: number; y: number; w: number; h: number } | null;
  /** M1-4：Ctrl/⌘+点击页面 → 反向跳转（x/y 为 pt，距页顶向下） */
  onSyncClick?: (page: number, xPt: number, yPt: number) => void;
  /** 差异审阅：在页面里挖出改动带并把卡片插进去；空/省略 = 普通整页 */
  cuts?: PdfPageCut[];
  /** 原位差异卡等覆盖内容：放在 canvas/文本层之上，不参与页面渲染 */
  children?: ReactNode;
}

interface LinkBox {
  key: string;
  left: number;
  top: number;
  width: number;
  height: number;
  link: PageLink;
}

interface Segment {
  top: number;
  bottom: number;
  cut?: PdfPageCut;
}

/** 把 cuts 夹进页高并拼成「切片 → 缺口 → 切片」序列（cuts 已由上层按页合并） */
function pageSegments(cuts: readonly PdfPageCut[], pageH: number): Segment[] {
  const sorted = cuts
    .map((cut) => {
      const top = Math.max(0, Math.min(pageH, cut.top));
      const bottom = Math.max(top, Math.min(pageH, cut.bottom));
      return { top, bottom, cut };
    })
    .sort((a, b) => a.top - b.top || a.bottom - b.bottom);
  const out: Segment[] = [];
  let y = 0;
  for (const seg of sorted) {
    const top = Math.max(y, seg.top);
    const bottom = Math.max(top, seg.bottom);
    if (top > y) out.push({ top: y, bottom: top });
    out.push({ top, bottom, cut: seg.cut });
    y = bottom;
  }
  if (y < pageH) out.push({ top: y, bottom: pageH });
  if (out.length === 0) out.push({ top: 0, bottom: pageH });
  return out;
}

export function PdfPageView({
  doc,
  pageNo,
  scale,
  baseW,
  baseH,
  scrollRoot,
  findQuery,
  findCurOcc,
  onLink,
  onTextRendered,
  highlight,
  onSyncClick,
  cuts,
  children,
}: PdfPageViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const divsRef = useRef<HTMLElement[]>([]);
  const renderRef = useRef<RenderTask | null>(null);

  const [visible, setVisible] = useState(false);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [textTick, setTextTick] = useState(0);
  const [links, setLinks] = useState<LinkBox[]>([]);

  const cutKey = (cuts ?? []).map((c) => `${c.top.toFixed(2)}:${c.bottom.toFixed(2)}`).join("|");
  const cutMode = cutKey !== "";

  // 懒渲染：进入视口附近才开始画
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { root: scrollRoot, rootMargin: "400px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [scrollRoot]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const layers: TextLayer[] = [];

    void (async () => {
      try {
        const page = await doc.getPage(pageNo);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        // 存未缩放尺寸：缩放变化时宿主宽高随 scale 同步更新（滚轮锚定依赖这一点）
        const raw = page.getViewport({ scale: 1 });
        setSize((prev) =>
          prev && prev.w === raw.width && prev.h === raw.height
            ? prev
            : { w: raw.width, h: raw.height },
        );
        setLinks([]);

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        let source: HTMLCanvasElement | null = null;

        // ── canvas ──────────────────────────────────────────
        if (cutMode) {
          // 整页只渲染一次，再按缺口切给各段 canvas（Papilot 的 paint 同思路）
          source = document.createElement("canvas");
          source.width = Math.floor(viewport.width * dpr);
          source.height = Math.floor(viewport.height * dpr);
          const sctx = source.getContext("2d");
          if (sctx) {
            renderRef.current?.cancel();
            const task = page.render({
              canvas: null,
              canvasContext: sctx,
              viewport,
              transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
            });
            renderRef.current = task;
            await task.promise;
            if (renderRef.current === task) renderRef.current = null;
          }
          if (cancelled) return;
          const host = hostRef.current;
          if (host) {
            host.querySelectorAll<HTMLElement>(".pdf-slice").forEach((slice) => {
              const canvas = slice.querySelector<HTMLCanvasElement>("canvas.pdf-canvas");
              const ctx = canvas?.getContext("2d");
              if (!canvas || !ctx || !source) return;
              const top = Number(slice.dataset.sliceTop ?? 0) * scale * dpr;
              const bottom = Number(slice.dataset.sliceBottom ?? 0) * scale * dpr;
              const sy = Math.max(0, Math.round(top));
              const sw = source.width;
              const sh = Math.max(1, Math.min(source.height - sy, Math.round(bottom - top)));
              if (sy >= source.height) return;
              canvas.width = sw;
              canvas.height = sh;
              canvas.style.width = `${sw / dpr}px`;
              canvas.style.height = `${sh / dpr}px`;
              ctx.drawImage(source, 0, sy, sw, sh, 0, 0, sw, sh);
            });
          }
        } else {
          // canvas（DPR≤2，位图放大、CSS 尺寸保持逻辑像素）
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext("2d");
          if (canvas && ctx) {
            canvas.width = Math.floor(viewport.width * dpr);
            canvas.height = Math.floor(viewport.height * dpr);
            canvas.style.width = `${Math.floor(viewport.width)}px`;
            canvas.style.height = `${Math.floor(viewport.height)}px`;

            renderRef.current?.cancel();
            const task = page.render({
              canvas: null,
              canvasContext: ctx,
              viewport,
              transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
            });
            renderRef.current = task;
            await task.promise;
            if (renderRef.current === task) renderRef.current = null;
          }
        }
        if (cancelled) return;
        if (source) {
          source.width = 0;
          source.height = 0;
          source = null;
        }

        // ── 文本层：透明覆盖，提供选中/复制与查找定位 ─────────
        if (cutMode) {
          const content = await page.getTextContent();
          if (cancelled) return;
          const all: HTMLElement[] = [];
          const slices = hostRef.current?.querySelectorAll<HTMLElement>(".pdf-slice") ?? [];
          for (const slice of slices) {
            const host = slice.querySelector<HTMLElement>(".textLayer");
            if (!host) continue;
            const top = Number(slice.dataset.sliceTop ?? 0) * scale;
            const bottom = Number(slice.dataset.sliceBottom ?? 0) * scale;
            const items = content.items.filter((item) => {
              if (!("str" in item)) return false;
              const ty = Util.transform(viewport.transform, item.transform)[5];
              return ty > top - 2 && ty <= bottom + 2;
            });
            host.replaceChildren();
            if (items.length === 0) continue;
            const layer = new TextLayer({
              textContentSource: { ...content, items },
              container: host,
              viewport,
            });
            layers.push(layer);
            await layer.render();
            if (cancelled) return;
            all.push(...layer.textDivs);
          }
          divsRef.current = all;
          setTextTick((t) => t + 1);
          onTextRendered(pageNo);
        } else {
          const host = textRef.current;
          if (host) {
            host.replaceChildren();
            const layer = new TextLayer({
              textContentSource: page.streamTextContent(),
              container: host,
              viewport,
            });
            layers.push(layer);
            await layer.render();
            if (cancelled) return;
            divsRef.current = layer.textDivs.slice();
            setTextTick((t) => t + 1);
            onTextRendered(pageNo);
          }
        }

        // 链接热区
        const anns = (await page.getAnnotations({ intent: "display" })) as RawLink[];
        if (cancelled) return;
        const boxes: LinkBox[] = [];
        anns.forEach((a, i) => {
          if (a.subtype !== "Link" || !Array.isArray(a.rect) || a.rect.length < 4) return;
          const url = typeof a.url === "string" ? a.url : null;
          if (!url && a.dest == null) return;
          const p0 = viewport.convertToViewportPoint(a.rect[0], a.rect[1]) as number[];
          const p1 = viewport.convertToViewportPoint(a.rect[2], a.rect[3]) as number[];
          const left = Math.min(p0[0], p1[0]);
          const top = Math.min(p0[1], p1[1]);
          const width = Math.abs(p1[0] - p0[0]);
          const height = Math.abs(p1[1] - p0[1]);
          if (width < 1 || height < 1) return;
          boxes.push({ key: `${pageNo}-${i}`, left, top, width, height, link: { url, dest: a.dest } });
        });
        setLinks(boxes);
      } catch (e) {
        if (cancelled) return;
        if ((e as { name?: string })?.name === "RenderingCancelledException") return;
        console.warn("[pdf render]", pageNo, e);
      }
    })();

    return () => {
      cancelled = true;
      if (renderRef.current) {
        renderRef.current.cancel();
        renderRef.current = null;
      }
      for (const layer of layers) layer.cancel();
    };
  }, [doc, pageNo, scale, visible, onTextRendered, cutKey, cutMode, size?.h]);

  // 查找高亮：查询或当前项变化时重画
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    applyFindMarks(host, divsRef.current, findQuery, findCurOcc);
  }, [findQuery, findCurOcc, textTick]);

  const w = (size?.w ?? baseW) * scale;
  const h = (size?.h ?? baseH) * scale;
  const hostStyle = {
    width: w,
    ...(cutMode ? null : { height: h }),
    "--total-scale-factor": scale,
  } as CSSProperties;
  const segments = cutMode ? pageSegments(cuts ?? [], size?.h ?? baseH) : [];

  // M1-4：Ctrl/⌘+点击 → 反向 synctex 跳转（CSS 像素 ÷ scale = pt；y 自页顶向下）
  // 落在链接热区上时让位给链接点击（热区是 button，会冒泡到这里）
  const onPageMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey) || !onSyncClick) return;
    if ((e.target as HTMLElement | null)?.closest(".pv-link")) return;
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const xPt = (e.clientX - rect.left) / scale;
    const yPt = (e.clientY - rect.top) / scale;
    onSyncClick(pageNo, xPt, yPt);
    e.preventDefault();
  };

  // 切页后 y 不再与宿主顶部线性对应：每段各自换算页内坐标
  const onSliceMouseDown = (e: MouseEvent<HTMLDivElement>, sliceTop: number) => {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey) || !onSyncClick) return;
    if ((e.target as HTMLElement | null)?.closest(".pv-link")) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const xPt = (e.clientX - rect.left) / scale;
    const yPt = sliceTop + (e.clientY - rect.top) / scale;
    onSyncClick(pageNo, xPt, yPt);
    e.preventDefault();
  };

  if (cutMode) {
    return (
      <div
        ref={hostRef}
        className="pdf-page pdf-page-cut"
        data-page={pageNo}
        style={hostStyle}
        aria-label={`第 ${pageNo} 页`}
      >
        {segments.map((seg, i) => {
          if (seg.cut) {
            return (
              <div className="pdf-cut-insert" key={`cut-${i}`} data-cut-top={seg.top}>
                {seg.cut.content}
              </div>
            );
          }
          const topPx = seg.top * scale;
          const bottomPx = seg.bottom * scale;
          const sliceLinks = links.filter((b) => b.top + b.height > topPx && b.top < bottomPx);
          const hTop = highlight ? highlight.y * scale : 0;
          const hBottom = highlight ? (highlight.y + highlight.h) * scale : 0;
          const showHighlight =
            !!highlight && hBottom > topPx && hTop < bottomPx;
          return (
            <div
              className="pdf-slice"
              key={`slice-${i}`}
              data-slice-top={seg.top}
              data-slice-bottom={seg.bottom}
              style={{ width: w, height: bottomPx - topPx }}
              title={onSyncClick ? "Ctrl+点击：跳转到源码对应位置" : undefined}
              onMouseDown={onSyncClick ? (e) => onSliceMouseDown(e, seg.top) : undefined}
            >
              <canvas className="pdf-canvas" />
              <div
                className="textLayer"
                style={{
                  position: "absolute",
                  left: 0,
                  top: -topPx,
                  width: w,
                  height: h,
                }}
              />
              {showHighlight && highlight ? (
                <div
                  className="pv-sync-mark"
                  style={{
                    left: highlight.x * scale,
                    top: highlight.y * scale - topPx,
                    width: Math.max(highlight.w, 2) * scale,
                    height: Math.max(highlight.h, 10) * scale,
                  }}
                />
              ) : null}
              {sliceLinks.map((b) => (
                <button
                  key={b.key}
                  type="button"
                  className="pv-link"
                  style={{
                    left: b.left,
                    top: b.top - topPx,
                    width: b.width,
                    height: b.height,
                  }}
                  title={b.link.url ?? "跳转到目标页"}
                  onClick={() => onLink(b.link)}
                />
              ))}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div
      ref={hostRef}
      className="pdf-page"
      data-page={pageNo}
      style={hostStyle}
      aria-label={`第 ${pageNo} 页`}
      title={onSyncClick ? "Ctrl+点击：跳转到源码对应位置" : undefined}
      onMouseDown={onPageMouseDown}
    >
      <canvas ref={canvasRef} className="pdf-canvas" />
      <div ref={textRef} className="textLayer" />
      {highlight && (
        <div
          className="pv-sync-mark"
          style={{
            left: highlight.x * scale,
            top: highlight.y * scale,
            width: Math.max(highlight.w, 2) * scale,
            // 零高盒子（字符级标记）给一个可见的行高
            height: Math.max(highlight.h, 10) * scale,
          }}
        />
      )}
      {links.map((b) => (
        <button
          key={b.key}
          type="button"
          className="pv-link"
          style={{ left: b.left, top: b.top, width: b.width, height: b.height }}
          title={b.link.url ?? "跳转到目标页"}
          onClick={() => onLink(b.link)}
        />
      ))}
      {children}
    </div>
  );
}

export default PdfPageView;
