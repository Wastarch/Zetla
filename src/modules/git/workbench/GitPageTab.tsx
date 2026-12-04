// Git 工作台 · U0：git-page 伪 buffer 的页面渲染。
// 本切片只接通 changes（占位级：计数 + 只读文件列表 + 入口，不做过滤/批量/增删统计，U1 接通）；
// 其余页面给出「未接通」说明，不渲染任何无行为的按钮。
import { useEffect } from "react";
import { Icon } from "@/ui/Icon";
import { useBuffersStore } from "@/editor/useBuffers";
import { useProjectStore } from "@/project/useProject";
import GitSection from "./GitSection";
import GitFileRow from "./GitFileRow";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { changeCounts, changeSummaryText } from "./repoSummary";
import { gitPageIcon, gitPageLabel } from "./pageModel";
import type { GitPage, GitStatusEntry } from "@/types/git";

type GroupKind = "conflicts" | "staged" | "changes" | "untracked";

const GROUPS: Array<{ kind: GroupKind; title: string; hint: string }> = [
  { kind: "conflicts", title: "冲突", hint: "需要先解决冲突再提交" },
  { kind: "staged", title: "已暂存", hint: "将随下次提交一起写入" },
  { kind: "changes", title: "更改", hint: "尚未暂存的工作区改动" },
  { kind: "untracked", title: "未跟踪", hint: "尚未加入版本控制" },
];

export default function GitPageTab({ page }: { page: GitPage }) {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const slot = useGitRepoStore((s) => s.status);

  useEffect(() => {
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    void useGitRepoStore.getState().ensure("status");
  }, [root, detect?.available]);

  if (page !== "changes") {
    const slice = page === "history" ? "U4" : "U3";
    return (
      <div className="git-page">
        <div className="git-page-head">
          <Icon name={gitPageIcon(page)} />
          <span>{gitPageLabel(page)}</span>
        </div>
        <div className="git-page-empty">
          该页面尚未接通（{slice}）。当前可用：侧栏源代码管理、差异审阅、Git Graph。
        </div>
      </div>
    );
  }

  const snapshot = slot.data;
  const counts = changeCounts(snapshot);

  const openDiff = (entry: GitStatusEntry, staged: boolean) => {
    if (!root) return;
    useBuffersStore.getState().openDiff({
      path: entry.path,
      staged,
      untracked: entry.untracked,
      text: "",
    });
  };

  return (
    <div className="git-page">
      <div className="git-page-head">
        <Icon name={gitPageIcon(page)} />
        <span>{gitPageLabel(page)}</span>
        <span className="git-page-counts">
          {counts.total} 个文件
          {counts.staged > 0 ? ` · 已暂存 ${counts.staged}` : ""}
          {counts.changes > 0 ? ` · 未暂存 ${counts.changes}` : ""}
          {counts.conflicts > 0 ? ` · 冲突 ${counts.conflicts}` : ""}
          {counts.untracked > 0 ? ` · 未跟踪 ${counts.untracked}` : ""}
        </span>
        <button
          type="button"
          className="btn mini-btn"
          title="打开 Git Graph 提交历史"
          onClick={() => useBuffersStore.getState().openGitGraph()}
        >
          打开 Graph
        </button>
      </div>

      {slot.error ? (
        <div className="git-page-empty">{slot.error}</div>
      ) : !snapshot ? (
        <div className="side-loading">正在读取仓库状态…</div>
      ) : counts.total === 0 ? (
        <div className="git-page-empty">{changeSummaryText(counts)}</div>
      ) : (
        <div className="git-page-body">
          {GROUPS.map((g) => {
            const rows = snapshot[g.kind];
            if (rows.length === 0) return null;
            return (
              <GitSection key={g.kind} title={g.title} hint={g.hint} count={rows.length}>
                {rows.map((entry) => (
                  <GitFileRow
                    key={`${g.kind}-${entry.path}-${entry.oldPath ?? ""}`}
                    entry={entry}
                    onOpen={() => openDiff(entry, g.kind === "staged")}
                    onContextMenu={() => {
                      /* U0 占位页不提供右键菜单（文件级动作在侧栏 / U1 接通） */
                    }}
                  />
                ))}
              </GitSection>
            );
          })}
        </div>
      )}
    </div>
  );
}
