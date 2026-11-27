// Git 客户端集成 · G3：状态栏分支 chip（分支名 / detached 短哈希 / 脏点 / ahead-behind）。
// 独立组件由 StatusBar 挂载；仅当 git 模块启用 + git 可用 + 打开仓库时渲染，避免污染核心状态栏。
// 点击弹分支菜单：本地分支切换（当前高亮）+ 新建分支（输入态浮层，中文名可用）。
import { useEffect, useRef, useState } from "react";
import { bus } from "@/core/bus";
import { BusEvents } from "@/ipc/events";
import { gitApi } from "@/ipc/invoke";
import { useModuleList } from "@/modules/useModuleList";
import { notify, useProjectStore } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import {
  aheadBehindLabel,
  branchChipLabel,
  branchNameError,
  parseBranches,
  switchableBranches,
} from "./branchModel";
import { detectGit, gitErrorText } from "./gitClient";
import { publishGitMutation } from "./gitMutations";
import { statusSnapshot } from "./statusModel";
import type {
  GitBranchItem,
  GitDetect,
  GitMutatedPayload,
  GitStatusSnapshot,
} from "@/types/git";

type Pos = { x: number; y: number };

export default function GitBranchChip() {
  const root = useProjectStore((s) => s.root);
  const mods = useModuleList();
  const gitEnabled = mods.some((m) => m.id === "git" && m.enabled);

  const [detect, setDetect] = useState<GitDetect | null>(null);
  const [snapshot, setSnapshot] = useState<GitStatusSnapshot | null>(null);
  const [branches, setBranches] = useState<GitBranchItem[]>([]);
  const [revision, setRevision] = useState(0);
  const [menu, setMenu] = useState<Pos | null>(null);
  const [creating, setCreating] = useState(false);
  const [createPos, setCreatePos] = useState<Pos | null>(null);
  const [newName, setNewName] = useState("");
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!gitEnabled) return;
    let alive = true;
    void detectGit().then((d) => {
      if (alive) setDetect(d);
    });
    return () => {
      alive = false;
    };
  }, [gitEnabled]);

  // 任何 git 动作（含 Graph 内 checkout）→ 重读分支状态与分支列表
  useEffect(() => {
    return bus.on(BusEvents.gitMutated, (raw) => {
      const payload = raw as GitMutatedPayload | undefined;
      if (payload?.root && root && payload.root !== root) return;
      setRevision((r) => r + 1);
    });
  }, [root]);

  useEffect(() => {
    if (!root || !gitEnabled || !detect?.available) {
      setSnapshot(null);
      setBranches([]);
      return;
    }
    let alive = true;
    void gitApi.status(root).then((raw) => {
      if (alive) setSnapshot(statusSnapshot(raw));
    }).catch(() => {
      if (alive) setSnapshot(null);
    });
    void gitApi.branches(root).then((raw) => {
      if (alive) setBranches(parseBranches(raw.raw));
    }).catch(() => {
      if (alive) setBranches([]);
    });
    return () => {
      alive = false;
    };
  }, [root, gitEnabled, detect?.available, revision]);

  if (!gitEnabled || !detect?.available || !root || !snapshot) return null;

  const label = branchChipLabel(snapshot);
  const ab = aheadBehindLabel(snapshot.ahead, snapshot.behind);
  const changeCount =
    snapshot.staged.length + snapshot.changes.length + snapshot.conflicts.length + snapshot.untracked.length;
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
