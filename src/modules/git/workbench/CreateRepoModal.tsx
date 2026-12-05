// Git 客户端集成 · H：创建远程仓库弹窗。
// 建仓成功后由 RemotesPage 刷新远程列表；本弹窗只负责表单、结果与「推送当前分支」。
import { useEffect, useState } from "react";
import { hostingApi } from "@/ipc/invoke";
import type { HostingAccount, HostingCreateResult, HostingProviderId } from "@/types/hosting";
import GitModal from "./GitModal";
import { useHostingStore, hostingErrorText } from "./hostingStore";
import {
  addressPreview,
  defaultRemoteName,
  ownerHint,
  ownerStateOf,
  providerLabel,
  remoteNameConflict,
  repoNameError,
  visibilityOptions,
} from "../hostingModel";
import { useGitRepoStore } from "./gitRepoStore";
import { pushRemote } from "./remoteActions.ts";

interface Props {
  provider: HostingProviderId;
  account: HostingAccount;
  root: string;
  existingRemotes: string[];
  onClose: () => void;
  onCreated: (result: HostingCreateResult) => void;
}

export default function CreateRepoModal({
  provider,
  account,
  root,
  existingRemotes,
  onClose,
  onCreated,
}: Props) {
  const ownersSlot = useHostingStore((s) => s.owners[provider]);
  const branch = useGitRepoStore((s) => s.status.data?.branch ?? null);

  const [ownerLogin, setOwnerLogin] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState("private");
  const [autoInit, setAutoInit] = useState(false);
  const [gitignore, setGitignore] = useState("");
  const [license, setLicense] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [remoteName, setRemoteName] = useState(() => defaultRemoteName(existingRemotes));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HostingCreateResult | null>(null);

  useEffect(() => {
    void useHostingStore.getState().loadOwners(provider);
  }, [provider]);

  const personal = ownersSlot?.data?.personal ?? null;
  const orgs = ownersSlot?.data?.orgs ?? [];
  const ownerState = ownerStateOf(ownersSlot?.data ? orgs : null, ownersSlot?.error ?? null);

  useEffect(() => {
    if (!ownerLogin && personal) setOwnerLogin(personal.login);
  }, [ownerLogin, personal?.login]);

  const selectedOwner =
    personal && ownerLogin === personal.login
      ? personal
      : orgs.find((o) => o.login === ownerLogin) ?? personal;
  const nameError = name ? repoNameError(name) : null;
  const remoteError = remoteNameConflict(remoteName, existingRemotes);
  const preview = addressPreview(provider, account.host, selectedOwner?.login ?? "", name);
  const isGitlab = provider === "gitlab";
  const showInitTemplates = !isGitlab;

  const submit = async () => {
    const err = repoNameError(name);
    if (err) {
      setError(err);
      return;
    }
    if (remoteError) {
      setError(remoteError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await hostingApi.createRepo({
        provider,
        root,
        owner: selectedOwner?.login ?? account.login,
        ownerNamespaceId: selectedOwner?.namespaceId ?? null,
        name: name.trim(),
        description: description.trim(),
        private: visibility !== "public",
        visibility,
        autoInit,
        gitignoreTemplate: autoInit && showInitTemplates ? gitignore || null : null,
        licenseTemplate: autoInit && showInitTemplates ? license || null : null,
        defaultBranch: autoInit ? defaultBranch.trim() || null : null,
        remoteName: remoteName.trim(),
        linkRemote: true,
      });
      setResult(created);
      onCreated(created);
    } catch (err) {
      setError(hostingErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const pushCurrent = async () => {
    if (!result || !branch) return;
    setBusy(true);
    const res = await pushRemote(root, {
      remote: result.remoteName,
      branch,
      publish: true,
      forceWithLease: false,
    });
    setBusy(false);
    if (res.ok) onClose();
    else setError(res.error?.text ?? "推送失败");
  };

  if (result) {
    return (
      <GitModal
        title={result.linked ? "仓库已创建" : "仓库已创建，远程未关联"}
        onClose={onClose}
        footer={
          result.linked ? (
            <>
              <button type="button" className="btn mini-btn" onClick={onClose} disabled={busy}>
                稍后
              </button>
              <button
                type="button"
                className="btn mini-btn primary"
                onClick={() => void pushCurrent()}
                disabled={busy || !branch}
                title={branch ? undefined : "当前没有可推送的分支"}
              >
                推送 {branch ?? "当前分支"} 并设上游
              </button>
            </>
          ) : (
            <button type="button" className="btn mini-btn primary" onClick={onClose}>
              关闭
            </button>
          )
        }
      >
        {result.linked ? (
          <div className="git-hosting-result">
            <div className="git-hosting-result-head">
              <span className="git-hosting-tick">✓</span>
              <div>
                <div className="git-hosting-result-name">{result.repo.name}</div>
                <div className="git-hosting-hint">已添加为 {result.remoteName}</div>
              </div>
            </div>
            <div className="git-hosting-repo-url">
              <code>{result.repo.cloneUrl}</code>
              <button
                type="button"
                className="btn mini-btn"
                onClick={() => void navigator.clipboard?.writeText(result.repo.cloneUrl)}
              >
                复制
              </button>
            </div>
            <div className="git-hosting-note">
              {branch ? `当前分支 ${branch} 尚未推送到远端。` : "暂无提交，先提交后再推送。"}
            </div>
          </div>
        ) : (
          <div className="git-hosting-result">
            <div className="git-modal-error">
              平台建仓成功，但本地添加远程失败：{result.linkError ?? "未知原因"}
            </div>
            <div className="git-hosting-repo-url">
              <code>{`git remote add ${result.remoteName} ${result.repo.cloneUrl}`}</code>
              <button
                type="button"
                className="btn mini-btn"
                onClick={() =>
                  void navigator.clipboard?.writeText(
                    `git remote add ${result.remoteName} ${result.repo.cloneUrl}`,
                  )
                }
              >
                复制
              </button>
            </div>
            <div className="git-hosting-note">远端仓库不受影响，可稍后在「添加已有远程」中补关联。</div>
          </div>
        )}
        {error && <div className="git-modal-error">{error}</div>}
      </GitModal>
    );
  }

  return (
    <GitModal
      title={`新建远程仓库 · ${providerLabel(provider)}`}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn mini-btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn mini-btn primary"
            onClick={() => void submit()}
            disabled={busy || !!nameError || !!remoteError}
          >
            创建并关联远程
          </button>
        </>
      }
    >
      <div className="git-hosting-account">
        <span className="git-hosting-avatar">{account.login.slice(0, 1).toUpperCase()}</span>
        <span>
          {account.name}
          <span className="git-hosting-hint"> · {account.host.replace(/^https?:\/\//, "")}</span>
        </span>
      </div>

      <div className="git-modal-field">
        <span>归属</span>
        <select
          className="git-hosting-select"
          value={selectedOwner?.login ?? ""}
          onChange={(e) => setOwnerLogin(e.target.value)}
          disabled={ownerState === "loading"}
        >
          {personal && (
            <option value={personal.login}>
              {personal.name}（个人）
            </option>
          )}
          {orgs.map((o) => (
            <option key={o.login} value={o.login}>
              {o.name}（组织）
            </option>
          ))}
        </select>
        {ownerState !== "ready" && ownerState !== "loading" && (
          <div className="git-hosting-hint">{ownerHint(ownerState)}</div>
        )}
        {ownerState === "loading" && <div className="git-hosting-hint">正在读取组织…</div>}
      </div>

      <label className="git-modal-field">
        <span>仓库名</span>
        <input
          autoFocus
          value={name}
          placeholder="例如 test_1"
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        <div className="git-hosting-hint">{preview}</div>
        {nameError && <div className="git-modal-error">{nameError}</div>}
      </label>

      <label className="git-modal-field">
        <span>描述（可选）</span>
        <input
          value={description}
          placeholder="一句话说明这个仓库"
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      <div className="git-modal-field">
        <span>可见性</span>
        <div className="git-hosting-seg">
          {visibilityOptions(provider).map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={visibility === opt.value ? "on" : ""}
              onClick={() => setVisibility(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="git-modal-field">
        <span>初始化</span>
        <label className="git-modal-check">
          <input type="checkbox" checked={autoInit} onChange={(e) => setAutoInit(e.target.checked)} />
          添加 README（本地已有文件时建议保持关闭）
        </label>
        {autoInit && showInitTemplates && (
          <div className="git-hosting-row">
            <select
              className="git-hosting-select"
              value={gitignore}
              onChange={(e) => setGitignore(e.target.value)}
            >
              <option value="">无 .gitignore</option>
              <option value="TeX">TeX</option>
              <option value="Python">Python</option>
              <option value="Node">Node</option>
            </select>
            <select
              className="git-hosting-select"
              value={license}
              onChange={(e) => setLicense(e.target.value)}
            >
              <option value="">无 License</option>
              <option value="mit">MIT</option>
              <option value="agpl-3.0">AGPL-3.0</option>
            </select>
          </div>
        )}
        {autoInit && (
          <label className="git-modal-field">
            <span>默认分支</span>
            <input
              value={defaultBranch}
              placeholder="main"
              onChange={(e) => setDefaultBranch(e.target.value)}
            />
          </label>
        )}
      </div>

      <label className="git-modal-field">
        <span>远程名</span>
        <input
          value={remoteName}
          onChange={(e) => {
            setRemoteName(e.target.value);
            setError(null);
          }}
        />
        {remoteError && <div className="git-modal-error">{remoteError}</div>}
      </label>

      {error && <div className="git-modal-error">{error}</div>}
    </GitModal>
  );
}
