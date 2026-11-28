// Diff 审阅 · D5 图形页像素兜底（纯逻辑，Node strip-types 可直测）。
// 为什么需要：纯公式页 / 插图页的文字项很少（甚至为 0），词级比对找不到任何改动块，
// 于是卡片只能给「没有找到排版变化」。但页面渲染确实变了 —— 用低倍率位图做块级比对，
// 就能把那块变化圈出来。它只负责「按像素找差异」，渲染与取像素在 pdfText.ts。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §9（D5 切片）。
import { mergeBoxes, type Box } from "./wordDiffModel.ts";

/** 比对块边长（像素）：0.5 倍渲染时约 4pt，够圈住一个公式的笔画又不至于碎成一片 */
export const PIXEL_BLOCK = 8;
/** 块内平均亮度差阈值（0–255）：低于它视为抗锯齿/栅格化噪声 */
export const PIXEL_THRESHOLD = 16;

/**
 * 两张同尺寸位图 → 发生变化的连通块（像素坐标，已按 8×8 块对齐）。
 *
 * 为什么不返回一个总包围盒：页脚页码、页眉也可能随改动变化（插入一页后页码整体 +1），
 * 一个 bbox 会把「正文改动」和「页脚数字」连成一张跨越整页的大框。返回连通块后由调用方
 * 挑「离锚点最近的那块」，与词级比对的归因口径一致。
 */
export function pixelDiffBoxes(
  prev: Uint8ClampedArray,
  next: Uint8ClampedArray,
  width: number,
  height: number,
  block = PIXEL_BLOCK,
  threshold = PIXEL_THRESHOLD,
): Box[] {
  if (width <= 0 || height <= 0) return [];
  const need = width * height * 4;
  if (prev.length < need || next.length < need) return [];

  const boxes: Box[] = [];
  for (let by = 0; by < height; by += block) {
    const bh = Math.min(block, height - by);
    for (let bx = 0; bx < width; bx += block) {
      const bw = Math.min(block, width - bx);
      if (blockDiff(prev, next, width, bx, by, bw, bh) >= threshold) {
        boxes.push({ x: bx, y: by, w: bw, h: bh });
      }
    }
  }
  return mergeBoxes(boxes);
}

/** 块内平均亮度差（隔像素采样：块够小，全采样对结果没有可见差别却慢一倍） */
function blockDiff(
  prev: Uint8ClampedArray,
  next: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y0 + h; y += 2) {
    for (let x = x0; x < x0 + w; x += 2) {
      const i = (y * width + x) * 4;
      const d =
        Math.abs(prev[i] - next[i]) * 0.299 +
        Math.abs(prev[i + 1] - next[i + 1]) * 0.587 +
        Math.abs(prev[i + 2] - next[i + 2]) * 0.114;
      sum += d;
      n += 1;
    }
  }
  return n === 0 ? 0 : sum / n;
}

/**
 * 像素块 → 页面 pt 坐标（并夹进纸张边界）。
 * `scale` 是取像素时的渲染倍率；两侧纸张尺寸不同时调用方应放弃本块（见 pdfText）。
 */
export function pixelBoxToPt(
  box: Box,
  scale: number,
  pageW: number,
  pageH: number,
): Box {
  const x = Math.max(0, Math.min(pageW, box.x / scale));
  const y = Math.max(0, Math.min(pageH, box.y / scale));
  const right = Math.max(x, Math.min(pageW, (box.x + box.w) / scale));
  const bottom = Math.max(y, Math.min(pageH, (box.y + box.h) / scale));
  return { x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
}

/**
 * 从一组连通块里挑离锚点垂直中心最近的那块（容差按锚点行高放宽，与词级比对同口径）。
 * 找不到（都太远）返回 null —— 那更可能是页脚/页眉的变化，不该盖到正文改动上。
 */
export function nearestPixelBox(
  boxes: readonly Box[],
  anchor: { y: number; h: number },
  factor = 6,
): Box | null {
  const mid = anchor.y + anchor.h / 2;
  let best: Box | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const box of boxes) {
    const dist = Math.abs(box.y + box.h / 2 - mid);
    if (dist < bestDist) {
      bestDist = dist;
      best = box;
    }
  }
  const tol = Math.max(Math.max(anchor.h, 6) * factor, 60);
  return best && bestDist <= tol ? best : null;
}
