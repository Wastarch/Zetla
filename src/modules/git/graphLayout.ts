// Git 客户端集成 · G2：提交 DAG → SVG lane 布局（纯函数，不 import store/editor）。
// 算法：按 topo-order 逐行推进，active[lane] 记录「尚未输出但已被某子节点占用的提交」。
//   - 当前提交已在 active 中 → 复用其 lane（说明父链先被子节点预约）；否则取第一个空 lane。
//   - 输出到本行后再把父提交预约进 active：第一父优先复用本 lane，额外父取空 lane。
//   - 父如果已被别的分支预约 → 直接复用该 lane，不新开线（避免串线）。
// 分页追加时从全部已加载提交重跑，早先行的 lane 不受影响（topo-order 保证前缀稳定）。
import type { GitLogEntry } from "../../types/git";
import { parseDecorations } from "./logModel.ts";

/** 轨道调色板：画布内容表面（D8 例外，不进语义层），亮暗各一套固定色；UI chrome 仍走语义 token。 */
export const LANE_PALETTE_LIGHT = [
  "#4f86d6",
  "#d6604f",
  "#54a76b",
  "#9b72cf",
  "#d1a02a",
  "#3fa6a6",
] as const;
export const LANE_PALETTE_DARK = [
  "#7fb0ff",
  "#f08a7a",
  "#7fd49a",
  "#c4a2f5",
  "#e8c15c",
  "#6fd0d0",
] as const;
/** 兼容旧调用（默认亮色显式传 mode 时走对应色板） */
export const LANE_PALETTE = LANE_PALETTE_LIGHT;

export function laneColor(index: number, mode: "light" | "dark" = "light"): string {
  const palette = mode === "dark" ? LANE_PALETTE_DARK : LANE_PALETTE_LIGHT;
  const n = palette.length;
  return palette[((index % n) + n) % n]!;
}

export interface GraphRow {
  oid: string;
  /** 提交节点所在 lane */
  lane: number;
  colorIndex: number;
  /** 本行输出后仍占 lane 的提交 oid（null=空闲）；渲染 i→i+1 竖线用 */
  activeAfter: (string | null)[];
  /** 与 entry.parents 同序：每个父提交所在的 lane */
  parentLanes: number[];
  /** 是否为 HEAD 所在提交 */
  isHead: boolean;
}

function firstFreeLane(active: (string | null)[]): number {
  const free = active.indexOf(null);
  if (free >= 0) return free;
  active.push(null);
  return active.length - 1;
}

export function layoutGraph(entries: GitLogEntry[]): GraphRow[] {
  const active: (string | null)[] = [];
  const rows: GraphRow[] = [];
  const headOid =
    entries.find((e) => parseDecorations(e.decorations).some((b) => b.kind === "head"))?.oid ??
    null;

  for (const entry of entries) {
    let lane = active.indexOf(entry.oid);
    if (lane < 0) lane = firstFreeLane(active);
    active[lane] = null; // 本节点已输出，原 lane 释放

    const parentLanes: number[] = [];
    for (let i = 0; i < entry.parents.length; i++) {
      const parent = entry.parents[i]!;
      const reserved = active.indexOf(parent);
      if (reserved >= 0) {
        // 父已被其他分支预约：并线，不新开 lane
        parentLanes.push(reserved);
        continue;
      }
      // 第一父复用本 lane；额外父取空 lane
      const target = i === 0 ? lane : firstFreeLane(active);
      active[target] = parent;
      parentLanes.push(target);
    }

    rows.push({
      oid: entry.oid,
      lane,
      colorIndex: lane,
      activeAfter: active.slice(),
      parentLanes,
      isHead: entry.oid === headOid,
    });
  }
  return rows;
}
