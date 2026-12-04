// Git 工作台 · U4：文件历史页（提交历史 + Blame 两个只读视图）。
// 目标文件来自 gitWorkbenchStore.historyTarget（项目树 / 标签页右键写入），页签是单例 git-page。
// 历史行选中写 selection(kind=history)，右栏 HistoryDetails 读同一份；Blame 行点击跳 Graph。
import { useEffect, useMemo, useState } from "react";
import { useProjectStore } from "@/project/useProject";
import { useBuffersStore } from "@/editor/useBuffers";
import { gitApi } from "@/ipc/invoke";
import { Icon } from "@/ui/Icon";
import { gitErrorText } from "../gitClient";
import { parseLog } from "../logModel";
import {
  assignBlameTones,
  blameStats,
  blameToneClass,
  parseBlame,
  shortOid,
  type BlameLine,
} from "../blameModel";
import {
  HISTORY_MODES,
  HISTORY_PAGE_SIZE,
  blameTooLargeHint,
  baseName,
  dirName,
  formatBytes,
  historyEmptyHint,
  historyTitle,
  mergeHistory,
  type HistoryMode,
} from "../historyModel";
import { relativeTime } from "./commitActionModel.ts";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import { openCommitInGraph } from "./historyActions.ts";
import type { GitBlameRaw, GitLogEntry } from "@/types/git";

export default function HistoryPage() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const statusSlot = useGitRepoStore((s) => s.status);
  const target = useGitWorkbenchStore((s) => s.historyTarget);
  const selection = useGitWorkbenchStore((s) => s.selection);

  const path = target?.path ?? null;
  const mode: HistoryMode = target?.mode ?? "log";

  const [entries, setEntries] = useState<GitLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [blameRaw, setBlameRaw] = useState<GitBlameRaw | null>(null);
  const [blameLines, setBlameLines] = useState<BlameLine[]>([]);
  const [blameBusy, setBlameBusy] = useState(false);
  const [blameError, setBlameError] = useState<string | null>(null);
  const [tooLarge, setTooLarge] = useState<number | null>(null);
  /** 用户点过「仍然加载」的文件路径：只有这个路径带 force，换文件自动失效 */
  const [forcedPath, setForcedPath] = useState<string | null>(null);
  /** 手动刷新计数（只重跑当前视图，不改 force 语义） */
  const [reloadTick, setReloadTick] = useState(0);

  const ready = Boolean(root && detect?.available && path);

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    void useGitRepoStore.getState().ensure("status");
  }, [root, detect?.available]);

  // ── 提交历史：目标 / 项目 / git 可用性变化时重置到第一页 ──
  useEffect(() => {
    setEntries([]);
    setHasMore(false);
    setLogError(null);
    setQuery("");
    if (!ready || mode !== "log") return;
    let alive = true;
    setLoading(true);
    void gitApi
      .logFile(root!, path!, 0, HISTORY_PAGE_SIZE)
      .then((raw) => {
        if (!alive) return;
        setEntries(parseLog(raw.raw));
        setHasMore(raw.hasMore);
      })
      .catch((err: unknown) => {
        if (alive) setLogError(gitErrorText(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [ready, mode, root, path, reloadTick]);

  // ── Blame：只在 blame 视图拉；tooLarge 时先给提示，确认后 force=true 重跑 ──
  useEffect(() => {
    setBlameRaw(null);
    setBlameLines([]);
    setBlameError(null);
    setTooLarge(null);
    if (!ready || mode !== "blame") return;
    let alive = true;
    setBlameBusy(true);
    void gitApi
      .blameFile(root!, path!, forcedPath === path)
      .then((raw) => {
        if (!alive) return;
        setBlameRaw(raw);
        if (raw.tooLarge) {
          setTooLarge(raw.size);
          return;
        }
        setBlameLines(parseBlame(raw.raw));
      })
      .catch((err: unknown) => {
        if (alive) setBlameError(gitErrorText(err));
      })
      .finally(() => {
        if (alive) setBlameBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [ready, mode, root, path, forcedPath, reloadTick]);

  const tones = useMemo(() => assignBlameTones(blameLines), [blameLines]);
  const stats = useMemo(() => blameStats(blameLines), [blameLines]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.subject.toLowerCase().includes(q) ||
        e.author.toLowerCase().includes(q) ||
        e.oid.startsWith(q),
    );
  }, [entries, query]);

  const selectEntry = (entry: GitLogEntry) => {
    useGitWorkbenchStore.getState().setSelection({ kind: "history", id: entry.oid, path: path! });
    useGitWorkbenchStore.getState().setTab("details", true);
  };

  const loadMore = async () => {
    if (!root || !path || moreBusy) return;
    setMoreBusy(true);
    try {
      const raw = await gitApi.logFile(root, path, entries.length, HISTORY_PAGE_SIZE);
      setEntries((prev) => mergeHistory(prev, parseLog(raw.raw)));
      setHasMore(raw.hasMore);
    } catch (err) {
      setLogError(gitErrorText(err));
    } finally {
      setMoreBusy(false);
    }
  };

  const switchMode = (next: HistoryMode) => {
    useGitWorkbenchStore.getState().setHistoryMode(next);
  };

  // 刷新只改计数：历史与 Blame 两个 effect 各自重跑，语义一致（不 reset force 判定）
  const reload = () => setReloadTick((n) => n + 1);

  const hasRepo = Boolean(statusSlot.data) && !statusSlot.error;
  // 仓库状态还没拉过时不要断言「不是仓库」——首次渲染会误报
  const repoPending = Boolean(path) && ready && !statusSlot.loaded && !statusSlot.error;
  const emptyText = repoPending
    ? "正在读取仓库状态…"
    : historyEmptyHint(Boolean(path), hasRepo, loading);

  return (
    <div className="git-page">
      <div className="git-page-head">
        <Icon name="history" />
        <span className="hist-target" title={path ?? undefined}>
          {path ? historyTitle(path) : "文件历史"}
        </span>
        {path && dirName(path) && <span className="hist-dir">{dirName(path)}</span>}
        <span className="git-page-counts">
          {mode === "log"
            ? `${entries.length} 条提交${hasMore ? "+" : ""}`
            : blameLines.length > 0
              ? `${stats.lines} 行 · ${stats.commits} 次提交 · ${stats.authors} 位作者`
              : ""}
        </span>
        <span className="hist-modes">
          {HISTORY_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`btn mini-btn${mode === m.id ? " primary" : ""}`}
              title={m.title}
              disabled={!path}
              onClick={() => switchMode(m.id)}
            >
              {m.label}
            </button>
          ))}
        </span>
        {mode === "log" && (
          <input
            className="git-page-search"
            value={query}
            placeholder="筛选摘要 / 作者 / 哈希"
            disabled={!ready}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        <button
          type="button"
          className="btn mini-btn"
          title="重新读取当前视图"
          disabled={!ready || loading || blameBusy}
          onClick={reload}
        >
          刷新
        </button>
        <button
          type="button"
          className="btn mini-btn"
          title="在 Git Graph 中查看提交"
          disabled={!path}
          onClick={() => useBuffersStore.getState().openGitWorkbench("graph")}
        >
          打开 Graph
        </button>
      </div>

      <div className="git-page-body">
        {!path ? (
          <div className="git-page-empty">{emptyText}</div>
        ) : !ready ? (
          <div className="git-page-empty">{emptyText}</div>
        ) : mode === "log" ? (
          logError ? (
            <div className="git-page-empty">{logError}</div>
          ) : loading ? (
            <div className="side-loading">正在读取提交历史…</div>
          ) : entries.length === 0 ? (
            <div className="git-page-empty">{emptyText}</div>
          ) : filtered.length === 0 ? (
            <div className="git-page-empty">没有符合筛选条件的提交</div>
          ) : (
            <div className="hist-list">
              {filtered.map((entry) => {
                const selected = selection?.kind === "history" && selection.id === entry.oid;
                return (
                  <div
                    key={entry.oid}
                    className={`hist-row${selected ? " selected" : ""}`}
                    role="button"
                    tabIndex={0}
                    title={`${entry.oid}\n${entry.author} · ${relativeTime(entry.timestamp)}`}
                    onClick={() => selectEntry(entry)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectEntry(entry);
                      }
                    }}
                    onDoubleClick={() => openCommitInGraph(entry.oid)}
                  >
                    <span className="hist-oid">{shortOid(entry.oid)}</span>
                    <span className="hist-subject">{entry.subject}</span>
                    <span className="hist-author">{entry.author}</span>
                    <span className="hist-time">{relativeTime(entry.timestamp)}</span>
                  </div>
                );
              })}
              {hasMore && !query && (
                <button
                  type="button"
                  className="btn mini-btn hist-more"
                  disabled={moreBusy}
                  onClick={() => void loadMore()}
                >
                  {moreBusy ? "加载中…" : "加载更早的提交"}
                </button>
              )}
            </div>
          )
        ) : blameError ? (
          <div className="git-page-empty">{blameError}</div>
        ) : blameBusy ? (
          <div className="side-loading">正在计算逐行归属…</div>
        ) : tooLarge !== null ? (
          <div className="git-page-empty hist-blame-warn">
            <div>{blameTooLargeHint(tooLarge)}</div>
            <div className="hist-blame-hint">
              提示：Blame 只读，不会改动文件；超大文件也可在内置终端执行
              <code> git blame {baseName(path)}</code>。
            </div>
            <div className="hist-blame-actions">
              <button
                type="button"
                className="btn mini-btn"
                onClick={() => {
                  setTooLarge(null);
                  if (path) setForcedPath(path);
                }}
              >
                仍然加载（{formatBytes(tooLarge)}）
              </button>
            </div>
          </div>
        ) : blameLines.length === 0 ? (
          <div className="git-page-empty">
            {blameRaw && blameRaw.size === 0
              ? "该文件当前为空文件，没有可归属的行。"
              : "没有可显示的逐行归属（文件可能未被跟踪或已被删除）。"}
          </div>
        ) : (
          <div className="blame-table" role="table" aria-label="逐行归属">
            <div className="blame-head" role="row">
              <span className="blame-gutter">行</span>
              <span className="blame-oid">提交</span>
              <span className="blame-author">作者</span>
              <span className="blame-code">内容</span>
            </div>
            {blameLines.map((line) => (
              <div
                key={`${line.line}-${line.oid}`}
                className={`blame-row ${blameToneClass(tones, line.oid)}`}
                role="row"
                title={`${line.commit.summary}\n点击在 Graph 中查看 ${line.oid.slice(0, 7)}`}
              >
                <span className="blame-gutter">{line.line}</span>
                <button
                  type="button"
                  className="blame-oid"
                  onClick={() => openCommitInGraph(line.oid)}
                >
                  {shortOid(line.oid)}
                </button>
                <span className="blame-author">{line.commit.author || "—"}</span>
                <span className="blame-code">{line.content || " "}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
