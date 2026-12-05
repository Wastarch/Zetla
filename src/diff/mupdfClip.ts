// Diff 审阅 · MuPDF 矢量裁剪的纯逻辑与消息协议。
// 边界：只做「矩形 → 裁剪几何 / SVG 清洗 / dataURL」，不碰 store、Worker 与 IPC。
import type { PdfRect } from "@/types/diff";

/** 裁剪时向外扩的 pt，和 pdfText.cropBounds 的 pad 保持一致 */
export const SVG_CLIP_PAD = 3;
/** 单张裁剪 SVG 的上限：超过就退回 PNG，避免一张复杂页把会话撑爆 */
export const MAX_SVG_BYTES = 900_000;

export type MuPDFMatrix = [number, number, number, number, number, number];
export type MuPDFBounds = readonly [number, number, number, number];

export interface MuPDFClipItem {
  key: string;
  rect: PdfRect;
}

export interface MuPDFClipPage {
  /** 1-based，与 PdfRect.page 一致 */
  page: number;
  /** pdf.js 页面尺寸（pt）——MuPDF 的 MediaBox 可能与其略有差异 */
  pageW: number;
  pageH: number;
  items: MuPDFClipItem[];
}

/** 一侧一个任务：Worker 里只 openDocument 一次，然后按页循环 */
export interface MuPDFClipJob {
  id: number;
  pdfBytes: ArrayBuffer;
  pages: MuPDFClipPage[];
}

export interface MuPDFClipResponse {
  id: number;
  crops: Record<string, string>;
  error?: string;
}

/**
 * 把 pdf.js 坐标系（pt、y 自页顶向下）的矩形换成 MuPDF 的 beginPage/run 参数。
 * Papilot 的做法一致：页面只画一次，通过平移矩阵把裁剪区搬到 0,0。
 */
export function clipGeometry(
  rect: PdfRect,
  pageW: number,
  pageH: number,
  bounds: MuPDFBounds,
  pad = SVG_CLIP_PAD,
): { width: number; height: number; matrix: MuPDFMatrix } | null {
  const { x, y, width, height } = rect;
  if (![x, y, width, height, pageW, pageH, ...bounds].every(Number.isFinite)) return null;
  if (pageW <= 0 || pageH <= 0 || width <= 0 || height <= 0) return null;
  const [left0, top0, right0, bottom0] = bounds;
  if (!(right0 > left0 && bottom0 > top0)) return null;

  // MediaBox 与 pdf.js viewport 的 pt 可能不是同一套原点/尺寸，按比例折算。
  const sx = (right0 - left0) / pageW;
  const sy = (bottom0 - top0) / pageH;
  const x0 = Math.max(0, x - pad);
  const y0 = Math.max(0, y - pad);
  const x1 = Math.min(pageW, x + width + pad);
  const y1 = Math.min(pageH, y + height + pad);
  if (x1 <= x0 || y1 <= y0) return null;

  const left = left0 + x0 * sx;
  const top = top0 + y0 * sy;
  const right = left0 + x1 * sx;
  const bottom = top0 + y1 * sy;
  return {
    width: right - left,
    height: bottom - top,
    matrix: [1, 0, 0, 1, -left, -top],
  };
}

/**
 * MuPDF 给每个字形写 data-text，里面可能有控制字符（如 ZapfDingbats 的 ✗ 被读成 U+0017），
 * 浏览器会把它当非法 XML 丢掉整张图。Papilot 也做了同样的剥离。
 */
export function stripDataText(svg: string): string {
  return svg.replace(/ data-text="[^"]*"/g, "");
}

/** 用 URI 编码而不是 base64：Worker 里不需要大数组转字符串，img 也接受 */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
