// Git 工作台 · U0：右栏详情占位。
// U0 不接任何详情数据：按当前页面给出标题与「未接通」说明，不渲染任何无行为的按钮
// （AGENTS.md：不做假入口）。提交 / 分支 / 远程 / 储藏 / 文件历史详情在 U2–U4 接通。
import { Icon } from "@/ui/Icon";
import { detailsPlaceholder } from "./pageModel";
import type { GitPage } from "@/types/git";

export interface ContextDetailsProps {
  kind: string | null;
  page?: GitPage;
}

export default function ContextDetails({ kind, page }: ContextDetailsProps) {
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
