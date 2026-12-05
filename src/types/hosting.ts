// Git 客户端集成 · H：平台账号登录与远程建仓（与 Rust git_hosting.rs 一一对应，camelCase）

export type HostingProviderId = "github" | "gitlab" | "gitee";

/** 平台能力：GitHub 设备码；GitLab/Gitee 浏览器回调 */
export type HostingLoginMode = "device" | "loopback";

export interface HostingProviderInfo {
  id: HostingProviderId;
  label: string;
  host: string;
  mode: HostingLoginMode;
  /** Gitee 必须 client_secret */
  requiresClientSecret: boolean;
  /** 是否已保存 client_id（可在本机直接登录） */
  hasCredentials: boolean;
  clientId: string | null;
}

export interface HostingCredentialsView {
  provider: HostingProviderId;
  clientId: string | null;
  hasSecret: boolean;
}

export interface HostingAccount {
  provider: HostingProviderId;
  login: string;
  name: string;
  avatarUrl: string;
  host: string;
}

export interface HostingLoginStart {
  provider: HostingProviderId;
  mode: HostingLoginMode;
  authUrl: string;
  /** GitHub 设备码：8 位用户码 */
  userCode: string | null;
  verificationUri: string | null;
  /** 秒 */
  expiresIn: number | null;
  /** GitHub 轮询间隔（秒） */
  interval: number | null;
  redirectUri: string | null;
}

export type HostingLoginStatus = "idle" | "pending" | "done" | "error";

export interface HostingLoginPoll {
  status: HostingLoginStatus;
  account: HostingAccount | null;
  error: string | null;
  slowDown: boolean;
}

export interface HostingOwner {
  login: string;
  name: string;
  kind: "user" | "org";
  avatarUrl: string;
  /** GitLab 建仓需要 namespace id；其余平台为 null */
  namespaceId: number | null;
}

export interface HostingOwners {
  personal: HostingOwner | null;
  orgs: HostingOwner[];
}

export interface HostingRepo {
  name: string;
  fullName: string;
  webUrl: string;
  cloneUrl: string;
  private: boolean;
}

export interface HostingCreateResult {
  repo: HostingRepo;
  linked: boolean;
  linkError: string | null;
  remoteName: string;
}

export interface CreateRepoInput {
  provider: HostingProviderId;
  root: string;
  owner: string;
  ownerNamespaceId: number | null;
  name: string;
  description: string;
  private: boolean;
  /** GitLab: private / internal / public；其余平台由 private 决定 */
  visibility: string;
  autoInit: boolean;
  gitignoreTemplate: string | null;
  licenseTemplate: string | null;
  defaultBranch: string | null;
  remoteName: string;
  linkRemote: boolean;
}
