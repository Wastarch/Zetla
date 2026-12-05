// Git 客户端集成 · H：平台登录弹窗（GitHub 设备码 / GitLab PKCE / Gitee 授权码）。
// token 只在 Rust 侧钥匙串；本组件只拿账号视图，不接触 token。
import { useCallback, useEffect, useRef, useState } from "react";
import { hostingApi } from "@/ipc/invoke";
import { Icon } from "@/ui/Icon";
import type { HostingAccount, HostingProviderId } from "@/types/hosting";
import GitModal from "./GitModal";
import { hostingErrorText, useHostingStore } from "./hostingStore";
import { defaultHost, formatCountdown, formatUserCode, providerAppUrl, providerLabel } from "../hostingModel";

interface Props {
  provider: HostingProviderId;
  onClose: () => void;
  onDone: (account: HostingAccount) => void;
}

function credentialHelp(provider: HostingProviderId): string {
  switch (provider) {
    case "github":
      return "在 GitHub → Settings → Developer settings → OAuth Apps 新建应用，勾选 Enable Device Flow，把 Client ID 填到这里。";
    case "gitlab":
      return "在 GitLab → Preferences → Applications 新建应用，回调地址填 http://127.0.0.1:34115/callback，勾选 api 权限。";
    default:
      return "在 Gitee → 设置 → 第三方应用 新建应用，回调地址填 http://127.0.0.1:34115/callback，勾选 user_info、projects。";
  }
}

export default function HostingLoginModal({ provider, onClose, onDone }: Props) {
  const providers = useHostingStore((s) => s.providers);
  const login = useHostingStore((s) => s.login);
  const info = providers.find((p) => p.id === provider);

  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [host, setHost] = useState(defaultHost(provider));
  const [showCreds, setShowCreds] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);

  const startedRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!info) return;
    setHost(info.host);
    if (info.clientId && !clientId) setClientId(info.clientId);
    if (!info.hasCredentials) setShowCreds(true);
  }, [info?.id, info?.hasCredentials, info?.clientId, info?.host]);

  const startLogin = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await useHostingStore.getState().beginLogin(provider, {
        host: provider === "gitlab" ? host.trim() || null : null,
        clientId: clientId.trim() || null,
        clientSecret: clientSecret || null,
      });
    } catch (err) {
      setError(hostingErrorText(err));
    } finally {
      setBusy(false);
    }
  }, [clientId, clientSecret, host, provider]);

  // 已有应用凭据时直接开始授权（只跑一次，避开 StrictMode 双执行）
  useEffect(() => {
    if (startedRef.current || !info?.hasCredentials) return;
    startedRef.current = true;
    void startLogin();
  }, [info?.hasCredentials, startLogin]);

  // 轮询授权结果：设备码按 interval，回调 1.5s 一次
  useEffect(() => {
    if (!login || login.status !== "pending" || login.provider !== provider) return;
    const intervalMs = login.start.mode === "device" ? (login.start.interval ?? 5) * 1000 : 1500;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        const poll = await useHostingStore.getState().pollLogin();
        if (poll.status === "done" && poll.account) {
          stopped = true;
          onDoneRef.current(poll.account);
          onCloseRef.current();
        }
      } catch (err) {
        if (!stopped) setError(hostingErrorText(err));
      }
    };
    void tick();
    const timer = window.setInterval(tick, intervalMs);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [login?.provider, login?.status, login?.start.mode, login?.start.interval, provider]);

  // 设备码 / 回调会话倒计时
  useEffect(() => {
    if (!login?.expiresAt) {
      setRemaining(null);
      return;
    }
    const expiresAt = login.expiresAt;
    const tick = () => setRemaining(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [login?.expiresAt]);

  const handleClose = () => {
    useHostingStore.getState().cancelLogin();
    onClose();
  };

  // 直达平台「新建应用」页：省掉用户自己翻设置路径；浏览器打不开时按钮 title 里的地址可复制。
  const appUrl = providerAppUrl(provider, provider === "gitlab" ? host : null);
  const openAppPage = async () => {
    setError(null);
    try {
      await hostingApi.openUrl(appUrl);
    } catch (err) {
      setError(hostingErrorText(err));
    }
  };

  const saveCredsAndStart = async () => {
    if (!clientId.trim()) {
      setError("请填写 Client ID");
      return;
    }
    if (info?.requiresClientSecret && !clientSecret) {
      setError("请填写 Client Secret");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await hostingApi.setCredentials(provider, clientId.trim(), clientSecret || null);
      await useHostingStore.getState().loadProviders();
      setShowCreds(false);
      await startLogin();
    } catch (err) {
      setError(hostingErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const isDevice = login?.start.mode === "device";
  const pending = login?.status === "pending";

  const footer = showCreds ? (
    <>
      <button type="button" className="btn mini-btn" onClick={handleClose} disabled={busy}>
        取消
      </button>
      <button type="button" className="btn mini-btn primary" onClick={() => void saveCredsAndStart()} disabled={busy}>
        保存并登录
      </button>
    </>
  ) : pending ? (
    <>
      <button type="button" className="btn mini-btn" onClick={handleClose}>
        取消
      </button>
      <button
        type="button"
        className="btn mini-btn"
        onClick={() => void (isDevice ? startLogin() : hostingApi.openUrl(login!.start.authUrl))}
      >
        {isDevice ? "换一个代码" : "重新打开浏览器"}
      </button>
    </>
  ) : login?.status === "error" ? (
    <>
      <button type="button" className="btn mini-btn" onClick={handleClose}>
        取消
      </button>
      <button type="button" className="btn mini-btn primary" onClick={() => void startLogin()} disabled={busy}>
        重试
      </button>
    </>
  ) : (
    <button type="button" className="btn mini-btn" onClick={handleClose}>
      取消
    </button>
  );

  return (
    <GitModal title={`登录 ${providerLabel(provider)}`} onClose={handleClose} footer={footer}>
      {error && <div className="git-modal-error">{error}</div>}
      {login?.status === "error" && login.error && <div className="git-modal-error">{login.error}</div>}

      {showCreds ? (
        <div className="git-hosting-creds">
          <div className="git-hosting-help">
            <span>{credentialHelp(provider)}</span>
            <button
              type="button"
              className="btn mini-btn"
              title={appUrl}
              disabled={busy}
              onClick={() => void openAppPage()}
            >
              <Icon name="external" size={13} />
              打开应用页
            </button>
          </div>
          {provider === "gitlab" && (
            <label className="git-modal-field">
              <span>GitLab 实例</span>
              <input
                value={host}
                placeholder="https://gitlab.com"
                onChange={(e) => setHost(e.target.value)}
              />
              <div className="git-hosting-hint">自建服务请填完整域名；回调需与平台应用设置一致。</div>
            </label>
          )}
          <label className="git-modal-field">
            <span>Client ID</span>
            <input
              autoFocus
              value={clientId}
              placeholder="平台应用页面的 Client ID"
              onChange={(e) => {
                setClientId(e.target.value);
                setError(null);
              }}
            />
          </label>
          {info?.requiresClientSecret && (
            <label className="git-modal-field">
              <span>Client Secret</span>
              <input
                type="password"
                value={clientSecret}
                placeholder="只写入系统钥匙串"
                onChange={(e) => {
                  setClientSecret(e.target.value);
                  setError(null);
                }}
              />
              <div className="git-hosting-hint">不会写入项目文件或日志。</div>
            </label>
          )}
        </div>
      ) : !login ? (
        <div className="side-loading">正在准备授权…</div>
      ) : isDevice ? (
        <div className="git-hosting-device">
          <div className="git-hosting-code">{formatUserCode(login.start.userCode ?? "")}</div>
          <div className="git-hosting-device-side">
            <div className="git-hosting-hint">在浏览器中输入此代码</div>
            <div className="git-hosting-device-actions">
              <button
                type="button"
                className="btn mini-btn"
                onClick={() => void navigator.clipboard?.writeText(login.start.userCode ?? "")}
              >
                复制代码
              </button>
              <button
                type="button"
                className="btn mini-btn primary"
                onClick={() => void hostingApi.openUrl(login.start.authUrl)}
              >
                打开 GitHub
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="git-hosting-wait">
          <span className="git-hosting-spinner" aria-hidden="true" />
          <span>等待浏览器授权…</span>
        </div>
      )}

      {pending && (
        <div className="git-hosting-note">
          {isDevice
            ? `代码 ${remaining === null ? "" : formatCountdown(remaining)} 后失效。授权期间可关闭此窗口。`
            : `授权后会自动回到 Zetla。回调：${login?.start.redirectUri ?? ""}`}
        </div>
      )}
    </GitModal>
  );
}
