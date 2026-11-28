// Diff 审阅 · 左栏源码视图（D1）：只读 hunk 行、双列行号、折叠、选中联动入口。
// 数据来自 reviewStore 的 ReviewSession（hunk 由 hunkModel 组装，行号已对齐 git）；
// 本组件不调 Git API，也不持有会话 —— 选中态由父级传入，保证与 PDF 侧联动同一份状态。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chevron } from "@/ui/Chevron";
import { hunkLineOffsets, summarizeHunks } from "./hunkModel";
import { highlightDiffLines, type HighlightSegment } from "./highlight";
import type { DiffLine, ReviewSession, SourceHunk } from "@/types/diff";

const PREFIX: Record<DiffLine["kind"], string> = { removed: "-", added: "+", context: " " };

const KIND_LABEL: Record<SourceHunk["kind"], string> = {
  added: "新增",
  removed: "删除",
  modified: "修改",
};

/** 行文本按侧取（删除行只有旧文本、新增行只有新文本） */
function lineText(line: DiffLine): string | null {
  return line.kind === "removed" ? line.oldText : line.newText;
}

function hunkTitle(hunk: SourceHunk): string {
  const [oldStart, oldCount] = hunk.oldRange;
  const [newStart, newCount] = hunk.newRange;
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

export interface SourceDiffViewProps {
  session: ReviewSession;
  selectedHunkId: string | null;
  /** 选中某个 hunk（D3 起同时驱动右栏 PDF 跳页） */
  onHunkSelect: (id: string) => void;
  /**
   * D4 同步滚动：滚动到某处改动时把「顶边最近的那个 hunk」交给父级选中。
   * 只在用户真的滚动时触发（rAF 节流），不会与父级的自动选中打架。
   */
  onHunkInView?: (id: string) => void;
}

export default function SourceDiffView({
  session,
  selectedHunkId,
  onHunkSelect,
  onHunkInView,
}: SourceDiffViewProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);

  // 换文件 / 换端点 = 换会话：折叠态不能跨会话复用，否则新 hunk 会莫名处于折叠态
  useEffect(() => {
    setCollapsed(new Set());
  }, [session.id]);

  // 一次跑完所有 hunk 的词法（保留 \begin{} 等跨行上下文），再按行切片
  const segmentsByLine = useMemo(() => {
    const bodies = session.hunks.flatMap((hunk) => hunk.lines.map((line) => lineText(line) ?? ""));
    return highlightDiffLines(session.path, bodies);
  }, [session.hunks, session.path]);

  /** hunk.id → 该 hunk 首行在 segmentsByLine 里的下标（折叠时也不能错位） */
  const lineOffsets = useMemo(() => hunkLineOffsets(session.hunks), [session.hunks]);

  const summary = useMemo(() => summarizeHunks(session.hunks), [session.hunks]);

  /** 有任意一行正文缺失（超 4 MiB / 该侧不可得）→ 视图顶部给一次提示，避免误以为文件是空的 */
  const textMissing = useMemo(
    () => session.hunks.some((hunk) => hunk.lines.some((line) => lineText(line) === null)),
    [session.hunks],
  );

  const allCollapsed = session.hunks.length > 0 && collapsed.size >= session.hunks.length;

  /**
   * 滚动联动：取「顶边最接近视口上沿」的 hunk（而不是第一个完全可见的），
   * 这样短 hunk 连续滚过时选中态也会跟着走。
   */
  const handleScroll = useCallback(() => {
    if (!onHunkInView) return;
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      const el = bodyRef.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      let best: string | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const section of el.querySelectorAll<HTMLElement>("[data-hunk-id]")) {
        const dist = Math.abs(section.getBoundingClientRect().top - top - 8);
        if (dist < bestDist) {
          bestDist = dist;
          best = section.dataset.hunkId ?? null;
        }
      }
      if (best && best !== selectedHunkId) onHunkInView(best);
    });
  }, [onHunkInView, selectedHunkId]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    },
    [],
  );

  const toggle = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  if (session.hunks.length === 0) {
    return (
      <div className="diff-pane-empty">
        {session.error ?? "此文件在当前视角没有差异"}
      </div>
    );
  }

  return (
    <div className="source-diff">
      <div className="source-diff-bar">
        <span className="source-diff-sum">
          {summary.hunks} 处改动 · <span className="sum-add">+{summary.added}</span>{" "}
          <span className="sum-del">−{summary.removed}</span>
        </span>
        <span className="source-diff-actions">
          <button
            type="button"
            disabled={allCollapsed}
            title="折叠全部 hunk"
            onClick={() => setCollapsed(new Set(session.hunks.map((hunk) => hunk.id)))}
          >
            全部折叠
          </button>
          <button
            type="button"
            disabled={collapsed.size === 0}
            title="展开全部 hunk"
            onClick={() => setCollapsed(new Set())}
          >
            全部展开
          </button>
        </span>
      </div>
      {textMissing ? (
        <div className="source-diff-warn">文件较大或一侧不可得：仅显示行号与差异位置，正文未载入。</div>
      ) : null}
      <div className="diff-pane-body" ref={bodyRef} onScroll={handleScroll}>
        {session.hunks.map((hunk) => {
          const open = !collapsed.has(hunk.id);
          const selected = hunk.id === selectedHunkId;
          const base = lineOffsets.get(hunk.id) ?? 0;
          return (
            <section
              className={`hunk-block${selected ? " selected" : ""}`}
              key={hunk.id}
              data-hunk-id={hunk.id}
            >
              <div className="hunk-head">
                <button
                  type="button"
                  className="hunk-fold"
                  aria-expanded={open}
                  title={open ? "折叠此 hunk" : "展开此 hunk"}
                  onClick={() => toggle(hunk.id)}
                >
                  <Chevron open={open} size={11} />
                </button>
                <button
                  type="button"
                  className="hunk-pick"
                  title={`${hunkTitle(hunk)} · 点击选中这一处改动`}
                  onClick={() => onHunkSelect(hunk.id)}
                >
                  <span className="hunk-kind" data-kind={hunk.kind}>
                    {KIND_LABEL[hunk.kind]}
                  </span>
                  <span className="hunk-range">{hunkTitle(hunk)}</span>
                </button>
              </div>
              {open
                ? hunk.lines.map((line, i) => {
                    const segments: HighlightSegment[] = segmentsByLine[base + i] ?? [];
                    const text = lineText(line);
                    return (
                      <div
                        className={`diff-line hunk-line ${line.kind}`}
                        key={`${hunk.id}-${i}`}
                        onClick={() => onHunkSelect(hunk.id)}
                      >
                        <span className="diff-no">{line.oldNo ?? ""}</span>
                        <span className="diff-no">{line.newNo ?? ""}</span>
                        <span className="diff-prefix">{PREFIX[line.kind]}</span>
                        <span className="diff-text">
                          {text === null
                            ? ""
                            : segments.length > 0
                              ? segments.map((seg, j) => (
                                  <span className={seg.classes || undefined} key={j}>
                                    {seg.text}
                                  </span>
                                ))
                              : text}
                        </span>
                      </div>
                    );
                  })
                : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
