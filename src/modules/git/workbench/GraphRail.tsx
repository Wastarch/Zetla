// Git 工作台 · U2：Graph 左过滤 rail（搜索 / 范围 / 引用树 / 远程开关 / 清空）。
// 搜索只过滤已加载页；引用树来自 gitRepoStore 的 refs 槽（U0 单源），不另起 git 进程。
import { useState } from "react";
import { Icon } from "@/ui/Icon";
import { groupRefsForRail } from "./commitActionModel.ts";
import type { GitRefItem } from "../refModel.ts";

export interface GraphRailProps {
  refs: GitRefItem[];
  query: string;
  scope: "head" | "all";
  refFilter: string;
  showRemote: boolean;
  loadedCount: number;
  totalCount: number;
  hasMore: boolean;
  onQuery: (value: string) => void;
  onScope: (value: "head" | "all") => void;
  onRefFilter: (value: string) => void;
  onShowRemote: (value: boolean) => void;
  onClear: () => void;
}

const GROUP_ICON = { branch: "branch", tag: "history", remote: "cloud" } as const;

export default function GraphRail({
  refs,
  query,
  scope,
  refFilter,
  showRemote,
  loadedCount,
  totalCount,
  hasMore,
  onQuery,
  onScope,
  onRefFilter,
  onShowRemote,
  onClear,
}: GraphRailProps) {
  const [collapsed, setCollapsed] = useState(false);
  const groups = groupRefsForRail(refs, showRemote);
  const filtering = !!query.trim() || !!refFilter || scope !== "all";

  return (
    <aside className={`graph-rail${collapsed ? " collapsed" : ""}`} aria-label="提交过滤">
      <div className="graph-rail-top">
        <span>过滤</span>
        <button
          type="button"
          className="btn mini-btn"
          title={collapsed ? "展开过滤栏" : "收起过滤栏"}
          onClick={() => setCollapsed((v) => !v)}
        >
          <Icon name={collapsed ? "panel-right" : "panel-left"} size={12} />
        </button>
      </div>
      {!collapsed && (
        <div className="graph-rail-body">
          <div className="rail-search">
            <Icon name="search" size={12} />
            <input
              className="entry-input"
              value={query}
              placeholder="说明 / 作者 / 哈希"
              title="只搜索已加载的提交，不触发额外 git 进程"
              onChange={(e) => onQuery(e.target.value)}
            />
          </div>
          <div className="rail-field">
            <label htmlFor="graph-rail-scope">提交范围</label>
            <select
              id="graph-rail-scope"
              value={scope}
              disabled={!!refFilter}
              title={refFilter ? "已选中引用，清除后再切换范围" : "提交范围"}
              onChange={(e) => onScope(e.target.value as "head" | "all")}
            >
              <option value="all">所有分支</option>
              <option value="head">当前 HEAD</option>
            </select>
          </div>
          <label className="rail-check">
            <input
              type="checkbox"
              checked={showRemote}
              disabled={scope === "head" && !refFilter}
              onChange={(e) => {
                const next = e.target.checked;
                onShowRemote(next);
                if (!next && refFilter.startsWith("refs/remotes/")) onRefFilter("");
              }}
            />
            显示远程分支
          </label>

          <div className="rail-section-head">引用</div>
          <div className="rail-refs">
            {groups.map((g) => (
              <div className="rail-ref-group" key={g.key}>
                <div className="rail-ref-label">
                  <Icon name={GROUP_ICON[g.key]} size={11} />
                  {g.label}
                </div>
                {g.items.length === 0 ? (
                  <div className="rail-ref-empty">（无）</div>
                ) : (
                  g.items.map((item) => (
                    <button
                      type="button"
                      key={item.full}
                      className={`rail-ref${refFilter === item.full ? " on" : ""}`}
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
          </div>

          <div className="rail-foot">
            <div className="rail-count" title={query ? "搜索只作用于已加载页" : "已加载提交数"}>
              {query.trim()
                ? `仅搜索已加载 ${totalCount} 条`
                : `已加载 ${loadedCount} 条${hasMore ? "+" : ""}`}
            </div>
            {filtering && (
              <button type="button" className="btn mini-btn" onClick={onClear}>
                <Icon name="x" size={11} /> 清空
              </button>
            )}
          </div>
        </div>
      )}
      {collapsed && <span className="rail-collapsed-hint" title="过滤栏已收起">筛选</span>}
    </aside>
  );
}
