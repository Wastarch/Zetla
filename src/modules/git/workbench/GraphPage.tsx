// Git 工作台 · V2：图谱页（页面头 / 工具栏 / 引用轨 / 虚拟滚动 lane 图 / 键盘操作）。
// 选中提交写 gitWorkbenchStore.selection，详情由右栏 ContextPane 渲染；分页与过滤逻辑沿用 U2。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { bus } from "@/core/bus";
import { useSettingsStore } from "@/core/settings";
import { BusEvents } from "@/ipc/events";
import { gitApi } from "@/ipc/invoke";
import { useProjectStore, notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu } from "@/ui/InsertCtxMenu";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { laneColor, layoutGraph } from "../graphLayout";
import GraphRail from "./GraphRail";
import { moveSelection, searchLoadedCommits } from "./commitActionModel.ts";
import { clearCommitSelection, openCommitDiff, selectCommit } from "./commitActions.ts";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import {
  clampColumn,
  fitColumnWidth,
  rowCenterY,
  visibleRange,
  type GraphColumnKey,
  type GraphColumns,
} from "../graphVirtual";
import { parseCommitDetail, parseDecorations, parseLog } from "../logModel";
import type { GitLogEntry, GitMutatedPayload, GitRefBadge } from "@/types/git";

const PAGE_SIZE = 200;
const ROW_H = 30;
const LANE_X = 18;
const LANE_STEP = 22;
const SHOW_REMOTE_KEY = "zetla.git.graph.showRemote";
const REF_KEY = "zetla.git.graph.ref";
const COLUMNS_KEY = "zetla.git.graph.columns";

const DEFAULT_COLUMNS: GraphColumns = { date: 76, author: 84, oid: 62 };

function loadColumns(): GraphColumns {
  try {
    const raw = localStorage.getItem(COLUMNS_KEY);
    if (!raw) return DEFAULT_COLUMNS;
    const parsed = JSON.parse(raw) as Partial<GraphColumns>;
    return {
      date: clampColumn(parsed.date, DEFAULT_COLUMNS.date),
      author: clampColumn(parsed.author, DEFAULT_COLUMNS.author),
      oid: clampColumn(parsed.oid, DEFAULT_COLUMNS.oid),
    };
  } catch {
    return DEFAULT_COLUMNS;
  }
}

function formatDate(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleDateString("zh-CN", { year: "2-digit", month: "2-digit", day: "2-digit" });
}

function badgeTitle(badge: GitRefBadge): string {
  switch (badge.kind) {
    case "head":
      return "HEAD（当前检出）";
    case "branch":
      return `本地分支：${badge.name}`;
    case "remote":
      return `远程分支：${badge.name}`;
    case "tag":
      return `标签：${badge.name}`;
  }
}

export default function GraphPage() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const [scope, setScope] = useState<"head" | "all">("all");
  const [showRemote, setShowRemote] = useState(() => {
    try {
      return localStorage.getItem(SHOW_REMOTE_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const [refFilter, setRefFilter] = useState(() => {
    try {
      return localStorage.getItem(REF_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<GitLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [branchCtx, setBranchCtx] = useState<{ x: number; y: number; name: string } | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const mode = useSettingsStore((s) => s.effectiveTheme);
  const [columns, setColumns] = useState<GraphColumns>(loadColumns);
  const columnsRef = useRef(columns);
  const [viewport, setViewport] = useState({ top: 0, height: 600 });
  const [containerWidth, setContainerWidth] = useState(900);
  const resizeRef = useRef<{ key: keyof GraphColumns; startX: number; startW: number } | null>(null);

  const generationRef = useRef(0);
  const loadingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const refs = useGitRepoStore((s) => s.refs.data) ?? [];
  const snapshot = useGitRepoStore((s) => s.status.data);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const selected = selection?.kind === "commit" ? selection.id : null;

  const search = useMemo(() => searchLoadedCommits(entries, query), [entries, query]);
  const shown = search.entries;
  const selectedIndex = useMemo(
    () => (selected ? shown.findIndex((e) => e.oid === selected) : -1),
    [shown, selected],
  );

  const rows = useMemo(() => layoutGraph(shown), [shown]);
  const laneCount = useMemo(
    () => rows.reduce((max, r) => Math.max(max, r.lane + 1, r.activeAfter.length), 1),
    [rows],
  );
  const graphWidth = LANE_X + laneCount * LANE_STEP + 12;
  const gridColumns = `minmax(90px, 1fr) ${columns.date}px ${columns.author}px ${columns.oid}px`;
  const columnBudget = Math.max(3 * 40, containerWidth - graphWidth - 90 - 3 * 8 - 2 * 10);
  const range = visibleRange(viewport.top, viewport.height, rows.length, ROW_H);
  const visible = useMemo(
    () =>
      Array.from({ length: Math.max(0, range.end - range.start) }, (_, i) => ({
        index: range.start + i,
        row: rows[range.start + i]!,
        entry: shown[range.start + i]!,
      })),
    [rows, shown, range.start, range.end],
  );

  useEffect(() => {
    initGitRepoBridge();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    void useGitRepoStore.getState().ensure("refs");
    void useGitRepoStore.getState().ensure("status");
  }, [root, detect?.available]);

  useEffect(() => {
    try {
      localStorage.setItem(SHOW_REMOTE_KEY, showRemote ? "1" : "0");
    } catch {
      /* 隐私模式下 localStorage 不可用时忽略 */
    }
  }, [showRemote]);

  useEffect(() => {
    try {
      if (refFilter) localStorage.setItem(REF_KEY, refFilter);
      else localStorage.removeItem(REF_KEY);
    } catch {
      /* 隐私模式下不可用则忽略 */
    }
  }, [refFilter]);

  useEffect(() => {
    const slot = useGitRepoStore.getState().refs;
    if (!refFilter || !slot.loaded || slot.loading) return;
    if (!refs.some((item) => item.full === refFilter)) setRefFilter("");
  }, [refFilter, refs]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setViewport((v) => ({ ...v, height: entry.contentRect.height }));
      setContainerWidth(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [detect?.available, root, error]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
    setViewport((v) => ({ ...v, top: 0 }));
  }, [root, scope, showRemote, refFilter, query, revision]);

  const onResizeDown = (key: GraphColumnKey, e: ReactPointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = { key, startX: e.clientX, startW: columns[key] };
  };
  const onResizeMove = (e: ReactPointerEvent<HTMLElement>) => {
    const st = resizeRef.current;
    if (!st) return;
    const delta = e.clientX - st.startX;
    const next = fitColumnWidth(columnsRef.current, st.key, st.startW + delta, columnBudget);
    columnsRef.current = next;
    setColumns(next);
  };
  const onResizeUp = () => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    try {
      localStorage.setItem(COLUMNS_KEY, JSON.stringify(columnsRef.current));
    } catch {
      /* 隐私模式下不可用则忽略 */
    }
  };

  useEffect(() => {
    return bus.on(BusEvents.gitMutated, (raw) => {
      const payload = raw as GitMutatedPayload | undefined;
      if (payload?.root && root && payload.root !== root) return;
      setRevision((r) => r + 1);
    });
  }, [root]);

  const loadPage = useCallback(
    async (skip: number, reset: boolean, gen: number) => {
      if (!root) return;
      loadingRef.current = true;
      setLoading(true);
      try {
        const raw = await gitApi.logPage(
          root,
          skip,
          PAGE_SIZE,
          scope,
          showRemote,
          refFilter || undefined,
        );
        if (gen !== generationRef.current) return;
        const parsed = parseLog(raw.raw);
        setEntries((prev) => (reset ? parsed : [...prev, ...parsed]));
        setHasMore(raw.hasMore);
        setError(null);
      } catch (err) {
        if (gen !== generationRef.current) return;
        setError(gitErrorText(err));
        if (reset) {
          setEntries([]);
          setHasMore(false);
        }
      } finally {
        loadingRef.current = false;
        if (gen === generationRef.current) setLoading(false);
      }
    },
    [root, scope, showRemote, refFilter],
  );

  useEffect(() => {
    if (!root || !detect?.available) return;
    const gen = ++generationRef.current;
    setEntries([]);
    setHasMore(true);
    void loadPage(0, true, gen);
  }, [root, detect?.available, scope, showRemote, refFilter, revision, loadPage]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loading || !detect?.available) return;
    const io = new IntersectionObserver(
      (hits) => {
        if (!hits[0]?.isIntersecting || loadingRef.current) return;
        void loadPage(entries.length, false, generationRef.current);
      },
      { root: scrollRef.current, rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, entries.length, detect?.available, loadPage]);

  const openFirstDiff = useCallback(async () => {
    if (!root || !selected) return;
    try {
      const parsed = parseCommitDetail(await gitApi.showCommit(root, selected));
      if (parsed.files[0]) await openCommitDiff(root, selected, parsed.files[0].path);
      else notify("该提交没有可查看的文件差异");
    } catch (err) {
      notify(gitErrorText(err), "err");
    }
  }, [root, selected]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!root || !detect?.available || document.querySelector(".modal")) return;
      const el = e.target as HTMLElement | null;
      if (el?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el?.tagName ?? "")) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (shown.length === 0) return;
        e.preventDefault();
        const next = moveSelection(selectedIndex, e.key === "ArrowDown" ? 1 : -1, shown.length);
        const entry = next >= 0 ? shown[next] : undefined;
        if (entry) selectCommit(entry.oid, entry.parents, entry.subject);
      } else if (e.key === "Enter" && selected) {
        e.preventDefault();
        void openFirstDiff();
      } else if (e.key === "Escape" && selected) {
        e.preventDefault();
        clearCommitSelection();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [root, detect?.available, shown, selectedIndex, selected, openFirstDiff]);

  const checkoutBranch = async (name: string) => {
    if (!root || checkoutBusy) return;
    setCheckoutBusy(true);
    try {
      const result = await gitApi.checkoutRef(root, name);
      publishGitMutation(root, "checkout", result);
      notify(`已切换到 ${name}`);
    } catch (err) {
      notify(gitErrorText(err), "err");
    } finally {
      setCheckoutBusy(false);
    }
  };

  const branchLabel = snapshot?.branch ?? (snapshot?.detached ? "分离 HEAD" : "未检出");
  const countLabel = `${branchLabel} · ${shown.length} 提交${hasMore ? "+" : ""} · ${laneCount} 泳道`;

  return (
    <section className="gw-page gw-graph" aria-label="图谱">
      <div className="gw-page-head">
        <span className="gw-page-title">图谱</span>
        <span className="gw-page-count">{countLabel}</span>
        <div className="gw-page-actions">
          <button
            type="button"
            className="gw-icon-btn"
            title="刷新图谱"
            aria-label="刷新图谱"
            onClick={() => setRevision((r) => r + 1)}
          >
            <Icon name="refresh" size={13} />
          </button>
        </div>
      </div>

      <div className="gw-graph-toolbar">
        <div className="gw-seg" role="group" aria-label="提交范围">
          <button
            type="button"
            className={scope === "all" ? "active" : ""}
            aria-pressed={scope === "all"}
            disabled={!!refFilter}
            title={refFilter ? "已选中引用，清除后再切换范围" : "所有分支"}
            onClick={() => setScope("all")}
          >
            全部
          </button>
          <button
            type="button"
            className={scope === "head" ? "active" : ""}
            aria-pressed={scope === "head"}
            disabled={!!refFilter}
            title={refFilter ? "已选中引用，清除后再切换范围" : "仅当前 HEAD"}
            onClick={() => setScope("head")}
          >
            当前分支
          </button>
        </div>
        <label className="gw-search">
          <Icon name="search" size={12} />
          <input
            className="gw-input"
            value={query}
            placeholder="搜索提交、作者、哈希…"
            aria-label="搜索提交"
            title="只搜索已加载的提交，不触发额外 git 进程"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {query.trim() && (
          <span className="gw-toolbar-hint">仅搜索已加载 {search.total} 条</span>
        )}
        <span className="gw-toolbar-hint gw-toolbar-hint-end">
          点击行查看详情 · Enter 提交对照 · ↑↓ 选择
        </span>
      </div>

      <div className="gw-graph-body">
        <GraphRail
          refs={refs}
          scope={scope}
          refFilter={refFilter}
          showRemote={showRemote}
          loadedCount={entries.length}
          hasMore={hasMore}
          onRefFilter={setRefFilter}
          onShowRemote={setShowRemote}
          onClear={() => {
            setQuery("");
            setRefFilter("");
            setScope("all");
          }}
        />

        <div className="gw-graph-main">
          {error ? (
            <div className="gw-empty">
              <div className="gw-empty-ic">
                <Icon name="alert" size={22} />
              </div>
              <div className="gw-empty-title">图谱加载失败</div>
              <div className="gw-empty-desc" title={error}>
                {error}
              </div>
              <button type="button" className="btn mini-btn" onClick={() => setRevision((r) => r + 1)}>
                重试
              </button>
            </div>
          ) : (
            <div
              className="gw-graph-scroll"
              ref={scrollRef}
              onScroll={(e) =>
                setViewport({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })
              }
            >
              <div
                className="gw-graph-head"
                style={{ gridTemplateColumns: gridColumns, paddingLeft: graphWidth + 10 }}
              >
                <span>提交说明</span>
                <span className="gw-graph-col">
                  日期
                  <i
                    className="gw-graph-col-resize"
                    title="拖动调整日期列宽"
                    onPointerDown={(e) => onResizeDown("date", e)}
                    onPointerMove={onResizeMove}
                    onPointerUp={onResizeUp}
                    onPointerCancel={onResizeUp}
                    onLostPointerCapture={onResizeUp}
                  />
                </span>
                <span className="gw-graph-col">
                  作者
                  <i
                    className="gw-graph-col-resize"
                    title="拖动调整作者列宽"
                    onPointerDown={(e) => onResizeDown("author", e)}
                    onPointerMove={onResizeMove}
                    onPointerUp={onResizeUp}
                    onPointerCancel={onResizeUp}
                    onLostPointerCapture={onResizeUp}
                  />
                </span>
                <span className="gw-graph-col">
                  哈希
                  <i
                    className="gw-graph-col-resize"
                    title="拖动调整哈希列宽"
                    onPointerDown={(e) => onResizeDown("oid", e)}
                    onPointerMove={onResizeMove}
                    onPointerUp={onResizeUp}
                    onPointerCancel={onResizeUp}
                    onLostPointerCapture={onResizeUp}
                  />
                </span>
              </div>
              {shown.length === 0 && !loading ? (
                <div className="gw-empty">
                  <div className="gw-empty-ic">
                    <Icon name="search" size={22} />
                  </div>
                  <div className="gw-empty-title">
                    {query.trim() || refFilter ? "没有匹配的提交" : "尚无提交"}
                  </div>
                  <div className="gw-empty-desc">
                    {query.trim() || refFilter
                      ? "调整搜索关键字或引用筛选后重试。"
                      : "当前仓库还没有任何提交。"}
                  </div>
                  {(query.trim() || refFilter) && (
                    <button
                      type="button"
                      className="btn mini-btn"
                      onClick={() => {
                        setQuery("");
                        setRefFilter("");
                      }}
                    >
                      清除筛选
                    </button>
                  )}
                </div>
              ) : (
                <div
                  className="gw-graph-rows"
                  style={{ height: rows.length * ROW_H }}
                  role="listbox"
                  aria-label="提交列表"
                  tabIndex={0}
                  aria-activedescendant={selected ? `gw-row-${selected}` : undefined}
                >
                  <svg
                    className="gw-graph-svg"
                    width={graphWidth}
                    height={Math.max((range.end - range.start) * ROW_H, 1)}
                    style={{ transform: `translateY(${range.start * ROW_H}px)` }}
                    aria-hidden="true"
                  >
                    {visible.map(({ index, row }) => {
                      const y = rowCenterY(index, range.start, ROW_H);
                      const x = LANE_X + row.lane * LANE_STEP;
                      return (
                        <g key={row.oid}>
                          {row.activeAfter.map((owner, lane) =>
                            owner !== null ? (
                              <line
                                key={`v-${lane}`}
                                x1={LANE_X + lane * LANE_STEP}
                                y1={y}
                                x2={LANE_X + lane * LANE_STEP}
                                y2={y + ROW_H}
                                stroke={laneColor(lane, mode)}
                                strokeWidth={2}
                                opacity={0.72}
                              />
                            ) : null,
                          )}
                          {row.parentLanes.map((parentLane, pi) =>
                            parentLane !== row.lane ? (
                              <path
                                key={`b-${pi}`}
                                d={`M ${x} ${y} C ${x} ${y + ROW_H * 0.55}, ${LANE_X + parentLane * LANE_STEP} ${y + ROW_H * 0.45}, ${LANE_X + parentLane * LANE_STEP} ${y + ROW_H}`}
                                fill="none"
                                stroke={laneColor(parentLane, mode)}
                                strokeWidth={2}
                                opacity={0.9}
                              />
                            ) : null,
                          )}
                          {row.isHead && (
                            <circle
                              cx={x}
                              cy={y}
                              r={7.5}
                              fill="none"
                              stroke={laneColor(row.lane, mode)}
                              strokeWidth={1.5}
                            />
                          )}
                          <circle
                            cx={x}
                            cy={y}
                            r={4.5}
                            fill={laneColor(row.lane, mode)}
                            stroke="var(--paper)"
                            strokeWidth={1.5}
                          />
                        </g>
                      );
                    })}
                  </svg>

                  <div
                    className="gw-graph-rowlist"
                    style={{ width: `calc(100% - ${graphWidth}px)`, height: rows.length * ROW_H }}
                  >
                    <div style={{ transform: `translateY(${range.start * ROW_H}px)` }}>
                      {visible.map(({ entry, row }) => {
                        const badges = parseDecorations(entry.decorations);
                        return (
                          <div
                            key={entry.oid}
                            id={`gw-row-${entry.oid}`}
                            role="option"
                            aria-selected={selected === entry.oid}
                            className={`gw-graph-row${selected === entry.oid ? " selected" : ""}${row.isHead ? " head" : ""}`}
                            style={{ height: ROW_H, gridTemplateColumns: gridColumns }}
                            title={entry.subject}
                            onClick={() => selectCommit(entry.oid, entry.parents, entry.subject)}
                          >
                            <div className="gw-graph-subject">
                              {badges.map((badge, j) => (
                                <span
                                  key={`${badge.kind}-${badge.name}-${j}`}
                                  className={`gw-badge ${badge.kind}${badge.kind === "branch" ? " checkoutable" : ""}`}
                                  title={
                                    badge.kind === "branch"
                                      ? `本地分支：${badge.name} · 右键切换到此分支`
                                      : badgeTitle(badge)
                                  }
                                  onContextMenu={
                                    badge.kind === "branch"
                                      ? (e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          setBranchCtx({
                                            x: e.clientX,
                                            y: e.clientY,
                                            name: badge.name,
                                          });
                                        }
                                      : undefined
                                  }
                                >
                                  {badge.name}
                                </span>
                              ))}
                              <span className="gw-graph-msg">{entry.subject}</span>
                            </div>
                            <span className="gw-graph-date">{formatDate(entry.timestamp)}</span>
                            <span className="gw-graph-author" title={entry.author}>
                              {entry.author}
                            </span>
                            <span className="gw-graph-oid" title={entry.oid}>
                              {entry.oid.slice(0, 7)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
              {hasMore && (
                <div className="gw-graph-sentinel" ref={sentinelRef}>
                  {loading ? "加载中…" : "继续加载更早的提交…"}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {branchCtx && (
        <InsertCtxMenu
          x={branchCtx.x}
          y={branchCtx.y}
          onClose={() => setBranchCtx(null)}
          actions={[
            {
              label: `切换到 ${branchCtx.name}`,
              primary: true,
              hint: "切换工作区到该分支（未保存文件保持原内容）",
              disabled: checkoutBusy,
              onClick: () => void checkoutBranch(branchCtx.name),
            },
          ]}
        />
      )}
    </section>
  );
}
