// Git 工作台 · V1：更改页（页头 / 状态筛选 / 分组 / 构建产物建议 / 提交坞）。
// 提交坞固定在页底；干净态给最近 5 次提交与图谱入口，不放假操作。
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { gitApi } from "@/ipc/invoke";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { parseLog } from "../logModel";
import GitSection, { type GitBatchAction } from "./GitSection";
import GitFileRow from "./GitFileRow";
import ChangeFilterBar from "./ChangeFilterBar";
import GitBuildArtifactBar from "./GitBuildArtifactBar";
import CommitDock from "./CommitDock";
import { changeRowActions } from "./rowActions.ts";
import { useChangeFilterStore } from "./changeFilterStore.ts";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { changeCounts } from "./repoSummary";
import {
  filterActive,
  filterGroups,
  formatNumstat,
  isBuildArtifact,
  numstatFor,
} from "./changesModel.ts";
import { currentBranch, hasRemotes, primaryRemote, pushRemote } from "./remoteActions.ts";
import { useChangeActions } from "./useChangeActions.ts";
import { selectCommit } from "./commitActions.ts";
import type { GitLogEntry, GitStatusEntry } from "@/types/git";

type GroupKind = "conflicts" | "staged" | "changes" | "untracked";

const GROUPS: Array<{ kind: GroupKind; title: string; hint: string; batch?: string }> = [
  { kind: "conflicts", title: "冲突", hint: "需要先解决冲突再提交", batch: "全部标记已解决" },
  { kind: "staged", title: "已暂存", hint: "将随下次提交一起写入", batch: "全部取消" },
  { kind: "changes", title: "更改", hint: "尚未暂存的工作区改动", batch: "全部暂存" },
  { kind: "untracked", title: "未跟踪", hint: "尚未加入版本控制", batch: "全部暂存" },
];

const STATUS_CHIPS: Array<{ value: "all" | GroupKind; label: string }> = [
  { value: "all", label: "全部" },
  { value: "staged", label: "已暂存" },
  { value: "changes", label: "未暂存" },
  { value: "untracked", label: "未跟踪" },
  { value: "conflicts", label: "冲突" },
];

export default function ChangesPage() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const slot = useGitRepoStore((s) => s.status);
  const numstatSlot = useGitRepoStore((s) => s.numstat);
  const identitySlot = useGitRepoStore((s) => s.identity);
  const filter = useChangeFilterStore((s) => s.filter);
  const setStatus = useChangeFilterStore((s) => s.setStatus);
  const resetFilter = useChangeFilterStore((s) => s.reset);
  const actions = useChangeActions();
  const [recent, setRecent] = useState<GitLogEntry[]>([]);
  const [commitError, setCommitError] = useState<string | null>(null);
  const snapshot = slot.data;

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("status");
    void st.ensure("numstat");
    void st.ensure("identity");
    void st.ensure("remotes");
  }, [root, detect?.available]);

  // 干净态才拉最近 5 条提交；换项目 / 不再干净时清掉，避免旧仓库提交串页
  useEffect(() => {
    if (!root || !detect?.available || !snapshot?.clean) {
      setRecent([]);
      return;
    }
    let cancelled = false;
    void gitApi
      .logPage(root, 0, 5, "head", false)
      .then((raw) => {
        if (!cancelled) setRecent(parseLog(raw.raw).slice(0, 5));
      })
      .catch(() => {
        if (!cancelled) setRecent([]);
      });
    return () => {
      cancelled = true;
    };
  }, [root, detect?.available, snapshot?.clean]);

  const counts = changeCounts(snapshot);
  const groups = filterGroups(
    snapshot ?? { staged: [], changes: [], conflicts: [], untracked: [] },
    filter,
  );
  const filtered = filterActive(filter);
  const anyVisible =
    groups.staged.length + groups.changes.length + groups.conflicts.length + groups.untracked.length >
    0;
  const artifacts = (snapshot?.untracked ?? [])
    .filter((e) => isBuildArtifact(e.path))
    .map((e) => e.path);

  const identity = identitySlot.data;
  const identityReady = !!identity?.name && !!identity?.email;
  const missingIdentity = identity !== null && !identityReady;
  const blocked = (snapshot?.conflicts.length ?? 0) > 0;
  const unstagedCount = (snapshot?.changes.length ?? 0) + (snapshot?.untracked.length ?? 0);

  const refresh = () => {
    const st = useGitRepoStore.getState();
    void st.reload("status");
    void st.reload("numstat");
    void st.reload("identity");
  };

  const stageAll = () => {
    const paths = [
      ...(snapshot?.changes ?? []).map((e) => e.path),
      ...(snapshot?.untracked ?? []).map((e) => e.path),
    ];
    if (paths.length) void actions.stage(paths);
  };

  const commit = async (message: string, amend: boolean): Promise<boolean> => {
    const res = await actions.commit(message, amend);
    setCommitError(res.ok ? null : (res.error ?? "提交失败"));
    return res.ok;
  };

  // 提交成功即返回 true（清空消息）；推送失败只写错误条，不掩盖已提交的事实
  const commitAndPush = async (message: string, amend: boolean): Promise<boolean> => {
    if (!root) return false;
    const res = await actions.commit(message, amend);
    if (!res.ok) {
      setCommitError(res.error ?? "提交失败");
      return false;
    }
    setCommitError(null);
    const branch = currentBranch();
    if (!branch) {
      setCommitError("已提交，但当前是 detached HEAD，无法推送");
      return true;
    }
    const repo = useGitRepoStore.getState();
    if (!repo.remotes.data) await repo.ensure("remotes");
    if (!hasRemotes()) {
      setCommitError("已提交，但没有配置远程。到「远程」页添加后即可推送");
      return true;
    }
    const remote = primaryRemote();
    const upstream = useGitRepoStore.getState().status.data?.upstream ?? null;
    const out = await pushRemote(root, {
      remote,
      branch,
      publish: !upstream,
      forceWithLease: false,
    });
    if (!out.ok) setCommitError(`已提交，但推送失败：${out.error?.text ?? "未知错误"}`);
    return true;
  };

  const batchFor = (kind: GroupKind, label: string): GitBatchAction => ({
    label,
    disabled: actions.busy,
    onClick: () => {
      const paths = snapshot?.[kind].map((e) => e.path) ?? [];
      if (kind === "staged") void actions.unstage(paths);
      else if (kind === "conflicts") void actions.resolve(paths);
      else void actions.stage(paths);
    },
  });

  const row = (entry: GitStatusEntry, kind: GroupKind) => (
    <GitFileRow
      key={`${kind}-${entry.path}-${entry.oldPath ?? ""}`}
      entry={entry}
      compact={false}
      stat={formatNumstat(numstatFor(numstatSlot.data, entry, kind === "staged"))}
      actions={changeRowActions(actions, entry, kind)}
      onOpen={() => actions.openDiff(entry, kind === "staged")}
      onContextMenu={(e: ReactMouseEvent) => {
        // 全宽页沿用文件行 hover 动作；右键不另开菜单，避免与侧栏菜单行为分叉
        e.preventDefault();
      }}
    />
  );

  const statusChip = (value: "all" | GroupKind): number => {
    if (value === "all") return counts.total;
    return counts[value];
  };

  const hasChanges = counts.total > 0;

  return (
    <section className="gw-page gw-changes" aria-label="更改">
      <div className="gw-page-head">
        <span className="gw-page-title">更改</span>
        <span className="gw-page-count">
          {counts.total} 个文件 · 已暂存 {counts.staged} · 未暂存 {counts.changes + counts.untracked}
          {counts.conflicts > 0 ? ` · 冲突 ${counts.conflicts}` : ""}
        </span>
        <div className="gw-page-actions">
          <button
            type="button"
            className="btn mini-btn"
            title="暂存所有未暂存与未跟踪文件（冲突文件除外）"
            disabled={actions.busy || counts.changes + counts.untracked === 0}
            onClick={stageAll}
          >
            全部暂存
          </button>
          <button
            type="button"
            className="gw-icon-btn"
            title="刷新状态"
            aria-label="刷新状态"
            onClick={refresh}
          >
            <Icon name="refresh" size={13} />
          </button>
          <button
            type="button"
            className="gw-icon-btn"
            title="在终端处理仓库"
            aria-label="打开终端"
            onClick={actions.openTerminal}
          >
            <Icon name="terminal" size={13} />
          </button>
        </div>
      </div>

      <div className="gw-chg-toolbar" role="group" aria-label="变更筛选">
        {STATUS_CHIPS.map((chip) => (
          <button
            key={chip.value}
            type="button"
            className={`gw-chip${filter.status === chip.value ? " active" : ""}`}
            aria-pressed={filter.status === chip.value}
            onClick={() => setStatus(chip.value)}
          >
            {chip.label} <span>{statusChip(chip.value)}</span>
          </button>
        ))}
        <span className="gw-toolbar-sep" />
        <ChangeFilterBar compact />
        {filtered && (
          <button type="button" className="gw-link" onClick={resetFilter}>
            清除筛选
          </button>
        )}
      </div>

      <div className="gw-chg-scroll">
        {slot.error ? (
          <div className="gw-empty">
            <div className="gw-empty-title">读取仓库状态失败</div>
            <div className="gw-empty-desc">{slot.error}</div>
            <button type="button" className="btn mini-btn" onClick={refresh}>
              重试
            </button>
          </div>
        ) : !snapshot ? (
          <div className="side-loading">正在读取仓库状态…</div>
        ) : (
          <>
            {artifacts.length > 0 && (
              <GitBuildArtifactBar
                paths={artifacts}
                onAppend={actions.appendGitignore}
                busy={actions.busy}
              />
            )}
            {!anyVisible ? (
              <div className="gw-empty">
                {hasChanges ? (
                  <>
                    <div className="gw-empty-title">没有符合当前筛选条件的变更</div>
                    <div className="gw-empty-desc">调整筛选或清除条件后重试。</div>
                    {filtered && (
                      <button type="button" className="btn mini-btn" onClick={resetFilter}>
                        清除筛选
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <div className="gw-empty-ic">
                      <Icon name="check" size={22} />
                    </div>
                    <div className="gw-empty-title">工作区干净</div>
                    <div className="gw-empty-desc">没有未提交的变更。以下是最近提交：</div>
                    {recent.length > 0 && (
                      <div className="gw-recent">
                        {recent.map((c) => (
                          <button
                            key={c.oid}
                            type="button"
                            className="gw-recent-row"
                            title={`${c.oid.slice(0, 7)} · ${c.author}`}
                            onClick={() => {
                              useBuffersStore.getState().openGitWorkbench("graph");
                              selectCommit(c.oid, c.parents, c.subject);
                            }}
                          >
                            <span className="gw-recent-oid">{c.oid.slice(0, 7)}</span>
                            <span className="gw-recent-msg">{c.subject}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <button
                      type="button"
                      className="btn mini-btn"
                      onClick={() => useBuffersStore.getState().openGitWorkbench("graph")}
                    >
                      查看图谱 →
                    </button>
                  </>
                )}
              </div>
            ) : (
              GROUPS.map((g) => {
                const rows = groups[g.kind];
                if (rows.length === 0) return null;
                return (
                  <GitSection
                    key={g.kind}
                    title={g.title}
                    hint={g.hint}
                    count={rows.length}
                    batch={g.batch ? batchFor(g.kind, g.batch) : undefined}
                  >
                    {rows.map((entry) => row(entry, g.kind))}
                  </GitSection>
                );
              })
            )}
          </>
        )}
      </div>

      <CommitDock
        blocked={blocked}
        busy={actions.busy}
        identityReady={identityReady}
        missingIdentity={missingIdentity}
        staged={snapshot?.staged ?? []}
        numstat={numstatSlot.data}
        unstagedCount={unstagedCount}
        error={commitError}
        onCommit={commit}
        onCommitAndPush={commitAndPush}
        onOpenTerminal={actions.openTerminal}
      />
    </section>
  );
}
