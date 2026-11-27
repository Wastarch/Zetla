// Git 客户端集成 · G2：Git Graph 提交历史标签页（单例伪 buffer）。
// 过滤条 + SVG lane 轨道 + 提交详情抽屉；分页续拉、git:mutated 自动刷新。
// lane 分配是纯函数（graphLayout.ts），本文件只负责取数、渲染与交互。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bus } from "@/core/bus";
import { BusEvents } from "@/ipc/events";
import { gitApi } from "@/ipc/invoke";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore, notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu } from "@/ui/InsertCtxMenu";
import { detectGit, gitErrorText } from "./gitClient";
import { publishGitMutation } from "./gitMutations";
import { laneColor, layoutGraph } from "./graphLayout";
import { parseCommitDetail, parseDecorations, parseLog } from "./logModel";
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
        const raw = await gitApi.logPage(root, skip, PAGE_SIZE, scope, showRemote);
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
    [root, scope, showRemote],
  );

  // 过滤条件 / 项目 / 刷新 → 重置第一页（generation 防旧请求覆盖新状态）
  useEffect(() => {
    if (!root || !detect?.available) return;
    const gen = ++generationRef.current;
    setEntries([]);
    setHasMore(true);
    void loadPage(0, true, gen);
  }, [root, detect?.available, scope, showRemote, revision, loadPage]);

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
          onChange={(e) => setScope(e.target.value as "head" | "all")}
          title="提交范围"
        >
          <option value="all">所有分支</option>
          <option value="head">当前 HEAD</option>
        </select>
        <label className={`graph-check${scope === "head" ? " disabled" : ""}`} title="显示远程跟踪分支的轨道">
          <input
            type="checkbox"
            checked={showRemote}
            disabled={scope === "head"}
            onChange={(e) => setShowRemote(e.target.checked)}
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
        <div className="graph-scroll" ref={scrollRef}>
          {entries.length === 0 && !loading ? (
            <div className="side-empty">尚无提交</div>
          ) : (
            <div className="graph-body">
              <svg
                className="graph-svg"
                width={graphWidth}
                height={Math.max(rows.length * ROW_H, 1)}
                aria-hidden="true"
              >
                {rows.map((row, i) => {
                  const y = i * ROW_H + ROW_H / 2;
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
                            stroke={laneColor(lane)}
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
                            stroke={laneColor(parentLane)}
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
                          stroke={laneColor(row.lane)}
                          strokeWidth={1.5}
                        />
                      )}
                      <circle
                        cx={x}
                        cy={y}
                        r={4.5}
                        fill={laneColor(row.lane)}
                        stroke="var(--paper)"
                        strokeWidth={1.5}
                      />
                    </g>
                  );
                })}
              </svg>

              <div className="graph-rows" style={{ width: `calc(100% - ${graphWidth}px)` }}>
                {entries.map((entry, i) => {
                  const badges = parseDecorations(entry.decorations);
                  return (
                    <div
                      key={entry.oid}
                      className={`graph-row${selected === entry.oid ? " selected" : ""}${rows[i]?.isHead ? " head" : ""}`}
                      style={{ height: ROW_H }}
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
  );
}
