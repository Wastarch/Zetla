// Git 客户端集成 · G2：Git Graph 提交历史标签页（单例伪 buffer）。
// 过滤条 + SVG lane 轨道 + 提交详情抽屉；分页续拉、git:mutated 自动刷新。
// lane 分配是纯函数（graphLayout.ts），本文件只负责取数、渲染与交互。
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
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore, notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu } from "@/ui/InsertCtxMenu";
import { detectGit, gitErrorText } from "./gitClient";
import { publishGitMutation } from "./gitMutations";
import { laneColor, layoutGraph } from "./graphLayout";
import {
  clampColumn,
  fitColumnWidth,
  rowCenterY,
  visibleRange,
  type GraphColumnKey,
  type GraphColumns,
} from "./graphVirtual";
import { parseCommitDetail, parseDecorations, parseLog } from "./logModel";
import {
  parseRefs,
  refFilterOptions,
  refLabel,
  type GitRefItem,
} from "./refModel";
import type {
  GitCommitDetail,
  GitDetect,
  GitLogEntry,
  GitMutatedPayload,
  GitRefBadge,
} from "@/types/git";

const PAGE_SIZE = 200;
const ROW_H = 30;
const LANE_X = 18;
const LANE_STEP = 22;
const SHOW_REMOTE_KEY = "zetla.git.graph.showRemote";
const REF_KEY = "zetla.git.graph.ref";
const COLUMNS_KEY = "zetla.git.graph.columns";

const DEFAULT_COLUMNS: GraphColumns = { date: 76, author: 84, oid: 62 };

/** 列宽持久化恢复：坏数据/隐私模式回退默认值，避免布局塌成 0 宽。 */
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

function formatDateTime(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleString("zh-CN", { hour12: false });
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

export default function GitGraphTab() {
  const root = useProjectStore((s) => s.root);
  const [detect, setDetect] = useState<GitDetect | null>(null);
  const [scope, setScope] = useState<"head" | "all">("all");
  const [showRemote, setShowRemote] = useState(() => {
    try {
      return localStorage.getItem(SHOW_REMOTE_KEY) !== "0";
    } catch {
      return true;
    }
  });
  // G4：按任意本地/远程分支或标签过滤；模块级 localStorage，不进 AppSettings 三处同步。
  const [refFilter, setRefFilter] = useState(() => {
    try {
      return localStorage.getItem(REF_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [refs, setRefs] = useState<GitRefItem[]>([]);
  const [entries, setEntries] = useState<GitLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // G3：分支徽章右键 → 切换到此分支（本地分支）
  const [branchCtx, setBranchCtx] = useState<{ x: number; y: number; name: string } | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  // G4：列宽（localStorage 记忆）+ 虚拟滚动视口 + D8 亮暗轨道色板
  const mode = useSettingsStore((s) => s.effectiveTheme);
  const [columns, setColumns] = useState<GraphColumns>(loadColumns);
  // 拖动中同步镜像：指针事件里直接读它，避免 onPointerUp 拿到上一次渲染的旧闭包。
  const columnsRef = useRef(columns);
  const [viewport, setViewport] = useState({ top: 0, height: 600 });
  const [containerWidth, setContainerWidth] = useState(900);
  const resizeRef = useRef<{ key: keyof GraphColumns; startX: number; startW: number } | null>(null);

  const generationRef = useRef(0);
  const loadingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const rows = useMemo(() => layoutGraph(entries), [entries]);
  const laneCount = useMemo(
    () =>
      rows.reduce(
        (max, r) => Math.max(max, r.lane + 1, r.activeAfter.length),
        1,
      ),
    [rows],
  );
  const graphWidth = LANE_X + laneCount * LANE_STEP + 12;
  const refOptions = useMemo(
    () => refFilterOptions(refs, showRemote),
    [refs, showRemote],
  );
  // 表头与数据行共用同一套 grid：表头要有与轨道等宽的左侧留白，否则拖列宽后两侧不对齐。
  const gridColumns = `minmax(90px, 1fr) ${columns.date}px ${columns.author}px ${columns.oid}px`;
  // 列宽总预算：给说明列留 90px，3 个 8px 间距 + 两侧 10px 内边距，避免说明列被挤成 0 宽。
  const columnBudget = Math.max(
    3 * 40,
    containerWidth - graphWidth - 90 - 3 * 8 - 2 * 10,
  );
  const range = visibleRange(viewport.top, viewport.height, rows.length, ROW_H);
  const visible = useMemo(
    () =>
      Array.from({ length: Math.max(0, range.end - range.start) }, (_, i) => ({
        index: range.start + i,
        row: rows[range.start + i]!,
        entry: entries[range.start + i]!,
      })),
    [rows, entries, range.start, range.end],
  );

  useEffect(() => {
    let alive = true;
    void detectGit().then((d) => {
      if (alive) setDetect(d);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 远程分支勾选持久化（模块级 localStorage，不进 AppSettings 三处同步）
  useEffect(() => {
    try {
      localStorage.setItem(SHOW_REMOTE_KEY, showRemote ? "1" : "0");
    } catch {
      /* 隐私模式下 localStorage 不可用时忽略 */
    }
  }, [showRemote]);

  // 分支过滤条件持久化（空串 = 跟随作用域，清掉旧值避免重启后又过滤到已删引用）
  useEffect(() => {
    try {
      if (refFilter) localStorage.setItem(REF_KEY, refFilter);
      else localStorage.removeItem(REF_KEY);
    } catch {
      /* 隐私模式下不可用则忽略 */
    }
  }, [refFilter]);

  // 加载全部引用供过滤下拉；分支创建/删除或 checkout 后随总线刷新。
  // 持久化的引用若已不存在则自动清空，避免每次加载都报「引用不存在」。
  useEffect(() => {
    if (!root || !detect?.available) return;
    let alive = true;
    void gitApi
      .refs(root)
      .then((raw) => {
        if (!alive) return;
        const items = parseRefs(raw.raw);
        setRefs(items);
        if (refFilter && !items.some((item) => item.full === refFilter)) setRefFilter("");
      })
      .catch(() => {
        if (alive) setRefs([]);
      });
    return () => {
      alive = false;
    };
  }, [root, detect?.available, revision]);

  // 虚拟滚动：视口尺寸实测（ResizeObserver，表头/行共用 containerWidth 预算）；
  // 过滤/刷新后回到顶部并重置窗口。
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
  }, [root, scope, showRemote, refFilter, revision]);

  // 列宽拖动：指针事件（Tauri v2 Windows 下 HTML5 draggable 会被拦截），松手写 localStorage。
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
    // 拖宽一列时若挤占说明列，把溢出量从当前列扣回，保持表格不塌。
    const next = fitColumnWidth(
      columnsRef.current,
      st.key,
      st.startW + delta,
      columnBudget,
    );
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

  // 任何 git 改盘/暂存动作 → 图重绘（SCM 同款总线；跨项目根忽略）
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

  // 过滤条件 / 项目 / 刷新 → 重置第一页（generation 防旧请求覆盖新状态）
  useEffect(() => {
    if (!root || !detect?.available) return;
    const gen = ++generationRef.current;
    setEntries([]);
    setHasMore(true);
    void loadPage(0, true, gen);
  }, [root, detect?.available, scope, showRemote, refFilter, revision, loadPage]);

  // 滚动到底部续拉下一页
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

  // 选中提交 → 详情（完整消息 + numstat 文件列表）
  useEffect(() => {
    if (!selected || !root) {
      setDetail(null);
      return;
    }
    let alive = true;
    setDetailLoading(true);
    void gitApi
      .showCommit(root, selected)
      .then((raw) => {
        if (alive) setDetail(parseCommitDetail(raw));
      })
      .catch((err: unknown) => {
        if (alive) {
          notify(gitErrorText(err), "err");
          setDetail(null);
        }
      })
      .finally(() => {
        if (alive) setDetailLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selected, root, revision]);

  const openCommitDiff = async (path: string) => {
    if (!root || !selected) return;
    try {
      const text = await gitApi.diffCommit(root, selected, path);
      useBuffersStore.getState().openDiff({
        path,
        staged: false,
        untracked: false,
        text,
        commit: selected,
      });
    } catch (err) {
      notify(gitErrorText(err), "err");
    }
  };

  // G3：Graph 内本地分支徽章右键 → checkout；成功后发 git:mutated（本组件的订阅会重绘图）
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

  if (!detect) return <div className="side-loading">正在检测 Git…</div>;
  if (!detect.available) {
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{detect.error ?? "未检测到 Git"}</div>
        <button type="button" className="btn" onClick={() => void detectGit(true).then(setDetect)}>
          重新检测
        </button>
      </div>
    );
  }
  if (!root) return <div className="side-empty">未打开项目</div>;

  return (
    <div className="graph-pane">
      <div className="graph-toolbar">
        <select
          value={scope}
          disabled={!!refFilter}
          onChange={(e) => setScope(e.target.value as "head" | "all")}
          title={refFilter ? "已按指定引用过滤，清除分支过滤后可切换范围" : "提交范围"}
        >
          <option value="all">所有分支</option>
          <option value="head">当前 HEAD</option>
        </select>
        <select
          value={refFilter}
          onChange={(e) => setRefFilter(e.target.value)}
          title="按本地分支 / 远程分支 / 标签过滤提交（刷新后保留）"
        >
          <option value="">全部引用</option>
          {refOptions.map((item) => (
            <option key={item.full} value={item.full}>
              {refLabel(item)}
            </option>
          ))}
        </select>
        <label className={`graph-check${scope === "head" && !refFilter ? " disabled" : ""}`} title="把远程分支纳入作用域与过滤选项（刷新后保留）">
          <input
            type="checkbox"
            checked={showRemote}
            disabled={scope === "head" && !refFilter}
            onChange={(e) => {
              const next = e.target.checked;
              setShowRemote(next);
              // 关掉远程显示时，若当前正按远程引用过滤则清除，避免选项与状态不一致
              if (!next && refFilter.startsWith("refs/remotes/")) setRefFilter("");
            }}
          />
          显示远程分支
        </label>
        <button
          type="button"
          className="btn mini-btn"
          title="刷新提交历史"
          onClick={() => setRevision((r) => r + 1)}
        >
          <Icon name="refresh" />
        </button>
        <span className="graph-count">{entries.length} 条{hasMore ? "+" : ""}</span>
      </div>

      {/* 主体区：表格与详情抽屉并排。抽屉参与 flex 布局而不是绝对定位浮层，
          否则会盖住日期/作者/哈希列，且拖动列宽时宽度基准互相错位。 */}
      <div className="graph-main">
      {error ? (
        <div className="side-empty">
          <Icon name="alert" size={22} />
          <div>读取提交历史失败</div>
          <div title={error}>{error}</div>
          <button type="button" className="btn" onClick={() => setRevision((r) => r + 1)}>
            重试
          </button>
        </div>
      ) : (
        <div
          className="graph-scroll"
          ref={scrollRef}
          onScroll={(e) =>
            setViewport({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })
          }
        >
          <div
            className="graph-head"
            style={{ gridTemplateColumns: gridColumns, paddingLeft: graphWidth + 10 }}
          >
            <span>提交说明</span>
            <span className="graph-col">
              日期
              <i
                className="graph-col-resize"
                title="拖动调整日期列宽"
                onPointerDown={(e) => onResizeDown("date", e)}
                onPointerMove={onResizeMove}
                onPointerUp={onResizeUp}
                onPointerCancel={onResizeUp}
                onLostPointerCapture={onResizeUp}
              />
            </span>
            <span className="graph-col">
              作者
              <i
                className="graph-col-resize"
                title="拖动调整作者列宽"
                onPointerDown={(e) => onResizeDown("author", e)}
                onPointerMove={onResizeMove}
                onPointerUp={onResizeUp}
                onPointerCancel={onResizeUp}
                onLostPointerCapture={onResizeUp}
              />
            </span>
            <span className="graph-col">
              哈希
              <i
                className="graph-col-resize"
                title="拖动调整哈希列宽"
                onPointerDown={(e) => onResizeDown("oid", e)}
                onPointerMove={onResizeMove}
                onPointerUp={onResizeUp}
                onPointerCancel={onResizeUp}
                onLostPointerCapture={onResizeUp}
              />
            </span>
          </div>
          {entries.length === 0 && !loading ? (
            <div className="side-empty">尚无提交</div>
          ) : (
            <div className="graph-body" style={{ height: rows.length * ROW_H }}>
              <svg
                className="graph-svg"
                width={graphWidth}
                height={Math.max((range.end - range.start) * ROW_H, 1)}
                style={{ transform: `translateY(${range.start * ROW_H}px)` }}
                aria-hidden="true"
              >
                {visible.map(({ index, row }) => {
                  // SVG 本身已 translateY(start*ROW_H)，子元素必须用窗口内相对 y；
                  // 用绝对 y 会让轨道整体再下移 start 行，与提交行错位。
                  const y = rowCenterY(index, range.start, ROW_H);
                  const x = LANE_X + row.lane * LANE_STEP;
                  return (
                    <g key={row.oid}>
                      {/* 本行之后仍活跃的 lane：竖线延伸到下一行 */}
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
                      {/* 非第一父的分支线：从节点弯到目标 lane */}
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
                className="graph-rows"
                style={{ width: `calc(100% - ${graphWidth}px)`, height: rows.length * ROW_H }}
              >
                <div style={{ transform: `translateY(${range.start * ROW_H}px)` }}>
                  {visible.map(({ entry, row }) => {
                    const badges = parseDecorations(entry.decorations);
                    return (
                      <div
                        key={entry.oid}
                        className={`graph-row${selected === entry.oid ? " selected" : ""}${row.isHead ? " head" : ""}`}
                        style={{ height: ROW_H, gridTemplateColumns: gridColumns }}
                      title={entry.subject}
                      onClick={() => setSelected(entry.oid)}
                    >
                      <div className="graph-subject">
                        {badges.map((badge, j) => (
                          <span
                            key={`${badge.kind}-${badge.name}-${j}`}
                            className={`graph-badge ${badge.kind}${badge.kind === "branch" ? " checkoutable" : ""}`}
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
                                    setBranchCtx({ x: e.clientX, y: e.clientY, name: badge.name });
                                  }
                                : undefined
                            }
                          >
                            {badge.name}
                          </span>
                        ))}
                        <span className="graph-msg">{entry.subject}</span>
                      </div>
                      <span className="graph-date">{formatDate(entry.timestamp)}</span>
                      <span className="graph-author" title={entry.author}>
                        {entry.author}
                      </span>
                      <span className="graph-oid" title={entry.oid}>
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
            <div className="graph-sentinel" ref={sentinelRef}>
              {loading ? "加载中…" : "继续加载更早的提交…"}
            </div>
          )}
        </div>
      )}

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

      {selected && (
        <aside className="graph-drawer">
          <div className="graph-drawer-head">
            <span>提交详情</span>
            <button
              type="button"
              className="btn mini-btn"
              title="关闭详情"
              onClick={() => setSelected(null)}
            >
              <Icon name="x" />
            </button>
          </div>
          {detailLoading ? (
            <div className="side-loading">加载中…</div>
          ) : detail ? (
            <>
              <div className="graph-detail-msg">{detail.message}</div>
              <div className="graph-detail-meta">
                {detail.author} &lt;{detail.email}&gt; · {formatDateTime(detail.timestamp)}
                <br />
                <span title={detail.oid}>{detail.oid}</span>
              </div>
              <div className="graph-detail-title">变更文件（{detail.files.length}）</div>
              <div className="graph-detail-files">
                {detail.files.length === 0 ? (
                  <div className="diff-pane-empty">该提交没有文件变更</div>
                ) : (
                  detail.files.map((file) => (
                    <button
                      type="button"
                      className="graph-detail-file"
                      key={file.path}
                      title={`查看 ${file.path} 在此提交的差异`}
                      onClick={() => void openCommitDiff(file.path)}
                    >
                      <Icon name="file" />
                      <span className="graph-detail-path">{file.path}</span>
                      <span className="graph-stat add">+{file.added ?? "-"}</span>
                      <span className="graph-stat del">-{file.deleted ?? "-"}</span>
                    </button>
                  ))
                )}
              </div>
            </>
          ) : (
            <div className="side-empty">无法读取提交详情</div>
          )}
        </aside>
      )}
      </div>
    </div>
  );
}
