// Git 工作台 · E2：安装引导三按钮与初始化的真实动作（无假入口）。
// 打开官网 / 复制命令复用已有 openUrl 与 clipboard；只有一键安装走新 Rust 命令。
import { openUrl } from "@tauri-apps/plugin-opener";
import { notify } from "@/project/useProject";
import { gitApi, gitErrorText } from "../gitClient";
import { initNetBridge, useNetStore } from "./netStore.ts";
import { installSteps, type InstallSteps } from "./repoBootstrapModel.ts";
import { useGitRepoStore } from "./gitRepoStore.ts";
import type { GitDetect } from "@/types/git";

export async function openInstallUrl(steps: InstallSteps): Promise<void> {
  try {
    await openUrl(steps.url);
  } catch (err) {
    notify(`打开官网失败：${gitErrorText(err)}`, "err");
  }
}

export async function copyInstallCommand(steps: InstallSteps): Promise<void> {
  const text = steps.command || steps.url;
  try {
    await navigator.clipboard.writeText(text);
    notify(`已复制：${text}`);
  } catch {
    notify("复制失败，请手动选中命令复制", "err");
  }
}

/** 一键安装：Linux/其它平台不执行 sudo，降级为复制命令 + 官网 */
export async function installGit(platform: GitDetect["platform"]): Promise<void> {
  const steps = installSteps(platform);
  if (platform === "linux" || platform === "other") {
    await copyInstallCommand(steps);
    await openInstallUrl(steps);
    return;
  }
  const net = useNetStore.getState();
  if (net.busy) {
    notify("安装正在进行中", "err");
    return;
  }
  initNetBridge();
  const opId = useNetStore.getState().begin("安装 Git");
  try {
    const result = await gitApi.install(platform, opId);
    useNetStore.getState().finish(result.started);
    notify(result.note);
    if (!result.started) await openInstallUrl(steps);
  } catch (err) {
    useNetStore.getState().finish(false, gitErrorText(err));
    notify(gitErrorText(err), "err");
  }
}

/** 初始化后由 store 发 git:mutated 并自动刷新 status/identity */
export async function initRepo(): Promise<boolean> {
  try {
    await useGitRepoStore.getState().initRepo();
    notify("仓库已就绪");
    return true;
  } catch (err) {
    notify(gitErrorText(err), "err");
    return false;
  }
}
