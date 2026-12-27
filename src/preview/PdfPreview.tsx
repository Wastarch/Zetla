// M0-10 / M0-10b · 右侧 PDF 预览
// 连续滚动 / 翻页、单列 / 双列、Ctrl+滚轮缩放、文本层（复制）、查找、缩略图、目录、链接
// M1-4：synctex 正向高亮（store.pdfSync → 滚动定位 + 闪现）与 Ctrl+点击反向跳转
// 加载链路：compile_finished(ok) → store.previewPdf/rev → usePdfDoc（asset 协议 + no-store）
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { useAppStore } from "@/core/store";
import { useSettingsStore } from "@/core/settings";
import { base as fileBase } from "@/project/useProject";
import { useBuffersStore } from "@/editor/useBuffers";
import { Icon } from "@/ui/Icon";
import { MenuItem } from "@/ui/kit";
import { initReviewBridge, useReviewStore } from "@/diff/reviewStore";
import type { DiffEndpoint } from "@/types/diff";
import { sessionMatchesPreview, pageDiffCuts, type DiffCut } from "./diffStreamModel";
import { DiffCutCards, PdfDiffToolbar } from "./PdfDiffStream";
import "./pdfDiffStream.css";
import { usePdfDoc } from "./usePdfDoc";
import { usePdfFind } from "./pdfFind";
import { openExternal, resolveDestPage, type PageLink } from "./pdfNav";
import { jumpToSourceFromPdf } from "./syncTex";
import { PdfPageView } from "./PdfPageView";
import { PdfFindBar } from "./PdfFindBar";
import { PdfSidebar, type SideTab } from "./PdfSidebar";

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 4;
const PAGE_GAP = 18;
/** .pdf-scroll 左右 padding 合计 */
const SCROLL_PAD_X = 40;
/** .pdf-scroll 上下 padding 合计（22 + 40） */
const SCROLL_PAD_Y = 62;
const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
/** PDF 侧栏（缩略图/目录）宽度范围，与 Rust config 的钳制一致 */
const SIDE_MIN = 110;
const SIDE_MAX = 380;
/** 侧栏展开时给右侧 PDF 区留的最小宽度 */
const SIDE_PDF_MIN = 160;

type Zoom = { kind: "fit-width" } | { kind: "fit-page" } | { kind: "custom"; scale: number };
type Layout = "single" | "double";

const previewPages = new Map<string, number>();

export function PdfPreview({
  style,
  path,
  rev,
}: {
  style?: CSSProperties;
  /** 标签页复用：传入时优先用它（与右侧预览 store 解耦）；省略则读全局预览 */
  path?: string;
  /** 标签页复用时手动指定的加载计数（省略=0，不随同路径重编译刷新） */
  rev?: number;
}) {
  const storePdfPath = useAppStore((s) => s.previewPdf);
  const storeRev = useAppStore((s) => s.previewRev);
  const compileStatus = useAppStore((s) => s.compileStatus);
  const togglePreview = useAppStore((s) => s.togglePreview);
  const pvSideWidth = useAppStore((s) => s.pvSideWidth);
  // M1-4：synctex 正向跳转目标（源码 Ctrl+点击写入）
  const pdfSync = useAppStore((s) => s.pdfSync);
  // M1-18c：实时预览重编译后的静默锚定目标（只滚动、不闪高亮）
  const pdfAnchor = useAppStore((s) => s.pdfAnchor);
  const [layout, setLayout] = useState<Layout>("single");
  const [paged, setPaged] = useState(false);

  // 差异模式：左侧打开「差异审阅」buffer 且会话属于当前文件时，右侧预览显示排版差异流。
  // 会话由 DiffTab 建立（startSession / 精算事件桥），这里只读同一份，不重复拉 hunk / 编译。
  const diffBuffer = useBuffersStore((s) =>
    s.buffers.find((b) => b.path === s.activePath && b.kind === "diff") ?? null,
  );
  // 按 path + endpoint（U2b 再加 sessionId）校验 activeId，避免把上一次的会话或
  // v1 提交源码 diff 误显示成排版差异流。提交对照端点必须直接读载荷，不能从 staged 猜。
  const diffEndpoint: DiffEndpoint =
    diffBuffer?.diff?.endpoint ??
    (diffBuffer?.diff?.staged ? "index-vs-head" : "worktree-vs-head");
  const diffMatch = diffBuffer?.diff
    ? {
        path: diffBuffer.diff.path,
        endpoint: diffEndpoint,
        commit: diffBuffer.diff.commit,
        sessionId: diffBuffer.diff.sessionId,
      }
    : null;
  const diffSession = useReviewStore((s) => {
    const session = s.activeId ? s.sessions[s.activeId] ?? null : null;
    return sessionMatchesPreview(session, diffMatch) ? session : null;
  });
  const dirty = useBuffersStore((s) => s.dirtyCount());
  // 只有翻页模式需要外壳跟着改动跳页；连续模式下卡片自己滚，避免整页树随选中态重渲染
  const selectedDiffHunk = useReviewStore((s) => (paged ? s.selectedHunkId : null));
  // 单一视图：差异会话可用时，after 页在改动带处切开、卡片插进缺口；没有会话就是普通 PDF。
  // 不再有 PDF / 差异切换，也不需要为差异单独保存滚动位置和缩放。
  useEffect(() => {
    // 预览可能先于 DiffTab 挂载，补齐事件桥（幂等）
    initReviewBridge();
  }, []);
  // 标签页模式（path 指定）与右侧预览（store 驱动）解耦；interactive 决定是否支持 synctex 反向跳转
  const interactive = path == null;
  const diffAvailable = interactive && !!diffBuffer && !!diffSession;
  const basePdfPath = path ?? storePdfPath;
  // 合成排版流的页面与 region/crop 必须来自同一份 after 快照。暂存区/提交对照若继续
  // 渲染工作区 PDF，即使锚点完全正确也会套到另一份页面上；worktree 端点也统一走快照，
  // 避免审阅期间外部重编译把页面与已算好的切片坐标拆开。
  const pdfPath =
    diffAvailable && diffSession?.pdfFiles.after ? diffSession.pdfFiles.after : basePdfPath;
  const effectiveRev = pdfPath === basePdfPath ? (path != null ? (rev ?? 0) : storeRev) : 0;

  const { doc, err, loading, reload } = usePdfDoc(pdfPath, effectiveRev);
  const find = usePdfFind(doc);

  // M0-14a：默认缩放来自偏好设置（仅在打开/重载 PDF 时应用）
  const [zoom, setZoom] = useState<Zoom>(() => {
    const d = useSettingsStore.getState().settings.pdf.defaultZoom;
    return d === "fit-width" ? { kind: "fit-width" } : { kind: "custom", scale: Number(d) / 100 };
  });
  const [page, setPage] = useState(1);
  const [side, setSide] = useState<SideTab | "none">("none");
  const [menu, setMenu] = useState<null | "fit" | "view">(null);
  const [zoomInput, setZoomInput] = useState<string>(() => {
    const d = useSettingsStore.getState().settings.pdf.defaultZoom;
    return d === "fit-width" ? "100" : d;
  });
  const [pageInput, setPageInput] = useState("1");
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);

  const [viewSize, setViewSize] = useState({ w: 432, h: 640 });
  const [baseSize, setBaseSize] = useState<{ w: number; h: number } | null>(null);
  const [renderTick, setRenderTick] = useState(0);
  const [sideDragging, setSideDragging] = useState(false);
  // M1-4：正向高亮（pt 坐标）+ 翻页模式下等待目标页渲染落地的挂起目标
  const [syncMark, setSyncMark] = useState<
    { page: number; x: number; y: number; w: number; h: number } | null
  >(null);
  const pendingSyncRef = useRef<{ page: number; x: number; y: number; w: number; h: number } | null>(
    null,
  );

  const rootRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sideDragRef = useRef(false);
  const viewMenuRef = useRef<HTMLDivElement | null>(null);
  const wantScrollRef = useRef(false);
  const hoverRef = useRef(false);
  const lastSideRef = useRef<SideTab>("thumbs");
  const scaleRef = useRef(1);
  const anchorRef = useRef<{ rx: number; ry: number; cx: number; cy: number } | null>(null);
  const scrollRafRef = useRef(false);
  const pendingScrollRef = useRef(false);

  const numPages = doc?.numPages ?? 0;

  // 视图菜单：默认与按钮左对齐；面板过窄时只左移最少距离，避免超出面板右缘
  useLayoutEffect(() => {
    if (menu !== "view") return;
    const m = viewMenuRef.current;
    if (!m) return;
    const bound = (rootRef.current?.getBoundingClientRect().right ?? window.innerWidth) - 8;
    m.style.left = "0px";
    const over = m.getBoundingClientRect().right - bound;
    if (over > 0) m.style.left = `${-over}px`;
  }, [menu]);

  // 页面基准尺寸（用首页；同理适用于同尺寸文档）与页码夹取
  useEffect(() => {
    if (!doc) {
      setBaseSize(null);
      setPage(1);
      return;
    }
    let cancelled = false;
    void doc
      .getPage(1)
      .then((p) => {
        if (cancelled) return;
        const vp = p.getViewport({ scale: 1 });
        setBaseSize({ w: vp.width, h: vp.height });
        setPage((n) => Math.min(Math.max(n, 1), doc.numPages));
      })
      .catch(() => {
        /* 页面读取失败时由渲染层兜底 */
      });
    return () => {
      cancelled = true;
    };
  }, [doc]);

  // 可分配视口尺寸
  useEffect(() => {
    if (!scrollEl) return;
    const update = () => setViewSize({ w: scrollEl.clientWidth, h: scrollEl.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [scrollEl]);

  const scale = useMemo(() => {
    if (!baseSize) return 1;
    const cols = layout === "double" ? 2 : 1;
    const availW = Math.max(80, viewSize.w - SCROLL_PAD_X);
    const availH = Math.max(80, viewSize.h - SCROLL_PAD_Y);
    const fitW = (availW - PAGE_GAP * (cols - 1)) / (baseSize.w * cols);
    const fitH = (availH - PAGE_GAP * (cols - 1)) / (baseSize.h * cols);
    const raw =
      zoom.kind === "custom"
        ? zoom.scale
        : zoom.kind === "fit-width"
          ? fitW
          : Math.min(fitW, fitH);
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, raw));
  }, [baseSize, zoom, layout, viewSize]);
  scaleRef.current = scale;

  const jumpTo = useCallback(
    (n: number) => {
      if (!doc) return;
      let target = Math.min(Math.max(Math.round(n), 1), doc.numPages);
      if (paged && layout === "double") target = target % 2 === 0 ? target - 1 : target;
      setPage(target);
      if (paged) return;
      const el = scrollEl?.querySelector<HTMLElement>(`[data-page="${target}"]`);
      el?.scrollIntoView({ block: "start" });
    },
    [doc, paged, layout, scrollEl],
  );

  const restoredPath = useRef<string | null>(null);
  useEffect(() => {
    if (!pdfPath) { restoredPath.current = null; return; }
    if (!doc || !baseSize || !scrollEl || loading || restoredPath.current === pdfPath) return;
    restoredPath.current = pdfPath;
    jumpTo(previewPages.get(pdfPath) ?? 1);
  }, [pdfPath, doc, baseSize, scrollEl, loading, jumpTo]);
  useEffect(() => {
    if (pdfPath && doc && !loading && restoredPath.current === pdfPath) {
      return () => { previewPages.set(pdfPath, page); };
    }
  }, [pdfPath, doc, loading, page]);

  // 连续模式下滚动时同步当前页
  const onScroll = () => {
    if (!scrollEl || paged || scrollRafRef.current) return;
    scrollRafRef.current = true;
    requestAnimationFrame(() => {
      scrollRafRef.current = false;
      if (paged || !scrollEl) return;
      const mid = scrollEl.getBoundingClientRect().top + scrollEl.clientHeight * 0.45;
      let best = 1;
      const list = scrollEl.querySelector(".pdf-pages")?.children;
      if (list && list.length > 0) {
        // 用 offsetTop 二分，避免大文档逐页 getBoundingClientRect
        const y = scrollEl.scrollTop + scrollEl.clientHeight * 0.45;
        let lo = 0;
        let hi = list.length - 1;
        while (lo <= hi) {
          const midIdx = (lo + hi) >> 1;
          const child = list[midIdx] as HTMLElement;
          if (child.offsetTop <= y) {
            best = Number(child.dataset.page) || best;
            lo = midIdx + 1;
          } else {
            hi = midIdx - 1;
          }
        }
      } else {
        scrollEl.querySelectorAll<HTMLElement>("[data-page]").forEach((el) => {
          if (el.getBoundingClientRect().top <= mid) best = Number(el.dataset.page);
        });
      }
      setPage((p) => (p === best ? p : best));
    });
  };

  // Ctrl+滚轮缩放：指针锚定（capture 阶段避免被 React 被动监听吞掉）
  useEffect(() => {
    if (!scrollEl) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const rect = scrollEl.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      anchorRef.current = {
        rx: scrollEl.scrollWidth > 0 ? (scrollEl.scrollLeft + cx) / scrollEl.scrollWidth : 0,
        ry: scrollEl.scrollHeight > 0 ? (scrollEl.scrollTop + cy) / scrollEl.scrollHeight : 0,
        cx,
        cy,
      };
      const next = Math.min(
        ZOOM_MAX,
        Math.max(ZOOM_MIN, scaleRef.current * Math.exp(-e.deltaY * 0.0015)),
      );
      setZoom({ kind: "custom", scale: Number(next.toFixed(3)) });
    };
    scrollEl.addEventListener("wheel", onWheel, { passive: false });
    return () => scrollEl.removeEventListener("wheel", onWheel);
  }, [scrollEl]);

  // 缩放后恢复指针处的相对位置
  useLayoutEffect(() => {
    const a = anchorRef.current;
    if (!a || !scrollEl) return;
    anchorRef.current = null;
    scrollEl.scrollLeft = a.rx * scrollEl.scrollWidth - a.cx;
    scrollEl.scrollTop = a.ry * scrollEl.scrollHeight - a.cy;
  }, [scale, scrollEl]);

  // Ctrl+F：指针在预览内（或焦点在预览内）时打开 PDF 查找
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
      if (e.defaultPrevented) return;
      if (!hoverRef.current && !rootRef.current?.contains(document.activeElement)) return;
      e.preventDefault();
      find.setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [find.setOpen]);

  // 查找导航：切到命中页（连续模式滚动过去 → 懒渲染 → 再定位具体命中）
  useEffect(() => {
    if (!find.open || !wantScrollRef.current) return;
    const m = find.matches[find.current];
    if (m && m.page !== page) jumpTo(m.page);
  }, [find.current, find.matches, find.open, page, jumpTo]);

  useEffect(() => {
    if (!wantScrollRef.current) return;
    const el = scrollEl?.querySelector<HTMLElement>(".pv-hit.cur");
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    wantScrollRef.current = false;
  }, [find.current, renderTick, scrollEl]);

  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  // M1-4：synctex 正向跳转目标到达 —— 文档未就绪先挂起（预览刚展开/PDF 加载中）；
  // 目标页已挂载（连续模式/同页）直接落地；翻页模式目标页未挂载时先跳页，
  // 由下方 effect 等页面挂载后消费
  useEffect(() => {
    if (!interactive || !pdfSync) return;
    const t = {
      page: pdfSync.page,
      x: pdfSync.x,
      y: pdfSync.y,
      w: pdfSync.w,
      h: pdfSync.h,
    };
    if (!doc) {
      pendingSyncRef.current = t;
      return;
    }
    const mounted = !!scrollEl?.querySelector(`[data-page="${t.page}"]`);
    if (mounted || !paged) {
      setSyncMark(t);
    } else {
      pendingSyncRef.current = t;
      jumpTo(t.page);
    }
  }, [pdfSync, doc, paged, jumpTo, scrollEl]);

  // 翻页模式/文档延迟就绪：目标页挂载即落地高亮
  useEffect(() => {
    const t = pendingSyncRef.current;
    if (!interactive || !t || !doc) return;
    if (!scrollEl?.querySelector(`[data-page="${t.page}"]`)) return;
    pendingSyncRef.current = null;
    setSyncMark(t);
  }, [doc, page, renderTick, scrollEl]);

  // 高亮滚动到视口中央，1.6s 后清除（与 CSS 淡出动画同步）
  useEffect(() => {
    if (!syncMark || !scrollEl) return;
    const raf = requestAnimationFrame(() => {
      scrollEl
        .querySelector<HTMLElement>(`[data-page="${syncMark.page}"] .pv-sync-mark`)
        ?.scrollIntoView({ block: "center" });
    });
    const timer = window.setTimeout(() => setSyncMark(null), 1600);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [syncMark, scrollEl]);

  // 从翻页切回连续滚动时，滚到当前页（否则画面回到第一页而页码还停在原处）
  useEffect(() => {
    if (!pendingScrollRef.current || paged || !doc) return;
    pendingScrollRef.current = false;
    requestAnimationFrame(() => jumpTo(page));
  }, [paged, doc, page, jumpTo]);

  // M1-18c：实时预览静默锚定——新 PDF 就绪（loading 结束）后把光标所在行滚到视口上部。
  // 与 pdfSync 的区别：不闪现高亮、不设 1.6s 定时器；每个 anchor.seq 只应用一次，
  // 之后用户正常滚动/缩放不会被反复拽回。
  const appliedAnchorSeqRef = useRef(0);
  useEffect(() => {
    if (!interactive || !pdfAnchor || !doc || loading) return;
    if (appliedAnchorSeqRef.current === pdfAnchor.seq) return;
    if (paged) {
      // 翻页模式下按页定位（页内 y 不追，避免连翻页抖动）；同页时 jumpTo 是空操作
      appliedAnchorSeqRef.current = pdfAnchor.seq;
      jumpTo(pdfAnchor.page);
      return;
    }
    // 新 doc 刚挂载时页面元素可能尚未布局完，下一帧再定位；定位失败则不记为已应用（等下次就绪重试）
    const raf = requestAnimationFrame(() => {
      const el = scrollEl?.querySelector<HTMLElement>(`[data-page="${pdfAnchor.page}"]`);
      if (!el || !scrollEl) return;
      // 目标行放到视口上方约 24px 处；y 为 pt（scale=1），需乘当前缩放
      scrollEl.scrollTop = Math.max(0, el.offsetTop + pdfAnchor.y * scaleRef.current - 24);
      appliedAnchorSeqRef.current = pdfAnchor.seq;
    });
    return () => cancelAnimationFrame(raf);
    // 故意不依赖 page/scale：仅 anchor 变化或新 PDF 就绪时应用一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfAnchor, doc, loading, interactive, paged, scrollEl, jumpTo]);

  // 双页翻页时对齐到跨页起始页（奇数）
  useEffect(() => {
    if (paged && layout === "double" && page > 1 && page % 2 === 0) setPage(page - 1);
  }, [paged, layout, page]);

  // 侧栏宽度拖拽：与 App 的 .resizer 一致（window 监听，body 加 col-resizing）
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!sideDragRef.current) return;
      const el = bodyRef.current;
      if (!el) return;
      // 面板过窄时先保 PDF 区最小宽度
      const max = Math.max(SIDE_MIN, Math.min(SIDE_MAX, el.clientWidth - SIDE_PDF_MIN));
      const w = Math.round(e.clientX - el.getBoundingClientRect().left);
      useAppStore.setState({ pvSideWidth: Math.min(max, Math.max(SIDE_MIN, w)) });
    };
    const onUp = () => {
      if (!sideDragRef.current) return;
      sideDragRef.current = false;
      setSideDragging(false);
      document.body.classList.remove("col-resizing");
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const startSideResize = useCallback(() => {
    sideDragRef.current = true;
    setSideDragging(true);
    document.body.classList.add("col-resizing");
  }, []);

  // 菜单点外部关闭
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest(".pv-menu, .pv-menu-btn")) setMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [menu]);

  const onTextRendered = useCallback(() => setRenderTick((t) => t + 1), []);

  const currentMatch = find.matches[find.current] ?? null;

  const pages = useMemo(() => {
    if (!doc) return [];
    if (!paged) return Array.from({ length: doc.numPages }, (_, i) => i + 1);
    const start = layout === "double" ? (page % 2 === 0 ? page - 1 : page) : page;
    const out = [start];
    if (layout === "double" && start + 1 <= doc.numPages) out.push(start + 1);
    return out;
  }, [doc, paged, layout, page]);

  // 差异会话 → 每页的改动缺口。页宽用第 1 页基准（与 PdfPageView 的 scale 口径一致）；
  // 只有 after 裁图确实存在的改动才挖页，缺图时卡片退到上一处/页首，不破坏页面。
  // 精算完成前不插卡：否则所有 hunk 会先堆到第 1 页页首再跳回原位。
  // 非 TeX / 两侧 PDF 缺失时只保留源码差异，不宣称「排版对照中」。
  const diffPdf = !!diffSession?.pdfFiles.before && !!diffSession?.pdfFiles.after;
  const diffBusy = useReviewStore((s) =>
    diffSession ? !!(s.refining[diffSession.id] || s.preciseBusy[diffSession.id]) : false,
  );
  const diffReady =
    diffPdf &&
    !diffBusy &&
    !!diffSession &&
    (diffSession.meta.stage === "precise" || diffSession.preciseError !== null);
  const diffLabel = diffReady
    ? "原位审阅"
    : !diffPdf
      ? "仅源码差异"
      : diffBusy
        ? "排版对照中…"
        : "排版对照不可用";
  const cutsByPage = useMemo(() => {
    if (!diffAvailable || !diffSession || !doc || !diffReady) return new Map<number, DiffCut[]>();
    return pageDiffCuts(diffSession, baseSize?.w ?? 0, doc.numPages);
  }, [diffAvailable, diffSession, baseSize?.w, doc, diffReady]);

  // 翻页模式：工具条/左侧点选切到改动所在页；连续模式由卡片自己 scrollIntoView
  useEffect(() => {
    if (!paged || !diffAvailable || !selectedDiffHunk) return;
    let target = 0;
    for (const [n, cuts] of cutsByPage) {
      if (cuts.some((cut) => cut.blocks.some((block) => block.hunk.id === selectedDiffHunk))) {
        target = n;
        break;
      }
    }
    if (target > 0) jumpTo(target);
  }, [paged, diffAvailable, selectedDiffHunk, cutsByPage, jumpTo]);

  function zoomBy(dir: 1 | -1) {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number((scale + dir * 0.1).toFixed(2))));
    setZoom({ kind: "custom", scale: next });
  }

  // 侧栏：单个开合按钮，记住上次停留的 tab
  function pickSide(t: SideTab) {
    lastSideRef.current = t;
    setSide(t);
  }

  function toggleSide() {
    setSide((s) => (s === "none" ? lastSideRef.current : "none"));
  }

  function openZoomMenu() {
    setZoomInput(String(Math.round(scale * 100)));
    setMenu((m) => (m === "fit" ? null : "fit"));
  }

  function commitPageInput() {
    const n = Number.parseInt(pageInput, 10);
    if (!Number.isFinite(n)) {
      setPageInput(String(page));
      return;
    }
    jumpTo(n);
  }

  function setView(nextPaged: boolean, nextLayout: Layout) {
    if (paged && !nextPaged) pendingScrollRef.current = true;
    setPaged(nextPaged);
    setLayout(nextLayout);
    setMenu(null);
  }

  function gotoMatch(delta: number) {
    if (find.matches.length === 0) return;
    wantScrollRef.current = true;
    find.setCurrent((c) => (c + delta + find.matches.length) % find.matches.length);
  }

  const handleLink = useCallback(
    (link: PageLink) => {
      if (link.url) {
        void openExternal(link.url);
        return;
      }
      if (link.dest != null && doc) {
        void resolveDestPage(doc, link.dest).then((p) => {
          if (p) jumpTo(p);
        });
      }
    },
    [doc, jumpTo],
  );

  const step = paged && layout === "double" ? 2 : 1;
  const sideW = Math.min(SIDE_MAX, Math.max(SIDE_MIN, pvSideWidth));
  const title = basePdfPath ? `PDF 预览 · ${fileBase(basePdfPath)}` : "PDF 预览";
  // stale 仅对普通右侧预览有意义；差异审阅显示的是独立 after 快照，不受主编译状态影响
  const stale = interactive && !diffAvailable && compileStatus === "error" && !!doc;

  return (
    <aside
      className={path != null ? "preview in-tab" : "preview"}
      style={style}
      ref={rootRef}
      aria-label="PDF 预览"
      onMouseEnter={() => {
        hoverRef.current = true;
      }}
      onMouseLeave={() => {
        hoverRef.current = false;
      }}
    >
      <div className="pv-head">
        <Icon name="pdf" style={{ color: "var(--txt-3)" }} />
        <h2 title={basePdfPath ?? undefined}>{title}</h2>
        {diffAvailable && (
          <span
            className="pv-stale"
            title={
              diffReady
                ? "差异卡直接嵌在 PDF 页的改动位置上"
                : diffBusy
                  ? "两侧编译与词级比对进行中"
                  : diffPdf
                    ? "精算没有完成，请查看左侧源码差异"
                    : "该文件没有可对照的排版，请查看左侧源码差异"
            }
          >
            {diffLabel}
          </span>
        )}
        {stale && (
          <span className="pv-stale" title="本次编译失败，显示的是上一次成功的结果">
            未更新
          </span>
        )}
        {path == null && (
          <button type="button" className="ibtn" title="收起预览面板" onClick={togglePreview}>
            <Icon name="panel-right" />
          </button>
        )}
      </div>

      <div className="pv-tools">
        {diffAvailable && diffSession ? (
          <>
            <PdfDiffToolbar session={diffSession} />
            <div className="sep" />
          </>
        ) : null}
        <>
        <button
          type="button"
          className={`ibtn${side !== "none" ? " on" : ""}`}
          title={side === "none" ? "展开侧栏（缩略图 / 目录）" : "收起侧栏"}
          aria-expanded={side !== "none"}
          disabled={!doc}
          onClick={toggleSide}
        >
          <Icon name="menu" />
        </button>
        <div className="sep" />
        <button
          type="button"
          className="ibtn"
          title="上一页"
          disabled={!doc || page <= 1}
          onClick={() => jumpTo(page - step)}
        >
          <Icon name="chev" style={{ transform: "rotate(180deg)" }} />
        </button>
        <div className="page-jump">
          <input
            value={pageInput}
            disabled={!doc}
            inputMode="numeric"
            aria-label="页码"
            onChange={(e) => setPageInput(e.target.value)}
            onBlur={commitPageInput}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitPageInput();
                e.currentTarget.blur();
              } else if (e.key === "Escape") {
                setPageInput(String(page));
                e.currentTarget.blur();
              }
            }}
          />
          / <span>{numPages || "—"}</span>
        </div>
        <button
          type="button"
          className="ibtn"
          title="下一页"
          disabled={!doc || page >= numPages}
          onClick={() => jumpTo(page + step)}
        >
          <Icon name="chev" />
        </button>

        <div className="sep" />
        <button type="button" className="ibtn" title="缩小" disabled={!doc} onClick={() => zoomBy(-1)}>
          <Icon name="zoom-out" />
        </button>
        <div className="pv-menu-wrap">
          <button
            type="button"
            className="zoom-val pv-menu-btn"
            title="缩放（Ctrl+滚轮）"
            disabled={!doc}
            onClick={openZoomMenu}
          >
            {Math.round(scale * 100)}%
          </button>
          {menu === "fit" && (
            <div className="pv-menu">
              <MenuItem
                onSelect={() => {
                  setZoom({ kind: "fit-width" });
                  setMenu(null);
                }}
              >
                适合宽度
              </MenuItem>
              <MenuItem
                onSelect={() => {
                  setZoom({ kind: "fit-page" });
                  setMenu(null);
                }}
              >
                适合页面
              </MenuItem>
              <div className="pv-menu-sep" />
              {ZOOM_PRESETS.map((z) => (
                <MenuItem
                  key={z}
                  active={zoom.kind === "custom" && Math.abs(zoom.scale - z) < 0.005}
                  onSelect={() => {
                    setZoom({ kind: "custom", scale: z });
                    setMenu(null);
                  }}
                >
                  {Math.round(z * 100)}%
                </MenuItem>
              ))}
              <div className="pv-menu-sep" />
              <form
                className="pv-zoom-custom"
                onSubmit={(e) => {
                  e.preventDefault();
                  const n = Number(zoomInput);
                  if (!Number.isFinite(n)) return;
                  const s = Math.min(400, Math.max(25, n)) / 100;
                  setZoom({ kind: "custom", scale: s });
                  setMenu(null);
                }}
              >
                <input
                  value={zoomInput}
                  inputMode="numeric"
                  aria-label="自定义缩放百分比"
                  onChange={(e) => setZoomInput(e.target.value)}
                />
                <span>%</span>
                <button type="submit" className="ibtn" title="应用自定义缩放">
                  <Icon name="check" size={13} />
                </button>
              </form>
            </div>
          )}
        </div>
        <button type="button" className="ibtn" title="放大" disabled={!doc} onClick={() => zoomBy(1)}>
          <Icon name="zoom-in" />
        </button>

        <div className="sep" />
        <div className="pv-menu-wrap">
          <button
            type="button"
            className={`ibtn pv-menu-btn${menu === "view" ? " on" : ""}`}
            title="视图"
            disabled={!doc}
            onClick={() => setMenu((m) => (m === "view" ? null : "view"))}
          >
            <Icon name="layout" />
          </button>
          {menu === "view" && (
            <div className="pv-menu" ref={viewMenuRef}>
              {(
                [
                  ["连续滚动 · 单列", false, "single"],
                  ["连续滚动 · 双列", false, "double"],
                  ["翻页 · 单页", true, "single"],
                  ["翻页 · 双页", true, "double"],
                ] as const
              ).map(([label, p, l]) => (
                <MenuItem key={label} active={paged === p && layout === l} onSelect={() => setView(p, l)}>
                  {label}
                </MenuItem>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          className={`ibtn${find.open ? " on" : ""}`}
          title="查找（Ctrl+F）"
          disabled={!doc}
          onClick={() => find.setOpen((o) => !o)}
        >
          <Icon name="search" />
        </button>
        </>
      </div>

      {find.open && (
        <PdfFindBar
          query={find.query}
          onQuery={find.setQuery}
          current={find.matches.length > 0 ? find.current + 1 : 0}
          total={find.matches.length}
          scanning={find.scanning}
          onNext={() => gotoMatch(1)}
          onPrev={() => gotoMatch(-1)}
          onClose={() => find.setOpen(false)}
        />
      )}

      <div className="pv-body" ref={bodyRef}>
        {side !== "none" && doc && (
          <>
            <PdfSidebar
              doc={doc}
              tab={side}
              onTab={pickSide}
              page={page}
              onJump={(p) => jumpTo(p)}
              style={{ width: sideW }}
            />
            <div
              className={`resizer pv-side-resizer${sideDragging ? " dragging" : ""}`}
              title="拖拽调整侧栏宽度"
              onMouseDown={(e) => {
                e.preventDefault();
                startSideResize();
              }}
            />
          </>
        )}

        <div className="pdf-scroll" ref={setScrollEl} onScroll={onScroll}>
          {!pdfPath ? (
            <div className="pdf-empty">
              <Icon name="pdf" size={30} />
              <p>尚无 PDF</p>
              <p className="hint">编译成功后自动加载，或 文件 → 打开 PDF…</p>
            </div>
          ) : err ? (
            <div className="pdf-empty">
              <Icon name="alert" size={26} style={{ color: "var(--err)" }} />
              <p>PDF 加载失败</p>
              <p className="hint">{err}</p>
              <button type="button" className="btn" onClick={reload}>
                重试
              </button>
            </div>
          ) : !doc || !baseSize ? (
            <div className="pdf-empty">
              <p>加载中…</p>
            </div>
          ) : (
            <div className={`pdf-pages ${layout}${paged ? " paged" : ""}`}>
              {pages.map((n) => (
                <PdfPageView
                  key={n}
                  doc={doc}
                  pageNo={n}
                  scale={scale}
                  baseW={baseSize.w}
                  baseH={baseSize.h}
                  scrollRoot={scrollEl}
                  findQuery={find.open ? find.query : ""}
                  findCurOcc={currentMatch && currentMatch.page === n ? currentMatch.occ : null}
                  onLink={handleLink}
                  onTextRendered={onTextRendered}
                  highlight={syncMark && syncMark.page === n ? syncMark : null}
                  onSyncClick={
                    interactive
                      ? (p, x, y) =>
                          void jumpToSourceFromPdf(p, x, y, {
                            pdf: pdfPath,
                            snapshotDir: diffAvailable ? diffSession?.matDirs.after ?? null : null,
                            projectRoot: diffAvailable ? diffSession?.root ?? null : null,
                          })
                      : undefined
                  }
                  cuts={
                    diffAvailable && diffSession && interactive
                      ? cutsByPage.get(n)?.map((cut) => ({
                          top: cut.top,
                          bottom: cut.bottom,
                          content: (
                            <DiffCutCards
                              session={diffSession}
                              blocks={cut.blocks}
                              scale={scale}
                              dirty={dirty}
                            />
                          ),
                        }))
                      : undefined
                  }
                />
              ))}
            </div>
          )}
          {loading && doc && <div className="pdf-loading">更新中…</div>}
        </div>
      </div>
    </aside>
  );
}

export default PdfPreview;
