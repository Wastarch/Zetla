// Git 客户端集成 · G1：源代码管理侧栏（变更分组 + 暂存/丢弃/提交 + 冲突横幅 + 差异入口）。
// G0 的只读骨架在此扩展；所有改盘动作成功后发 git:mutated，由 gitMutations 触发缓冲重读/树刷新。
import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { bus } from "@/core/bus";
import { useAppStore } from "@/core/store";
import { BusEvents } from "@/ipc/events";
import { gitApi, projectApi } from "@/ipc/invoke";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore, notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { detectGit, gitErrorText } from "./gitClient";
import { syntheticUntrackedDiff } from "@/diff/diffModel";
import { publishGitMutation } from "./gitMutations";
import { statusSnapshot } from "./statusModel";
import type {
  GitDetect,
  GitIdentity,
  GitMutatedPayload,
  GitStatusEntry,
  GitStatusSnapshot,
} from "@/types/git";

function absOf(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${rel.replace(/\\/g, "/")}`;
}

function codeOf(entry: GitStatusEntry): string {
  if (entry.untracked) return "U";
  if (entry.conflict) return `${entry.index}${entry.worktree}`;
  return entry.index !== "." ? entry.index : entry.worktree;
}

interface CtxState {
  x: number;
  y: number;
  entry: GitStatusEntry;
  group: "conflicts" | "staged" | "changes" | "untracked";
}

export default function GitSCMView() {
  const root = useProjectStore((s) => s.root);
  const [detect, setDetect] = useState<GitDetect | null>(null);
  const [snapshot, setSnapshot] = useState<GitStatusSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [identity, setIdentity] = useState<GitIdentity | null>(null);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState<CtxState | null>(null);

  const refresh = useCallback(() => setRevision((r) => r + 1), []);

  useEffect(() => {
    let alive = true;
    void detectGit().then((d) => {
      if (alive) setDetect(d);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 外部（G3 分支切换等）或自身改盘 → 统一走此事件刷新 SCM
  useEffect(() => {
    return bus.on(BusEvents.gitMutated, (raw) => {
      const payload = raw as GitMutatedPayload | undefined;
      if (payload?.root && root && payload.root !== root) return;
      refresh();
    });
  }, [root, refresh]);

  useEffect(() => {
    if (!root || !detect?.available) return;
    let alive = true;
    void gitApi
      .status(root)
      .then((raw) => {
        if (!alive) return;
        setSnapshot(statusSnapshot(raw));
        setError(null);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setSnapshot(null);
        setError(gitErrorText(err));
      });
    return () => {
      alive = false;
    };
  }, [root, detect?.available, revision]);

  useEffect(() => {
    if (!root || !detect?.available) {
      setIdentity(null);
      return;
    }
    let alive = true;
    void gitApi
      .identity(root)
      .then((v) => {
        if (alive) setIdentity(v);
      })
      .catch(() => {
        if (alive) setIdentity(null);
      });
    return () => {
      alive = false;
    };
  }, [root, detect?.available, revision]);

  /** 统一动作执行器：成功发总线事件（含重读/树刷新），失败只弹 toast */
  const runAction = async (
    action: GitMutatedPayload["action"],
    fn: () => Promise<{ root: string; paths: string[]; mutating: boolean }>,
    okText: string,
  ): Promise<boolean> => {
    if (!root || busy) return false;
    setBusy(true);
    try {
      const result = await fn();
      publishGitMutation(root, action, result);
      notify(okText);
      return true;
    } catch (err) {
      notify(gitErrorText(err), "err");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const openDiff = async (entry: GitStatusEntry, staged: boolean) => {
    if (!root) return;
    try {
      const text = entry.untracked
        ? syntheticUntrackedDiff(
            entry.path,
            (await projectApi.readFile(absOf(root, entry.path))).content,
          )
        : await gitApi.diffFile(root, entry.path, staged);
      useBuffersStore.getState().openDiff({
        path: entry.path,
        staged,
        untracked: entry.untracked,
        text,
      });
    } catch (err) {
      notify(gitErrorText(err), "err");
    }
  };

  const discard = async (entry: GitStatusEntry) => {
    if (!root) return;
    const ok = await confirm(
      `确定丢弃「${entry.path}」的改动？\n${entry.untracked ? "该文件未被 Git 跟踪，丢弃后将从磁盘删除，且不可恢复。" : "丢弃后无法从 Git 恢复未提交的改动。"}`,
      { title: "丢弃变更", kind: "warning", okLabel: "丢弃", cancelLabel: "取消" },
    );
    if (!ok) return;
    await runAction(
      "discard",
      () => gitApi.discard(root, [entry.path], entry.untracked),
      `已丢弃 ${entry.path}`,
    );
  };

  const commit = async () => {
    if (!root || !message.trim() || !identityReady || busy) return;
    const ok = await runAction(
      "commit",
      () => gitApi.commit(root, message, amend),
      "提交成功",
    );
    if (ok) {
      setMessage("");
      setAmend(false);
    }
  };

  const openTerminal = () => {
    const st = useAppStore.getState();
    if (!st.logVisible) st.toggleLog();
    st.setLogTab("terminal");
  };

  const identityReady = !!identity?.name && !!identity?.email;
  const missingIdentity = identity !== null && !identityReady;

  const ctxActions = (state: CtxState): CtxAction[] => {
    const { entry, group } = state;
    const acts: CtxAction[] = [];
    if (group === "staged") {
      acts.push({ label: "查看暂存区差异", primary: true, onClick: () => void openDiff(entry, true) });
      acts.push({ label: "取消暂存", onClick: () => void runAction("unstage", () => gitApi.unstage(root!, [entry.path]), `已取消暂存 ${entry.path}`) });
    } else if (group === "conflicts") {
      acts.push({ label: "标记为已解决", primary: true, hint: "git add 该文件", onClick: () => void runAction("resolve", () => gitApi.stage(root!, [entry.path]), `已标记 ${entry.path} 为已解决`) });
      acts.push({ label: "查看冲突内容", onClick: () => void openDiff(entry, false) });
    } else {
      acts.push({ label: entry.untracked ? "查看文件内容" : "查看工作区差异", primary: true, onClick: () => void openDiff(entry, false) });
      acts.push({ label: "暂存", onClick: () => void runAction("stage", () => gitApi.stage(root!, [entry.path]), `已暂存 ${entry.path}`) });
      acts.push({ label: entry.untracked ? "丢弃文件" : "丢弃变更", className: "danger", onClick: () => void discard(entry) });
    }
    return acts;
  };

  const group = (title: string, rows: GitStatusEntry[], hint: string, kind: CtxState["group"]) => {
    if (rows.length === 0) return null;
    return (
      <div className="git-group">
        <div className="git-group-title" title={hint}>
          {title} <span>{rows.length}</span>
        </div>
        {rows.map((entry) => (
          <div
            className={`git-row${entry.conflict ? " conflict" : ""}`}
            key={`${kind}-${entry.path}-${entry.oldPath ?? ""}`}
            title={`${entry.path}${entry.oldPath ? ` ← ${entry.oldPath}` : ""} · 单击查看差异 / 右键更多操作`}
            onClick={() => void openDiff(entry, kind === "staged")}
            onContextMenu={(e: ReactMouseEvent) => {
              e.preventDefault();
              setCtx({ x: e.clientX, y: e.clientY, entry, group: kind });
            }}
          >
            <Icon name="file" />
            <span className="git-path">{entry.path}</span>
            <span className="git-code">{codeOf(entry)}</span>
          </div>
        ))}
      </div>
    );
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
  if (error) {
    const notRepo = /not a git repository/i.test(error);
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{notRepo ? "当前项目尚未初始化 Git 仓库" : "读取仓库状态失败"}</div>
        <div title={error}>{error}</div>
        <button type="button" className="btn" onClick={refresh}>
          重试
        </button>
      </div>
    );
  }
  if (!snapshot) return <div className="side-loading">正在读取仓库状态…</div>;

  const changes =
    snapshot.staged.length +
    snapshot.changes.length +
    snapshot.conflicts.length +
    snapshot.untracked.length;

  return (
    <div className="git-pane">
      <div className="git-head" title={detect.version ?? ""}>
        <Icon name="branch" />
        <span className="git-branch">
          {snapshot.branch ?? (snapshot.detached ? "分离 HEAD" : "未知分支")}
        </span>
        {(snapshot.ahead > 0 || snapshot.behind > 0) && (
          <span className="git-ab">
            ↑{snapshot.ahead} ↓{snapshot.behind}
          </span>
        )}
        <button
          type="button"
          className="git-graph-open"
          title="打开 Git Graph 提交历史"
          onClick={() => useBuffersStore.getState().openGitGraph()}
        >
          <Icon name="graph" />
          <span>Graph</span>
        </button>
        <button type="button" className="git-refresh" title="刷新状态" onClick={refresh}>
          <Icon name="refresh" />
        </button>
      </div>

      {snapshot.conflicts.length > 0 && (
        <div className="git-conflict-banner">
          <div>检测到 {snapshot.conflicts.length} 个未解决冲突，提交前请先处理</div>
          <div className="git-conflict-actions">
            <button
              type="button"
              className="btn mini-btn"
              disabled={busy}
              onClick={() =>
                void runAction(
                  "resolve",
                  () => gitApi.stage(root, snapshot.conflicts.map((e) => e.path)),
                  "已标记全部冲突为已解决",
                )
              }
            >
              全部标记已解决
            </button>
            <button
              type="button"
              className="btn mini-btn"
              disabled={busy}
              onClick={async () => {
                const ok = await confirm("确定中止当前合并？未提交的合并改动将丢失。", {
                  title: "中止合并",
                  kind: "warning",
                  okLabel: "中止",
                  cancelLabel: "取消",
                });
                if (ok) await runAction("abort", () => gitApi.abortMerge(root), "已中止合并");
              }}
            >
              中止合并
            </button>
          </div>
        </div>
      )}

      <div className="git-scroll">
        {changes === 0 ? (
          <div className="git-clean">工作区干净，没有待提交的变更</div>
        ) : (
          <>
            {group("冲突", snapshot.conflicts, "需要先解决冲突再提交", "conflicts")}
            {group("已暂存", snapshot.staged, "将随下次提交一起写入", "staged")}
            {group("更改", snapshot.changes, "尚未暂存的工作区改动", "changes")}
            {group("未跟踪", snapshot.untracked, "尚未加入版本控制", "untracked")}
          </>
        )}
      </div>

      <div className="git-commit">
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void commit();
            }
          }}
          placeholder="提交消息（Ctrl+Enter 提交）"
          rows={3}
          disabled={snapshot.conflicts.length > 0}
        />
        {missingIdentity && (
          <div className="git-identity-hint">
            未配置 Git 身份。请在终端执行 git config user.name "姓名" 与 git config user.email "邮箱"。
            <button type="button" className="btn mini-btn" onClick={openTerminal}>
              打开内置终端
            </button>
          </div>
        )}
        <div className="git-commit-bar">
          <label className="git-amend" title="改写上一次提交（需已有提交）">
            <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} />
            amend
          </label>
          <button
            type="button"
            className="btn primary mini-btn"
            disabled={!message.trim() || !identityReady || busy || snapshot.conflicts.length > 0}
            title={missingIdentity ? "请先配置 user.name / user.email" : "提交已暂存的变更"}
            onClick={() => void commit()}
          >
            {busy ? "处理中…" : "提交"}
          </button>
        </div>
      </div>

      {ctx && (
        <InsertCtxMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          actions={ctxActions(ctx).map((a) => ({
            ...a,
            onClick: () => {
              setCtx(null);
              a.onClick();
            },
          }))}
        />
      )}
    </div>
  );
}
