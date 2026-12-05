// Git 工作台 · E0：仓库状态判定与安装引导文案（纯函数，可 Node 单测）。
// 口径：not-repo 是「尚未初始化」的中性状态说明，不是错误；只有 missing/broken/repo-error 走告警语气。
import type { GitDetect } from "../../../types/git.ts";

export type RepoBootstrapState =
  | "detecting"
  | "git-missing"
  | "git-broken"
  | "not-repo"
  | "repo-error"
  | "ready";

export interface RepoBootstrapInput {
  detect: GitDetect | null;
  root: string | null;
  statusError: string | null;
  /** Rust GitError.kind；"not-repo" 为结构化中性状态 */
  statusErrorKind?: string | null;
  detecting?: boolean;
}

/** 判定时序：探测 → 安装异常 → 项目状态 → 仓库错误 → 就绪 */
export function classifyRepoState(input: RepoBootstrapInput): RepoBootstrapState {
  if (!input.detect || input.detecting) return "detecting";
  if (!input.detect.available) {
    return input.detect.reason === "version-failed" ? "git-broken" : "git-missing";
  }
  if (!input.root || !input.statusError) return "ready";
  if (
    input.statusErrorKind === "not-repo" ||
    /not a git repository|不是 git 仓库/i.test(input.statusError)
  ) {
    return "not-repo";
  }
  return "repo-error";
}

export interface InstallSteps {
  label: string;
  command: string;
  url: string;
  note: string;
}

/** 平台安装信息：固定映射，不拼字符串；URL 与 Rust git_bootstrap.rs 一致 */
export function installSteps(platform: string): InstallSteps {
  switch (platform) {
    case "windows":
      return {
        label: "Windows",
        command: "winget install --id Git.Git -e",
        url: "https://git-scm.com/download/win",
        note: "装完点「重新检测」；仍检测不到就重启 Zetla。",
      };
    case "macos":
      return {
        label: "macOS",
        command: "xcode-select --install",
        url: "https://git-scm.com/download/mac",
        note: "按系统弹窗装完，点「重新检测」。",
      };
    case "linux":
      return {
        label: "Linux",
        command: "sudo apt install git",
        url: "https://git-scm.com/download/linux",
        note: "需在终端自行安装。",
      };
    default:
      return {
        label: "其它平台",
        command: "",
        url: "https://git-scm.com/downloads",
        note: "按官网说明安装后重新检测。",
      };
  }
}

/** 初始化确认文案：只给路径与边界，不堆解释 */
export function initConfirmText(root: string): string {
  return `在项目根目录创建 .git 与 .gitignore（已有则保留）：\n${root}\n不改动已有文件、不生成提交。`;
}
