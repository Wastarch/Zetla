// Git 工作台 · V2：图谱左轨（分支与标签引用树 / 远程开关 / 清空过滤）。
// 引用来自 gitRepoStore.refs 单源；选择引用只过滤已加载提交，不额外起 git 进程。
import { Icon } from "@/ui/Icon";
import { groupRefsForRail } from "./commitActionModel.ts";
import type { GitRefItem } from "../refModel.ts";

export interface GraphRailProps {
  refs: GitRefItem[];
  scope: "head" | "all";
  refFilter: string;
  showRemote: boolean;
  loadedCount: number;
  hasMore: boolean;
  onRefFilter: (value: string) => void;
  onShowRemote: (value: boolean) => void;
  onClear: () => void;
}

const GROUP_ICON = { branch: "branch", tag: "history", remote: "cloud" } as const;

export default function GraphRail({
  refs,
  scope,
  refFilter,
  showRemote,
  loadedCount,
  hasMore,
  onRefFilter,
  onShowRemote,
  onClear,
}: GraphRailProps) {
  const groups = groupRefsForRail(refs, showRemote);
  const filtering = !!refFilter || scope !== "all" || !showRemote;

  return (
    <aside className="gw-graph-rail" aria-label="分支与标签">
      <div className="gw-rail-scroll">
        {groups.map((g) => (
          <div className="gw-rail-group" key={g.key}>
            <div className="gw-rail-head">
              <Icon name={GROUP_ICON[g.key]} size={11} />
              {g.label}
            </div>
            {g.items.length === 0 ? (
              <div className="gw-rail-empty">（无）</div>
            ) : (
              g.items.map((item) => (
                <button
                  type="button"
                  key={item.full}
                  className={`gw-rail-ref${refFilter === item.full ? " on" : ""}`}
                  title={item.full}
                  onClick={() => onRefFilter(refFilter === item.full ? "" : item.full)}
                >
                  <span>{item.name}</span>
                  {refFilter === item.full && <Icon name="check" size={11} />}
                </button>
              ))
            )}
          </div>
        ))}
        <label className="gw-check gw-rail-check">
          <input
            type="checkbox"
            checked={showRemote}
            onChange={(e) => {
              const next = e.target.checked;
              onShowRemote(next);
              if (!next && refFilter.startsWith("refs/remotes/")) onRefFilter("");
            }}
          />
          显示远程分支
        </label>
      </div>
      <div className="gw-rail-foot">
        <span>
          {filtering
            ? `已加载 ${loadedCount} 条${hasMore ? "+" : ""}`
            : `共加载 ${loadedCount} 条${hasMore ? "+" : ""}`}
        </span>
        {filtering && (
          <button type="button" className="gw-link" onClick={onClear}>
            清空筛选
          </button>
        )}
      </div>
    </aside>
  );
}
