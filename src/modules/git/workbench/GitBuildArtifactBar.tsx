// Git 工作台 · U1：构建产物 .gitignore 建议条。
// 只提示、只在用户确认后调用追加命令；绝不自动忽略任何文件（方案 §4.2）。
import { useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import { gitignoreSuggestions } from "./changesModel.ts";
import type { ActionResult } from "./useChangeActions.ts";

export interface GitBuildArtifactBarProps {
  /** 未跟踪且命中构建产物口径的路径 */
  paths: string[];
  onAppend: (lines: string[]) => Promise<ActionResult>;
  busy?: boolean;
}

export default function GitBuildArtifactBar({ paths, onAppend, busy }: GitBuildArtifactBarProps) {
  const [dismissed, setDismissed] = useState(false);
  const lines = gitignoreSuggestions(paths);
  if (dismissed || lines.length === 0) return null;

  const copy = () => {
    void navigator.clipboard?.writeText(lines.join("\n")).then(
      () => notify("已复制建议行"),
      () => notify("复制失败", "err"),
    );
  };

  const append = async () => {
    const ok = await confirm(
      `将以下规则追加到项目根 .gitignore？\n\n${lines.join("\n")}\n\n已存在的行会自动跳过，不会覆盖原文件。`,
      { title: "追加构建产物忽略规则", kind: "info", okLabel: "追加", cancelLabel: "取消" },
    );
    if (!ok) return;
    const res = await onAppend(lines);
    if (res.ok) setDismissed(true);
  };

  return (
    <div className="git-artifact-bar">
      <div className="git-artifact-title">
        <Icon name="alert" size={12} /> 这些看起来是构建产物，建议加入 .gitignore
      </div>
      <div className="git-artifact-lines">{lines.join(" · ")}</div>
      <div className="git-artifact-actions">
        <button type="button" className="btn mini-btn" onClick={copy}>
          复制
        </button>
        <button
          type="button"
          className="btn primary mini-btn"
          disabled={busy}
          onClick={() => void append()}
        >
          追加到 .gitignore
        </button>
        <button
          type="button"
          className="btn mini-btn"
          title="本次不再提示"
          onClick={() => setDismissed(true)}
        >
          忽略提示
        </button>
      </div>
    </div>
  );
}
