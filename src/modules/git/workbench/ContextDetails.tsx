// Git 工作台 · 右栏详情路由：Graph 选中提交 → U2 的 CommitDetails；其余页面仍按占位说明。
// 不渲染无行为的按钮（AGENTS.md：不做假入口）；分支 / 远程 / 储藏 / 文件历史详情在 U3–U4 接通。
import { Icon } from "@/ui/Icon";
import { detailsPlaceholder } from "./pageModel";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import CommitDetails from "./CommitDetails";
import type { GitPage } from "@/types/git";

export interface ContextDetailsProps {
  kind: string | null;
  page?: GitPage;
}

export default function ContextDetails({ kind, page }: ContextDetailsProps) {
  const selection = useGitWorkbenchStore((s) => s.selection);
  if (kind === "git-graph" && selection?.kind === "commit") return <CommitDetails />;

  const spec = detailsPlaceholder(kind, page);
  return (
    <div className="ctx-details">
      <div className="ctx-details-head">
        <Icon name={spec.icon} size={14} />
        <span>{spec.title}</span>
      </div>
      <div className="ctx-details-empty">{spec.hint}</div>
      {spec.note && <div className="ctx-details-note">{spec.note}</div>}
    </div>
  );
}
