// Git 客户端集成 · G0：源代码管理侧栏骨架（只读状态视图 + 探测降级）。
// 暂存/提交/丢弃等动作在 G1 接入；此处只验证「探测 → 仓库状态 → 侧栏呈现」链路。
import { useEffect, useState } from "react";
import { useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { detectGit, gitApi, gitErrorText } from "./gitClient";
import { statusSnapshot } from "./statusModel";
import type { GitDetect, GitStatusEntry, GitStatusSnapshot } from "@/types/git";

function codeOf(entry: GitStatusEntry): string {
  if (entry.untracked) return "U";
  if (entry.conflict) return `${entry.index}${entry.worktree}`;
  return entry.index !== "." ? entry.index : entry.worktree;
}

function group(title: string, entries: GitStatusEntry[], hint: string) {
  if (entries.length === 0) return null;
  return (
    <div className="git-group">
      <div className="git-group-title" title={hint}>
        {title} <span>{entries.length}</span>
      </div>
      {entries.map((entry) => (
        <div
          className="git-row"
          key={`${entry.path}-${entry.oldPath ?? ""}`}
          title={`${entry.path}${entry.oldPath ? ` ← ${entry.oldPath}` : ""}`}
        >
          <Icon name="file" />
          <span className="git-path">{entry.path}</span>
          <span className="git-code">{codeOf(entry)}</span>
        </div>
      ))}
    </div>
  );
}

export default function GitSCMView() {
  const root = useProjectStore((s) => s.root);
  const [detect, setDetect] = useState<GitDetect | null>(null);
  const [snapshot, setSnapshot] = useState<GitStatusSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let alive = true;
    void detectGit().then((d) => {
      if (alive) setDetect(d);
    });
    return () => {
      alive = false;
    };
  }, []);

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

  const retryDetect = () => {
    setDetect(null);
    void detectGit(true).then(setDetect);
  };

  if (!detect) return <div className="side-loading">正在检测 Git…</div>;
  if (!detect.available) {
    return (
      <div className="side-empty">
        <Icon name="alert" size={22} />
        <div>{detect.error ?? "未检测到 Git"}</div>
        <button type="button" className="btn" onClick={retryDetect}>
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
        <button type="button" className="btn" onClick={() => setRevision((r) => r + 1)}>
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
          className="git-refresh"
          title="刷新状态"
          onClick={() => setRevision((r) => r + 1)}
        >
          <Icon name="refresh" />
        </button>
      </div>
      {changes === 0 ? (
        <div className="git-clean">工作区干净，没有待提交的变更</div>
      ) : (
        <>
          {group("冲突", snapshot.conflicts, "需要先解决冲突再提交")}
          {group("已暂存", snapshot.staged, "将随下次提交一起写入")}
          {group("更改", snapshot.changes, "尚未暂存的工作区改动")}
          {group("未跟踪", snapshot.untracked, "尚未加入版本控制")}
        </>
      )}
    </div>
  );
}
