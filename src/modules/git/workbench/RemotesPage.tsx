// Git 工作台 · U3：远程页（同步卡 + 远程列表 + 添加/编辑弹窗）。
// 网络操作全部经 RemoteSyncCard / remoteActions；这里只负责列表与远程配置。
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useProjectStore } from "@/project/useProject";
import { notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import GitSection from "./GitSection";
import GitModal from "./GitModal";
import RemoteSyncCard from "./RemoteSyncCard";
import NetworkLogDrawer from "./NetworkLogDrawer";
import { initGitRepoBridge, useGitRepoStore } from "./gitRepoStore";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import {
  maskUrl,
  remoteNameError,
  remoteUrlError,
  type GitRemoteRow,
} from "../remoteModel";
import {
  addRemote,
  copyRemoteUrl,
  fetchRemote,
  removeRemote,
  updateRemoteUrl,
} from "./remoteActions.ts";
import { openTerminal } from "./branchActions.ts";
import HostingLoginModal from "./HostingLoginModal";
import CreateRepoModal from "./CreateRepoModal";
import { initHostingBridge, preferredProvider, useHostingStore } from "./hostingStore";
import { HOSTING_PROVIDERS, providerLabel } from "../hostingModel";
import HostingMark from "./HostingMark";
import type { HostingAccount, HostingCreateResult, HostingProviderId } from "@/types/hosting";

type Dialog = { kind: "add" } | { kind: "edit"; row: GitRemoteRow } | null;
type HostingDialog =
  | { kind: "login"; provider: HostingProviderId }
  | { kind: "create"; provider: HostingProviderId; account: HostingAccount }
  | null;

interface CtxState {
  x: number;
  y: number;
  row: GitRemoteRow;
}

export default function RemotesPage() {
  const root = useProjectStore((s) => s.root);
  const detect = useGitRepoStore((s) => s.detect);
  const remotesSlot = useGitRepoStore((s) => s.remotes);
  const snapshot = useGitRepoStore((s) => s.status.data);
  const selection = useGitWorkbenchStore((s) => s.selection);
  const accounts = useHostingStore((s) => s.accounts);
  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [hostingDialog, setHostingDialog] = useState<HostingDialog>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    initGitRepoBridge();
    initHostingBridge();
    void useGitRepoStore.getState().runDetect();
  }, []);

  useEffect(() => {
    if (!root || !detect?.available) return;
    const st = useGitRepoStore.getState();
    void st.ensure("remotes");
    void st.ensure("syncPreview");
    void st.ensure("status");
    void st.ensure("branchList");
  }, [root, detect?.available]);

  const remotes = remotesSlot.data ?? [];

  const openDialog = (next: Dialog) => {
    setDialog(next);
    setName(next?.kind === "edit" ? next.row.name : "");
    setUrl(next?.kind === "edit" ? next.row.fetchUrl : "");
    setErr(null);
  };

  const submit = async () => {
    if (!root || !dialog) return;
    const eName = dialog.kind === "add" ? remoteNameError(name) : null;
    const eUrl = remoteUrlError(url);
    if (eName || eUrl) {
      setErr(eName ?? eUrl);
      return;
    }
    setBusy(true);
    const error =
      dialog.kind === "add"
        ? await addRemote(root, name.trim(), url.trim())
        : await updateRemoteUrl(root, dialog.row.name, url.trim());
    setBusy(false);
    if (error) setErr(error);
    else setDialog(null);
  };

  const select = (row: GitRemoteRow) => {
    useGitWorkbenchStore.getState().setSelection({ kind: "remote", id: row.name });
    useGitWorkbenchStore.getState().setTab("details", true);
  };

  const startHosting = (provider: HostingProviderId) => {
    const account = useHostingStore.getState().accounts[provider];
    setHostingDialog(account ? { kind: "create", provider, account } : { kind: "login", provider });
  };

  const onLoginDone = (account: HostingAccount) => {
    setHostingDialog({ kind: "create", provider: account.provider, account });
  };

  const onCreated = (result: HostingCreateResult) => {
    notify(
      result.linked
        ? `已创建 ${result.repo.fullName}，并添加为 ${result.remoteName}`
        : `已创建 ${result.repo.fullName}（远程未关联）`,
    );
    const st = useGitRepoStore.getState();
    void st.reload("remotes");
    void st.reload("refs");
    void st.reload("branchList");
  };

  const logoutHosting = async (provider: HostingProviderId) => {
    await useHostingStore.getState().logout(provider);
    notify(`已退出 ${providerLabel(provider)}`);
  };

  const ctxActions = (row: GitRemoteRow): CtxAction[] => [
    {
      label: "Fetch 此远程",
      primary: true,
      onClick: () => void fetchRemote(root!, row.name, false),
    },
    { label: "编辑 URL…", onClick: () => openDialog({ kind: "edit", row }) },
    { label: "复制 URL（含令牌，二次确认）", onClick: () => void copyRemoteUrl(row.fetchUrl) },
    { label: "在终端处理该远程", onClick: openTerminal },
    {
      label: "删除远程…",
      className: "danger",
      onClick: () => void removeRemote(root!, row),
    },
  ];

  if (!root) return <div className="git-page-empty">未打开项目</div>;

  return (
    <div className="git-page">
      <div className="git-page-head">
        <Icon name="cloud" />
        <span>远程</span>
        <span className="git-page-counts">
          {remotes.length} 个远程
          {snapshot?.upstream ? ` · upstream ${snapshot.upstream}` : " · 当前分支未设置上游"}
        </span>
        <span className="git-head-actions">
          <button
            type="button"
            className="btn mini-btn primary"
            onClick={() => startHosting(preferredProvider(accounts))}
          >
            ＋ 新建仓库
          </button>
          <button type="button" className="btn mini-btn" onClick={() => openDialog({ kind: "add" })}>
            添加已有
          </button>
        </span>
      </div>

      <div className="git-page-body">
        {Object.keys(accounts).length > 0 && (
          <div className="git-hosting-accounts">
            {HOSTING_PROVIDERS.map((id) => {
              const acc = accounts[id];
              if (!acc) return null;
              return (
                <div key={id} className="git-hosting-account">
                  <span className="git-hosting-avatar">{acc.login.slice(0, 1).toUpperCase()}</span>
                  <span className="git-hosting-account-name">{acc.login}</span>
                  <span className="git-hosting-hint">{providerLabel(id)}</span>
                  <button
                    type="button"
                    className="btn mini-btn"
                    onClick={() => void logoutHosting(id)}
                  >
                    登出
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {snapshot && <RemoteSyncCard root={root} snapshot={snapshot} onAddRemote={() => openDialog({ kind: "add" })} />}

        {remotesSlot.error ? (
          <div className="git-page-empty">{remotesSlot.error}</div>
        ) : !remotesSlot.loaded && !remotesSlot.data ? (
          <div className="side-loading">正在读取远程…</div>
        ) : remotes.length === 0 ? (
          <div className="git-page-empty">
            <div>当前仓库还没有远程</div>
            <div className="git-hosting-hint">选一种方式开始</div>
            <div className="git-hosting-entry-cards">
              <div className="git-hosting-entry primary">
                <div className="git-hosting-entry-title">新建远程仓库</div>
                <div className="git-hosting-hint">登录平台，建好后自动设为 origin</div>
                <div className="git-hosting-platforms">
                  {HOSTING_PROVIDERS.map((id) => (
                    <button
                      key={id}
                      type="button"
                      className="btn mini-btn"
                      onClick={() => startHosting(id)}
                    >
                      <HostingMark provider={id} />
                      {providerLabel(id)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="git-hosting-entry">
                <div className="git-hosting-entry-title">关联已有远程</div>
                <div className="git-hosting-hint">已有仓库地址，直接填写 URL</div>
                <button
                  type="button"
                  className="btn mini-btn"
                  onClick={() => openDialog({ kind: "add" })}
                >
                  填写远程 URL
                </button>
              </div>
            </div>
          </div>
        ) : (
          <GitSection title="远程列表" hint="URL 中的认证段默认打码；复制原始 URL 需二次确认" count={remotes.length}>
            {remotes.map((row) => {
              const selected = selection?.kind === "remote" && selection.id === row.name;
              return (
                <div
                  key={row.name}
                  className={`git-remote-row${selected ? " selected" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => select(row)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      select(row);
                    }
                  }}
                  onContextMenu={(e: ReactMouseEvent) => {
                    e.preventDefault();
                    setCtx({ x: e.clientX, y: e.clientY, row });
                  }}
                >
                  <span className="git-remote-name">{row.name}</span>
                  <span className="git-remote-url" title={maskUrl(row.fetchUrl)}>
                    {maskUrl(row.fetchUrl)}
                  </span>
                  <span className="git-remote-default" title="默认分支">
                    {row.defaultBranch ?? "未知"}
                  </span>
                  <span className="git-remote-count" title="跟踪分支数">
                    {row.trackingCount} 个跟踪分支
                  </span>
                  <button
                    type="button"
                    className="btn mini-btn"
                    title={`Fetch ${row.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void fetchRemote(root, row.name, false);
                    }}
                  >
                    Fetch
                  </button>
                  <button
                    type="button"
                    className="git-ref-more"
                    title="更多远程动作"
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setCtx({ x: r.left, y: r.bottom + 2, row });
                    }}
                  >
                    ⋯
                  </button>
                </div>
              );
            })}
          </GitSection>
        )}
      </div>

      <NetworkLogDrawer />

      {ctx && (
        <InsertCtxMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          actions={ctxActions(ctx.row).map((a) => ({
            ...a,
            onClick: () => {
              setCtx(null);
              a.onClick();
            },
          }))}
        />
      )}

      {dialog && (
        <GitModal
          title={dialog.kind === "add" ? "添加远程" : `编辑 ${dialog.row.name} 的 URL`}
          busy={busy}
          onClose={() => setDialog(null)}
          footer={
            <>
              <button type="button" className="btn mini-btn" onClick={() => setDialog(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn mini-btn primary"
                disabled={busy || !url.trim() || (dialog.kind === "add" && !name.trim())}
                onClick={() => void submit()}
              >
                {dialog.kind === "add" ? "添加" : "保存"}
              </button>
            </>
          }
        >
          {dialog.kind === "add" && (
            <label className="git-modal-field">
              <span>名称</span>
              <input
                autoFocus
                value={name}
                placeholder="origin"
                onChange={(e) => {
                  setName(e.target.value);
                  setErr(null);
                }}
              />
            </label>
          )}
          <label className="git-modal-field">
            <span>URL</span>
            <input
              value={url}
              placeholder="https://github.com/user/repo.git 或 git@github.com:user/repo.git"
              onChange={(e) => {
                setUrl(e.target.value);
                setErr(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
          </label>
          {err && <div className="git-modal-error">{err}</div>}
        </GitModal>
      )}

      {hostingDialog?.kind === "login" && (
        <HostingLoginModal
          provider={hostingDialog.provider}
          onClose={() => setHostingDialog(null)}
          onDone={onLoginDone}
        />
      )}
      {hostingDialog?.kind === "create" && (
        <CreateRepoModal
          provider={hostingDialog.provider}
          account={hostingDialog.account}
          root={root}
          existingRemotes={remotes.map((r) => r.name)}
          onClose={() => setHostingDialog(null)}
          onCreated={onCreated}
        />
      )}
    </div>
  );
}
