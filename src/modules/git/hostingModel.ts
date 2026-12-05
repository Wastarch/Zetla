// Git 客户端集成 · H：平台登录与建仓的纯逻辑（零 store / IPC 依赖，可 Node 单测）。
import type { HostingOwner, HostingProviderId } from "../../types/hosting";

export const HOSTING_PROVIDERS: readonly HostingProviderId[] = ["github", "gitlab", "gitee"];

const LABELS: Record<HostingProviderId, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  gitee: "Gitee",
};

const DEFAULT_HOSTS: Record<HostingProviderId, string> = {
  github: "https://github.com",
  gitlab: "https://gitlab.com",
  gitee: "https://gitee.com",
};

export function providerLabel(id: HostingProviderId): string {
  return LABELS[id];
}

/**
 * 平台「新建应用」页面：登录弹窗里"打开网页"直达，省掉用户自己找路径。
 * GitHub / Gitee 地址固定；GitLab 走当前实例（自建实例同样适用）。
 * GitLab 用 `/-/profile/applications` 而不是新的 `/-/user_settings/applications`，
 * 因为前者在旧版本可用、新版本会 301 过去。
 */
export function providerAppUrl(provider: HostingProviderId, host?: string | null): string {
  switch (provider) {
    case "github":
      return "https://github.com/settings/applications/new";
    case "gitlab": {
      const raw = (host ?? "").trim().replace(/\/+$/, "");
      return `${raw || DEFAULT_HOSTS.gitlab}/-/profile/applications`;
    }
    default:
      return "https://gitee.com/oauth/applications/new";
  }
}

export function defaultHost(id: HostingProviderId): string {
  return DEFAULT_HOSTS[id];
}

/** 仓库名前端预校验（与后端 validate_repo 同口径；最终仍由平台校验） */
export function repoNameError(name: string): string | null {
  const n = name.trim();
  if (!n) return "请输入仓库名";
  if (n.length > 100) return "仓库名最多 100 个字符";
  if (n.startsWith("-")) return "仓库名不能以 - 开头";
  if (/[\\/:*?"<>|\s]/.test(n)) return "仓库名不能包含空格或 / \\ : * ? \" < > |";
  return null;
}

/** 仅用于展示的建议 slug；不强制改用户输入 */
export function slugifyRepoName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
}

export function addressPreview(
  provider: HostingProviderId,
  host: string | null,
  owner: string,
  name: string,
): string {
  const base = (host ?? defaultHost(provider)).replace(/\/+$/, "");
  const repo = slugifyRepoName(name) || "<仓库名>";
  const who = owner || "<账号>";
  return `${base}/${who}/${repo}`;
}

/** 默认远程名：origin 未占用就用 origin，否则 upstream、再否则 origin-2… */
export function defaultRemoteName(existing: string[]): string {
  const set = new Set(existing);
  if (!set.has("origin")) return "origin";
  if (!set.has("upstream")) return "upstream";
  let i = 2;
  while (set.has(`origin-${i}`)) i += 1;
  return `origin-${i}`;
}

export function remoteNameConflict(name: string, existing: string[]): string | null {
  return existing.includes(name.trim()) ? `远程名「${name.trim()}」已存在` : null;
}

export type OwnerLoadState = "loading" | "ready" | "empty" | "error" | "forbidden";

/**
 * 组织列表空态四分法：区分「真的没有组织」与「加载失败 / 权限不足」，
 * 失败时给可行动作，绝不让用户以为没有组织而建错位置。
 */
export function ownerHint(state: OwnerLoadState): string {
  switch (state) {
    case "loading":
      return "正在读取组织…";
    case "empty":
      return "仅个人账号 · 当前账号未加入任何组织";
    case "error":
      return "组织列表读取失败，仅可选择个人账号";
    case "forbidden":
      return "缺少组织权限，重新授权后可选择组织";
    default:
      return "";
  }
}

export function ownerStateOf(orgs: HostingOwner[] | null, error: string | null): OwnerLoadState {
  if (error) {
    return /403|forbidden|scope|权限/i.test(error) ? "forbidden" : "error";
  }
  if (orgs === null) return "loading";
  return orgs.length === 0 ? "empty" : "ready";
}

/** GitLab 可见性三档；其余平台只有公开/私有 */
export function visibilityOptions(
  provider: HostingProviderId,
): Array<{ value: string; label: string }> {
  if (provider === "gitlab") {
    return [
      { value: "private", label: "私有" },
      { value: "internal", label: "内部" },
      { value: "public", label: "公开" },
    ];
  }
  return [
    { value: "private", label: "私有" },
    { value: "public", label: "公开" },
  ];
}

/** 设备码格式化：GitHub 返回 8 位，按 4-4 分组便于抄写 */
export function formatUserCode(code: string): string {
  const clean = code.replace(/\s+/g, "");
  return clean.length === 8 ? `${clean.slice(0, 4)} ${clean.slice(4)}` : code;
}

/** 秒 → `14:32` */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}
