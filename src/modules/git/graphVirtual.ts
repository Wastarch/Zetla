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
