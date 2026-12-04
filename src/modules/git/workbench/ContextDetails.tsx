// Git 工作台 · 右栏详情路由：由「当前页面」决定挂哪个详情组件，选中对象只决定组件内的内容。
// 这样跨页残留的 selection 不会让右栏显示别的页面的详情；跳转类动作（如远程详情点跟踪分支）
// 由动作自己切页面（openGitWorkbench），右栏随之跟随，不需要在这里做兼容分支。
import { Icon } from "@/ui/Icon";
import { detailsPlaceholder } from "./pageModel";
import CommitDetails from "./CommitDetails";
import BranchDetails from "./BranchDetails";
import RemoteDetails from "./RemoteDetails";
import StashDetails from "./StashDetails";
import HistoryDetails from "./HistoryDetails";
import type { GitPage } from "@/types/git";

export interface ContextDetailsProps {
  kind: string | null;
  page?: GitPage;
}

export default function ContextDetails({ kind, page }: ContextDetailsProps) {
  if (kind === "git-workbench") {
    if (page === "graph") return <CommitDetails />;
    if (page === "branches") return <BranchDetails />;
    if (page === "remotes") return <RemoteDetails />;
    if (page === "stashes") return <StashDetails />;
    if (page === "history") return <HistoryDetails />;
  }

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
