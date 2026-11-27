// Git 客户端集成 · G4：Graph 行虚拟滚动窗口（纯函数，零 import，Node 可直接单测）。
export interface VirtualRange {
  /** 首行下标（含） */
  start: number;
  /** 末行下标（不含） */
  end: number;
}

/**
 * 由滚动位置与视口高度算需渲染的行区间；overscan 预渲染上下若干行，避免快速滚动露白。
 * 空列表/非法行高返回 [0,0]；区间始终钳在 [0,total]。
 */
export function visibleRange(
  scrollTop: number,
  viewportHeight: number,
  total: number,
  rowHeight = 30,
  overscan = 12,
): VirtualRange {
  if (total <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const top = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  const first = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const last = Math.min(total, Math.ceil((top + height) / rowHeight) + overscan);
  return { start: first, end: Math.max(first, last) };
}

/** SVG 容器已 translateY(start * rowHeight)：节点必须用窗口内相对 y，否则轨道整体再下移 start 行。 */
export function rowCenterY(index: number, start: number, rowHeight: number): number {
  return (index - start) * rowHeight + rowHeight / 2;
}

export interface GraphColumns {
  date: number;
  author: number;
  oid: number;
}
export type GraphColumnKey = keyof GraphColumns;

/** 单列宽度钳在 40–240；坏值回落 fallback。 */
export function clampColumn(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(40, Math.min(240, Math.round(value)))
    : fallback;
}

/**
 * 拖宽某一列后，若三列合计超出预算（说明列会被挤塌），把溢出量从当前列扣回。
 * 预算为负数时仍至少留 40px，避免非有限值导致布局塌成 0。
 */
export function fitColumnWidth(
  columns: GraphColumns,
  key: GraphColumnKey,
  value: number,
  budget: number,
): GraphColumns {
  const next: GraphColumns = { ...columns, [key]: clampColumn(value, columns[key]) };
  const safeBudget = Number.isFinite(budget) ? budget : 0;
  const sum = next.date + next.author + next.oid;
  if (sum > safeBudget) next[key] = Math.max(40, next[key] - (sum - safeBudget));
  return next;
}
