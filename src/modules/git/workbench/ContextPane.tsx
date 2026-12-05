// Git 工作台 · U0：右栏上下文面板（ContextPane）。
// 职责：页签条（PDF 审阅 / 详情）+ PDF 保活 + 详情占位；宽度沿用 App 的 previewRatio。
// 保活口径：两层都常驻挂载，非当前层用 visibility:hidden（不用 display:none）——
// 这样 PDF 的滚动位置、缩放档位、已加载文档与原位差异卡在切回时都不丢，
// ResizeObserver 也不会在隐藏期间把视口量成 0 而打乱 fit-width 档位。
import { Suspense, lazy, useEffect, type CSSProperties } from "react";
import { Icon } from "@/ui/Icon";
import { PdfPreview } from "@/preview/PdfPreview";
import { useBuffersStore } from "@/editor/useBuffers";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import { contextKeyOf, defaultContextTab } from "./pageModel";
import type { GitPage } from "@/types/git";

const ContextDetails = lazy(() => import("./ContextDetails"));

/** 内嵌 PdfPreview：铺满当前层，不带自己的左边框（由 .ctx-pane 提供） */
const PDF_STYLE: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  minWidth: 0,
  borderLeft: "none",
};

export function ContextPane({ style }: { style?: CSSProperties }) {
  const active = useBuffersStore((s) => s.buffers.find((b) => b.path === s.activePath) ?? null);
  const kind = active?.kind ?? null;
  const page = active?.kind === "git-workbench" ? (active.page as GitPage | undefined) : undefined;

  const tab = useGitWorkbenchStore((s) => s.tab);
  const pinned = useGitWorkbenchStore((s) => s.pinned);
  const syncContext = useGitWorkbenchStore((s) => s.syncContext);
  const setTab = useGitWorkbenchStore((s) => s.setTab);
  const togglePinned = useGitWorkbenchStore((s) => s.togglePinned);

  const contextKey = contextKeyOf(kind, page);
  const fallback = defaultContextTab(kind, page);

  // auto-follow：页面（kind + page）变化 → 换默认页签并解锁；同页面内未锁定时跟随默认
  useEffect(() => {
    syncContext(contextKey, fallback);
  }, [contextKey, fallback, syncContext]);

  const showPdf = tab === "pdf";
  const showDetails = tab === "details";

  return (
    <aside className="ctx-pane" style={style} aria-label="上下文面板">
      <div className="ctx-tabs" role="tablist" aria-label="上下文面板页签">
        <button
          type="button"
          role="tab"
          aria-selected={showPdf}
          className={`ctx-tab${showPdf ? " on" : ""}`}
          title="PDF 审阅（原位差异卡 / 缩放 / 页面定位）"
          onClick={() => setTab("pdf")}
        >
          <Icon name="pdf" size={13} />
          <span>审阅</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={showDetails}
          className={`ctx-tab${showDetails ? " on" : ""}`}
          title="详情（随当前页面自动跟随）"
          onClick={() => setTab("details")}
        >
          <Icon name="list" size={13} />
          <span>详情</span>
        </button>
        <button
          type="button"
          className={`ctx-pin${pinned ? " on" : ""}`}
          aria-pressed={pinned}
          title={pinned ? "已固定：切换页面不自动换页签" : "固定当前页签（切换页面不自动跟随）"}
          onClick={togglePinned}
        >
          <Icon name="pin" size={12} />
        </button>
      </div>

      <div className="ctx-body">
        <div className={`ctx-layer${showPdf ? "" : " is-hidden"}`} aria-hidden={!showPdf}>
          <PdfPreview style={PDF_STYLE} />
        </div>
        <div className={`ctx-layer${showDetails ? "" : " is-hidden"}`} aria-hidden={!showDetails}>
          {showDetails && (
            <Suspense fallback={<div className="side-loading">加载详情…</div>}>
              <ContextDetails kind={kind} page={page} />
            </Suspense>
          )}
        </div>
      </div>
    </aside>
  );
}

export default ContextPane;
