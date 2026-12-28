import { useGitRepoStore } from "./gitRepoStore";
// Git 工作台 · U1：Changes 文件级动作（侧栏与总览页共用一套语义）。
// 成功统一发 git:mutated（由 gitMutations 决定重读粒度）；失败 toast + 返回首行错误给调用方。
import { useCallback, useRef, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useAppStore } from "@/core/store";
import { gitApi } from "@/ipc/invoke";
import { useBuffersStore } from "@/editor/useBuffers";
import { notify } from "@/project/useProject";
import { gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import type { GitMutation, GitMutatedPayload, GitStatusEntry } from "@/types/git";

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface ChangeActions {
  busy: boolean;
  stage: (paths: string[]) => Promise<ActionResult>;
  unstage: (paths: string[]) => Promise<ActionResult>;
  resolve: (paths: string[]) => Promise<ActionResult>;
  discard: (entry: GitStatusEntry) => Promise<ActionResult>;
  commit: (message: string, amend: boolean) => Promise<ActionResult>;
  abortMerge: () => Promise<ActionResult>;
  appendGitignore: (lines: string[]) => Promise<ActionResult>;
  openDiff: (entry: GitStatusEntry, staged: boolean) => void;
  copyPath: (entry: GitStatusEntry) => void;
  openTerminal: () => void;
}

export function useChangeActions(): ChangeActions {
  const root = useGitRepoStore((s) => s.root);
  const [busy, setBusy] = useState(false);
  // ref 防同帧连点：state 更新异步，单靠 busy 捕获会放过第二次点击
  const busyRef = useRef(false);

  const run = useCallback(
    async (
      action: GitMutatedPayload["action"],
      fn: () => Promise<GitMutation>,
      okText: string | ((result: GitMutation) => string),
    ): Promise<ActionResult> => {
      if (!root || busyRef.current) {
        return { ok: false, error: root ? "另一个 Git 操作正在进行" : "未打开项目" };
      }
      busyRef.current = true;
      setBusy(true);
      try {
        const result = await fn();
        publishGitMutation(root, action, result);
        notify(typeof okText === "function" ? okText(result) : okText);
        return { ok: true };
      } catch (err) {
        const text = gitErrorText(err);
        notify(text, "err");
        return { ok: false, error: text };
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [root],
  );

  const stage = useCallback(
    (paths: string[]) =>
      paths.length
        ? run("stage", () => gitApi.stage(root!, paths), `已暂存 ${paths.length} 个文件`)
        : Promise.resolve({ ok: true }),
    [root, run],
  );

  const unstage = useCallback(
    (paths: string[]) =>
      paths.length
        ? run("unstage", () => gitApi.unstage(root!, paths), `已取消暂存 ${paths.length} 个文件`)
        : Promise.resolve({ ok: true }),
    [root, run],
  );

  const resolve = useCallback(
    (paths: string[]) =>
      paths.length
        ? run("resolve", () => gitApi.stage(root!, paths), `已标记 ${paths.length} 个冲突为已解决`)
        : Promise.resolve({ ok: true }),
    [root, run],
  );

  const discard = useCallback(
    async (entry: GitStatusEntry): Promise<ActionResult> => {
      if (!root) return { ok: false, error: "未打开项目" };
      const ok = await confirm(
        `确定丢弃「${entry.path}」的改动？\n${
          entry.untracked
            ? "该文件未被 Git 跟踪，丢弃后将从磁盘删除，且不可恢复。"
            : "丢弃后无法从 Git 恢复未提交的改动。"
        }`,
        { title: "丢弃变更", kind: "warning", okLabel: "丢弃", cancelLabel: "取消" },
      );
      if (!ok) return { ok: false };
      return run(
        "discard",
        () => gitApi.discard(root, [entry.path], entry.untracked),
        `已丢弃 ${entry.path}`,
      );
    },
    [root, run],
  );

  const commit = useCallback(
    (message: string, amend: boolean) =>
      root
        ? run("commit", () => gitApi.commit(root, message, amend), "提交成功")
        : Promise.resolve({ ok: false, error: "未打开项目" }),
    [root, run],
  );

  const abortMerge = useCallback(
    () => (root ? run("abort", () => gitApi.abortMerge(root), "已中止合并") : Promise.resolve({ ok: false, error: "未打开项目" })),
    [root, run],
  );

  const appendGitignore = useCallback(
    (lines: string[]) =>
      root
        ? run(
            "gitignore",
            () => gitApi.gitignoreAppend(root, lines),
            (result) =>
              result.mutating ? "已将建议行追加到 .gitignore" : "建议行已存在，无需重复追加",
          )
        : Promise.resolve({ ok: false, error: "未打开项目" }),
    [root, run],
  );

  // D1 口径：只传路径与视角，正文交给 DiffTab 从结构化 hunk 自行物化，不再预取 diff 原文
  const openDiff = useCallback((entry: GitStatusEntry, staged: boolean) => {
    useBuffersStore.getState().openDiff({
      path: entry.path,
      staged,
      untracked: entry.untracked,
      text: "",
    });
  }, []);

  const copyPath = useCallback((entry: GitStatusEntry) => {
    void navigator.clipboard
      ?.writeText(entry.path)
      .then(() => notify(`已复制路径：${entry.path}`))
      .catch(() => notify("复制路径失败", "err"));
  }, []);

  const openTerminal = useCallback(() => {
    const st = useAppStore.getState();
    if (!st.logVisible) st.toggleLog();
    st.setLogTab("terminal");
  }, []);

  return {
    busy,
    stage,
    unstage,
    resolve,
    discard,
    commit,
    abortMerge,
    appendGitignore,
    openDiff,
    copyPath,
    openTerminal,
  };
}
