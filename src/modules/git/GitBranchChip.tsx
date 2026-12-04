// Git 客户端集成 · G3 → U0：状态栏分支 chip（分支名 / detached 短哈希 / 脏点 / ahead-behind）。
// 独立组件由 StatusBar 挂载；仅当 git 模块启用 + git 可用 + 打开仓库时渲染，避免污染核心状态栏。
// 点击弹分支菜单：本地分支切换（当前高亮）+ 新建分支（输入态浮层，中文名可用）。
// U0 起数据来自 gitRepoStore（状态单源），不再自行拉 status / branches。
import { useEffect, useRef, useState } from "react";
import { gitApi } from "@/ipc/invoke";
import { useModuleList } from "@/modules/useModuleList";
import { notify, useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import {
  aheadBehindLabel,
  branchChipLabel,
  branchNameError,
  switchableBranches,
} from "./branchModel";
import { gitErrorText } from "./gitClient";
import { publishGitMutation } from "./gitMutations";
import { initGitRepoBridge, useGitRepoStore } from "./workbench/gitRepoStore";
import { useGitWorkbenchStore } from "./workbench/gitWorkbenchStore";
import { changeCounts } from "./workbench/repoSummary";
import { useBuffersStore } from "@/editor/useBuffers";

type Pos = { x: number; y: number };

export default function GitBranchChip() {
  const root = useProjectStore((s) => s.root);
  const mods = useModuleList();
  const gitEnabled = mods.some((m) => m.id === "git" && m.enabled);

  const detect = useGitRepoStore((s) => s.detect);
  const snapshot = useGitRepoStore((s) => s.status.data);
  const branches = useGitRepoStore((s) => s.branches.data) ?? [];

  const [menu, setMenu] = useState<Pos | null>(null);
  const [creating, setCreating] = useState(false);
  const [createPos, setCreatePos] = useState<Pos | null>(null);
  const [newName, setNewName] = useState("");
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!gitEnabled) return;
    initGitRepoBridge();
    void useGitRepoStore.getState().runDetect();
  }, [gitEnabled]);

  // 任何 git 动作（含 Graph 内 checkout）→ 由 gitRepoStore 的事件桥统一去抖刷新
  useEffect(() => {
    if (!root || !gitEnabled || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("status");
    void st.ensure("branches");
  }, [root, gitEnabled, detect?.available]);

  if (!gitEnabled || !detect?.available || !root || !snapshot) return null;

  const label = branchChipLabel(snapshot);
  const ab = aheadBehindLabel(snapshot.ahead, snapshot.behind);
  const changeCount = changeCounts(snapshot).total;
  const dirty = changeCount > 0;

  const openMenu = () => {
    const r = anchorRef.current?.getBoundingClientRect();
    setMenu({ x: r?.left ?? 0, y: (r?.top ?? 0) - 4 });
    setCreating(false);
    setCreateErr(null);
  };

  const checkout = async (refr: string) => {
    if (!root || busy) return;
    setBusy(true);
    try {
      const result = await gitApi.checkoutRef(root, refr);
      publishGitMutation(root, "checkout", result);
      notify(`已切换到 ${refr}`);
    } catch (err) {
      notify(gitErrorText(err), "err");
    } finally {
      setBusy(false);
    }
  };

  const createBranch = async () => {
    if (!root || busy) return;
    const err = branchNameError(newName);
    if (err) {
      setCreateErr(err);
      return;
    }
    setBusy(true);
    try {
      const name = newName.trim();
      const result = await gitApi.branchCreate(root, name);
      publishGitMutation(root, "checkout", result);
      notify(`已创建并切换到 ${name}`);
      setCreating(false);
      setNewName("");
      setCreateErr(null);
    } catch (err) {
      setCreateErr(gitErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const openCreate = () => {
    const r = anchorRef.current?.getBoundingClientRect();
    setCreatePos({ x: r?.left ?? 0, y: (r?.top ?? 0) - 96 });
    setCreating(true);
    setNewName("");
    setCreateErr(null);
  };

  const openWorkbench = () => {
    useBuffersStore.getState().openGitWorkbench("changes");
  };

  const actions: CtxAction[] = [
    ...switchableBranches(branches).map<CtxAction>((b) => ({
      label: b.name,
      primary: b.current,
      hint: b.current ? "当前分支" : `切换到 ${b.name}`,
      disabled: busy || b.current,
      onClick: () => void checkout(b.name),
    })),
    {
      label: "＋ 新建分支…",
      hint: "创建分支并立即切换（支持中文名）",
      onClick: openCreate,
    },
    {
      label: "打开 Git 工作台",
      hint: "更改 / 图谱 / 分支 / 远程 / 储藏 / 历史",
      onClick: openWorkbench,
    },
    ...(snapshot.staged.length > 0
      ? [
          {
            label: `提交已暂存（${snapshot.staged.length}）…`,
            hint: "打开更改页并聚焦提交坞",
            onClick: () => {
              openWorkbench();
              useGitWorkbenchStore.getState().requestCommitFocus();
            },
          } satisfies CtxAction,
        ]
      : []),
  ];

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`sbtn git-chip${dirty ? " dirty" : ""}`}
        title={[
          snapshot.detached ? `HEAD  detached at ${label}` : `分支：${label}`,
          ab ? `ahead/behind：${ab}` : "",
          dirty ? `${changeCount} 处未提交变更` : "工作区干净",
          "点击切换分支 / 新建分支",
        ]
          .filter(Boolean)
          .join(" · ")}
        onClick={openMenu}
      >
        <Icon name="branch" />
        <span className="git-chip-name">{label}</span>
        {ab && <span className="git-chip-ab">{ab}</span>}
        {dirty && <span className="git-chip-dot" title="有未提交变更" />}
      </button>

      {menu && (
        <InsertCtxMenu
          x={menu.x}
          y={menu.y}
          actions={actions}
          onClose={() => {
            setMenu(null);
          }}
        />
      )}
      {creating && createPos && (
        <div
          className="ctx open git-branch-create"
          style={{ left: createPos.x, top: createPos.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="git-create-title">新建分支并切换</div>
          <input
            className="git-create-input"
            autoFocus
            value={newName}
            placeholder="分支名（支持中文 / -）"
            onChange={(e) => {
              setNewName(e.target.value);
              setCreateErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void createBranch();
              else if (e.key === "Escape") setCreating(false);
            }}
          />
          {createErr && <div className="git-create-err">{createErr}</div>}
          <div className="git-create-actions">
            <button type="button" className="btn mini-btn" onClick={() => setCreating(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn mini-btn primary"
              disabled={busy || !newName.trim()}
              onClick={() => void createBranch()}
            >
              创建
            </button>
          </div>
        </div>
      )}
    </>
  );
}
