// Git 工作台 · E0/E1/E2：仓库状态引导（侧栏与工作台共用，避免两处文案漂移）。
// 语气分流：not-repo 是中性状态说明；missing / broken / repo-error 才用告警语气。
import { useState } from "react";
import { Icon } from "@/ui/Icon";
import GitModal from "./GitModal.tsx";
import { copyInstallCommand, initRepo, installGit, openInstallUrl } from "./bootstrapActions.ts";
import { openTerminal } from "./branchActions.ts";
import { useGitRepoStore } from "./gitRepoStore.ts";
import {
  classifyRepoState,
  initConfirmText,
  installSteps,
  type InstallSteps,
} from "./repoBootstrapModel.ts";
import type { GitDetect } from "@/types/git";

interface GitBootstrapPaneProps {
  detect: GitDetect | null;
  root: string | null;
  statusError: string | null;
  statusErrorKind?: string | null;
  detecting?: boolean;
}

function InstallCard({ steps, platform }: { steps: InstallSteps; platform: GitDetect["platform"] }) {
  return (
    <div className="git-bs-install">
      <div className="lbl">{steps.label} 安装方式</div>
      {steps.command && <div className="cmd">{steps.command}</div>}
      <div className="url">{steps.url}</div>
      <div className="note">{platform === "linux" ? "需在终端自行安装。" : steps.note}</div>
    </div>
  );
}

function InstallButtons({ platform, steps }: { platform: GitDetect["platform"]; steps: InstallSteps }) {
  return (
    <div className="git-bs-actions">
      <button type="button" className="btn" onClick={() => void openInstallUrl(steps)}>
        <Icon name="external" size={12} /> 打开官网
      </button>
      <button type="button" className="btn" onClick={() => void copyInstallCommand(steps)}>
        <Icon name="copy" size={12} /> 复制安装命令
      </button>
      <button type="button" className="btn" onClick={() => void installGit(platform)}>
        <Icon name="cloud" size={12} /> {platform === "linux" || platform === "other" ? "复制命令并打开官网" : "一键安装"}
      </button>
    </div>
  );
}

function RawError({ text }: { text: string }) {
  return (
    <details className="git-bs-raw">
      <summary>查看原始错误</summary>
      <pre>{text}</pre>
    </details>
  );
}

export default function GitBootstrapPane({
  detect,
  root,
  statusError,
  statusErrorKind,
  detecting,
}: GitBootstrapPaneProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const state = classifyRepoState({ detect, root, statusError, statusErrorKind, detecting });
  if (state === "detecting") return <div className="side-loading">正在检测 Git…</div>;
  if (state === "ready") return null;

  const steps = installSteps(detect?.platform ?? "other");
  const platform = detect?.platform ?? "other";
  const detectAgain = () => void useGitRepoStore.getState().runDetect(true);
  const retryStatus = () => void useGitRepoStore.getState().reload("status");

  const confirmInit = async () => {
    setBusy(true);
    const ok = await initRepo();
    setBusy(false);
    if (ok) setConfirmOpen(false);
  };

  if (state === "not-repo") {
    return (
      <>
        <div className="git-bs">
          <span className="git-bs-icon is-info">
            <Icon name="branch" size={18} />
          </span>
          <div className="git-bs-title">尚未初始化 Git 仓库</div>
          <div className="git-bs-desc">
            创建 <code>.git</code> 和 <code>.gitignore</code>（已有则保留），不改动已有文件。
          </div>
          <div className="git-bs-actions">
            <button type="button" className="btn primary" disabled={busy} onClick={() => setConfirmOpen(true)}>
              初始化仓库
            </button>
          </div>
          <div className="git-bs-actions">
            <button type="button" className="btn" disabled={busy} onClick={retryStatus}>
              <Icon name="refresh" size={12} /> 重试
            </button>
            <button type="button" className="btn" disabled={busy} onClick={openTerminal}>
              <Icon name="terminal" size={12} /> 在终端中手动初始化
            </button>
          </div>
        </div>
        {confirmOpen && root && (
          <GitModal
            title="初始化 Git 仓库？"
            busy={busy}
            onClose={() => setConfirmOpen(false)}
            footer={
              <>
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirmOpen(false)}>
                  取消
                </button>
                <button type="button" className="btn primary" disabled={busy} onClick={() => void confirmInit()}>
                  {busy ? "初始化中…" : "初始化"}
                </button>
              </>
            }
          >
            <div className="git-bs-confirm">{initConfirmText(root)}</div>
          </GitModal>
        )}
      </>
    );
  }

  const broken = state === "git-broken";
  const missing = state === "git-missing";
  return (
    <div className="git-bs">
      <span className="git-bs-icon is-warn">
        <Icon name="alert" size={18} />
      </span>
      <div className="git-bs-title">
        {broken ? "检测到 Git 但无法运行" : missing ? "未检测到 Git" : "读取仓库状态失败"}
      </div>
      {broken && detect?.path && <div className="git-bs-path">{detect.path}</div>}
      <div className="git-bs-desc">
        {broken
          ? "版本探测失败，请检查安装或 PATH。"
          : missing
            ? "请先安装 Git，再点「重新检测」。"
            : "仓库状态读取失败，请重试或在终端处理。"}
      </div>
      {(missing || broken) && <InstallCard steps={steps} platform={platform} />}
      {(missing || broken) && <InstallButtons platform={platform} steps={steps} />}
      <div className="git-bs-actions">
        {detect?.available ? (
          <button type="button" className="btn" onClick={retryStatus}>
            <Icon name="refresh" size={12} /> 重试
          </button>
        ) : (
          <button type="button" className="btn" disabled={detecting} onClick={detectAgain}>
            <Icon name="refresh" size={12} /> {detecting ? "检测中…" : "重新检测"}
          </button>
        )}
        <button type="button" className="btn" onClick={openTerminal}>
          <Icon name="terminal" size={12} /> 打开终端
        </button>
      </div>
      {detect?.error && <RawError text={detect.error} />}
      {statusError && <RawError text={statusError} />}
    </div>
  );
}
