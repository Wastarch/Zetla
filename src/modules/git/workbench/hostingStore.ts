// Git 客户端集成 · H：平台登录状态（zustand）。
// 只存「账号视图」与进行中的授权会话；token 始终留在 Rust 侧的系统钥匙串，前端拿不到。
import { create } from "zustand";
import { hostingApi } from "@/ipc/invoke";
import { gitErrorText } from "../gitClient";
import type {
  HostingAccount,
  HostingLoginPoll,
  HostingLoginStart,
  HostingLoginStatus,
  HostingOwners,
  HostingProviderId,
  HostingProviderInfo,
} from "@/types/hosting";

export interface HostingLoginSession {
  provider: HostingProviderId;
  start: HostingLoginStart;
  status: HostingLoginStatus;
  error: string | null;
  slowDown: boolean;
  /** 设备码 / 回调会话的本地过期时间（ms）；null 表示不限时 */
  expiresAt: number | null;
}

interface OwnersSlot {
  data: HostingOwners | null;
  error: string | null;
  loading: boolean;
}

export interface HostingState {
  providers: HostingProviderInfo[];
  providersLoaded: boolean;
  accounts: Partial<Record<HostingProviderId, HostingAccount>>;
  owners: Partial<Record<HostingProviderId, OwnersSlot>>;
  login: HostingLoginSession | null;

  loadProviders: () => Promise<void>;
  refreshAccounts: () => Promise<void>;
  beginLogin: (
    provider: HostingProviderId,
    opts?: { host?: string | null; clientId?: string | null; clientSecret?: string | null },
  ) => Promise<HostingLoginStart>;
  pollLogin: () => Promise<HostingLoginPoll>;
  cancelLogin: () => void;
  logout: (provider: HostingProviderId) => Promise<void>;
  loadOwners: (provider: HostingProviderId, force?: boolean) => Promise<void>;
}

const idlePoll: HostingLoginPoll = {
  status: "idle",
  account: null,
  error: null,
  slowDown: false,
};

export function hostingErrorText(err: unknown): string {
  return gitErrorText(err);
}

export const useHostingStore = create<HostingState>((set, get) => ({
  providers: [],
  providersLoaded: false,
  accounts: {},
  owners: {},
  login: null,

  loadProviders: async () => {
    try {
      const providers = await hostingApi.providers();
      set({ providers, providersLoaded: true });
    } catch {
      // 钥匙串不可用时不阻断界面：保留空列表，登录会给出明确错误
      set({ providersLoaded: true });
    }
  },

  refreshAccounts: async () => {
    const results = await Promise.all(
      (["github", "gitlab", "gitee"] as HostingProviderId[]).map(async (provider) => {
        try {
          const account = await hostingApi.account(provider);
          return [provider, account] as const;
        } catch {
          return [provider, null] as const;
        }
      }),
    );
    const accounts: Partial<Record<HostingProviderId, HostingAccount>> = {};
    for (const [provider, account] of results) {
      if (account) accounts[provider] = account;
    }
    set({ accounts });
  },

  beginLogin: async (provider, opts) => {
    const start = await hostingApi.loginBegin(
      provider,
      opts?.host ?? null,
      opts?.clientId ?? null,
      opts?.clientSecret ?? null,
    );
    set({
      login: {
        provider,
        start,
        status: "pending",
        error: null,
        slowDown: false,
        expiresAt: start.expiresIn ? Date.now() + start.expiresIn * 1000 : null,
      },
    });
    return start;
  },

  pollLogin: async () => {
    const current = get().login;
    if (!current) return idlePoll;
    const poll = await hostingApi.loginPoll(current.provider);
    if (poll.status === "done" && poll.account) {
      set({
        login: null,
        accounts: { ...get().accounts, [current.provider]: poll.account },
      });
    } else if (poll.status === "error") {
      set({
        login: {
          ...current,
          status: "error",
          error: poll.error ?? "登录失败，请重试",
        },
      });
    } else if (poll.status === "pending") {
      set({ login: { ...current, slowDown: poll.slowDown } });
    }
    return poll;
  },

  cancelLogin: () => {
    // 后端推进代际号，loopback 线程立即释放 34115；失败不回滚前端状态
    void hostingApi.cancelLogin().catch(() => {});
    set({ login: null });
  },

  logout: async (provider) => {
    await hostingApi.logout(provider);
    const accounts = { ...get().accounts };
    delete accounts[provider];
    const owners = { ...get().owners };
    delete owners[provider];
    set({ accounts, owners });
  },

  loadOwners: async (provider, force) => {
    const current = get().owners[provider];
    if (!force && (current?.loading || current?.data)) return;
    set({
      owners: {
        ...get().owners,
        [provider]: { data: current?.data ?? null, error: null, loading: true },
      },
    });
    try {
      const data = await hostingApi.listOwners(provider);
      set({
        owners: { ...get().owners, [provider]: { data, error: null, loading: false } },
      });
    } catch (err) {
      set({
        owners: {
          ...get().owners,
          [provider]: { data: null, error: hostingErrorText(err), loading: false },
        },
      });
    }
  },
}));

let started = false;

/** 全局只挂一次：读取平台能力与已登录账号。重复调用无副作用。 */
export function initHostingBridge(): void {
  if (started) return;
  started = true;
  void useHostingStore.getState().loadProviders();
  void useHostingStore.getState().refreshAccounts();
}

/** 当前应默认选中的平台：优先已登录的 github → gitlab → gitee */
export function preferredProvider(accounts: HostingState["accounts"]): HostingProviderId {
  for (const id of ["github", "gitlab", "gitee"] as HostingProviderId[]) {
    if (accounts[id]) return id;
  }
  return "github";
}
