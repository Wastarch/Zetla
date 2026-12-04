// Git 客户端集成 · G1 → U0：源代码管理侧栏容器。
// U0 起本文件只做编排：数据来自 gitRepoStore（状态单源），UI 拆到 workbench/ 下四个组件。
// 动作语义与 G1 完全一致：暂存 / 取消暂存 / 丢弃 / 提交 / 标记已解决 / 中止合并，
// 成功后发 git:mutated（由 gitMutations 触发缓冲重读与项目树刷新）。
import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useAppStore } from "@/core/store";
import { gitApi } from "@/ipc/invoke";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore, notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { gitErrorText } from "./gitClient";
import { publishGitMutation } from "./gitMutations";
import { initGitRepoBridge, useGitRepoStore } from "./workbench/gitRepoStore";
import GitRepoHeader from "./workbench/GitRepoHeader";
import GitSection from "./workbench/GitSection";
import GitFileRow from "./workbench/GitFileRow";
import GitCommitBox from "./workbench/GitCommitBox";
import { changeCounts } from "./workbench/repoSummary";
import type { GitMutatedPayload, GitStatusEntry } from "@/types/git";

type GroupKind = "conflicts" | "staged" | "changes" | "untracked";

interface CtxState {
  x: number;
  y: number;
  entry: GitStatusEntry;
  group: GroupKind;
}

export default function GitSCMView() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const statusSlot = useGitRepoStore((s) => s.status);
  const identitySlot = useGitRepoStore((s) => s.identity);
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState<CtxState | null>(null);

  // 事件桥（幂等）+ 能力探测；数据按槽懒加载
  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("status");
    void st.ensure("identity");
  }, [root, detect?.available]);

  const refresh = useCallback(() => {
    void useGitRepoStore.getState().reload("status");
    void useGitRepoStore.getState().reload("identity");
  }, []);

  /** 统一动作执行器：成功发总线事件（含重读/树刷新），失败只弹 toast */
  const runAction = useCallback(
    async (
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
    },
    [root, busy],
  );

  // D1：只传路径与视角，统一 diff 原文不再预取 —— DiffTab 进会话后由 git_diff_hunks
  // 直接拿结构化 hunk（少一次 git 子进程，GBK 正文只走一条解码链）。
  const openDiff = (entry: GitStatusEntry, staged: boolean) => {
    if (!root) return;
    useBuffersStore.getState().openDiff({
      path: entry.path,
      staged,
      untracked: entry.untracked,
      text: "",
    });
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

  const commit = useCallback(
    async (message: string, amend: boolean): Promise<boolean> => {
      if (!root || !message.trim() || busy) return false;
      return runAction("commit", () => gitApi.commit(root, message, amend), "提交成功");
    },
    [root, busy, runAction],
  );

  const openTerminal = () => {
    const st = useAppStore.getState();
    if (!st.logVisible) st.toggleLog();
    st.setLogTab("terminal");
  };

  const ctxActions = (state: CtxState): CtxAction[] => {
    const { entry, group } = state;
    const acts: CtxAction[] = [];
    if (group === "staged") {
      acts.push({ label: "查看暂存区差异", primary: true, onClick: () => openDiff(entry, true) });
      acts.push({ label: "取消暂存", onClick: () => void runAction("unstage", () => gitApi.unstage(root!, [entry.path]), `已取消暂存 ${entry.path}`) });
    } else if (group === "conflicts") {
      acts.push({ label: "标记为已解决", primary: true, hint: "git add 该文件", onClick: () => void runAction("resolve", () => gitApi.stage(root!, [entry.path]), `已标记 ${entry.path} 为已解决`) });
      acts.push({ label: "查看冲突内容", onClick: () => openDiff(entry, false) });
    } else {
      acts.push({ label: entry.untracked ? "查看文件内容" : "查看工作区差异", primary: true, onClick: () => openDiff(entry, false) });
      acts.push({ label: "暂存", onClick: () => void runAction("stage", () => gitApi.stage(root!, [entry.path]), `已暂存 ${entry.path}`) });
      acts.push({ label: entry.untracked ? "丢弃文件" : "丢弃变更", className: "danger", onClick: () => void discard(entry) });
    }
    return acts;
  };

  if (!detect) return <div className="side-loading">正在检测 Git…</div>;
  if (!detect.available) {
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{detect.error ?? "未检测到 Git"}</div>
        <button
          type="button"
          className="btn"
          onClick={() => void useGitRepoStore.getState().runDetect(true)}
        >
          重新检测
        </button>
      </div>
    );
  }
  if (!root) return <div className="side-empty">未打开项目</div>;
  if (statusSlot.error) {
    const notRepo = /not a git repository/i.test(statusSlot.error);
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{notRepo ? "当前项目尚未初始化 Git 仓库" : "读取仓库状态失败"}</div>
        <div title={statusSlot.error}>{statusSlot.error}</div>
        <button type="button" className="btn" onClick={refresh}>
          重试
        </button>
      </div>
    );
  }
  const snapshot = statusSlot.data;
  if (!snapshot) return <div className="side-loading">正在读取仓库状态…</div>;

  const identity = identitySlot.data;
  const identityReady = !!identity?.name && !!identity?.email;
  const missingIdentity = identity !== null && !identityReady;
  const counts = changeCounts(snapshot);

  const section = (title: string, rows: GitStatusEntry[], hint: string, kind: GroupKind) => {
    if (rows.length === 0) return null;
    return (
      <GitSection key={kind} title={title} hint={hint} count={rows.length}>
        {rows.map((entry) => (
          <GitFileRow
            key={`${kind}-${entry.path}-${entry.oldPath ?? ""}`}
            entry={entry}
            onOpen={() => openDiff(entry, kind === "staged")}
            onContextMenu={(e: ReactMouseEvent) =>
              setCtx({ x: e.clientX, y: e.clientY, entry, group: kind })
            }
          />
        ))}
      </GitSection>
    );
  };

  return (
    <div className="git-pane">
      <GitRepoHeader snapshot={snapshot} version={detect.version} onRefresh={refresh} />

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
        {counts.total === 0 ? (
          <div className="git-clean">工作区干净，没有待提交的变更</div>
        ) : (
          <>
            {section("冲突", snapshot.conflicts, "需要先解决冲突再提交", "conflicts")}
            {section("已暂存", snapshot.staged, "将随下次提交一起写入", "staged")}
            {section("更改", snapshot.changes, "尚未暂存的工作区改动", "changes")}
            {section("未跟踪", snapshot.untracked, "尚未加入版本控制", "untracked")}
          </>
        )}
      </div>

      <GitCommitBox
        blocked={snapshot.conflicts.length > 0}
        busy={busy}
        identityReady={identityReady}
        missingIdentity={missingIdentity}
        onCommit={commit}
        onOpenTerminal={openTerminal}
      />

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
