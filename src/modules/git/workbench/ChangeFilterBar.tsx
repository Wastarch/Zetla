// Git 工作台 · U1：Changes 过滤条（侧栏可折叠 / 总览页常显，状态共享并记忆 localStorage）。
import { Icon } from "@/ui/Icon";
import { useChangeFilterStore } from "./changeFilterStore.ts";
import {
  CHANGE_STATUS_FILTERS,
  CHANGE_STATUS_LABEL,
  FILE_KINDS,
  FILE_KIND_LABEL,
  filterActive,
} from "./changesModel.ts";

export default function ChangeFilterBar({
  compact = false,
  autoFocusSearch = false,
}: {
  compact?: boolean;
  /** 侧栏展开时自动聚焦搜索框（总览页保持不抢焦点） */
  autoFocusSearch?: boolean;
}) {
  const filter = useChangeFilterStore((s) => s.filter);
  const setQuery = useChangeFilterStore((s) => s.setQuery);
  const setKind = useChangeFilterStore((s) => s.setKind);
  const setStatus = useChangeFilterStore((s) => s.setStatus);
  const reset = useChangeFilterStore((s) => s.reset);

  return (
    <div className={`git-filter${compact ? " compact" : ""}`}>
      <label className="git-filter-search" title="按路径搜索（含重命名前的路径）">
        <Icon name="search" size={12} />
        <input
          value={filter.query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索路径…"
          aria-label="按路径搜索变更"
          autoFocus={autoFocusSearch}
        />
      </label>
      <select
        value={filter.kind}
        onChange={(e) => setKind(e.target.value as typeof filter.kind)}
        aria-label="按文件类型过滤"
        title="文件类型"
      >
        <option value="all">全部类型</option>
        {FILE_KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {FILE_KIND_LABEL[kind]}
          </option>
        ))}
      </select>
      <select
        value={filter.status}
        onChange={(e) => setStatus(e.target.value as typeof filter.status)}
        aria-label="按状态过滤"
        title="状态"
      >
        {CHANGE_STATUS_FILTERS.map((status) => (
          <option key={status} value={status}>
            {CHANGE_STATUS_LABEL[status]}
          </option>
        ))}
      </select>
      {filterActive(filter) && (
        <button type="button" className="git-filter-clear" title="清除过滤" onClick={reset}>
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  );
}
