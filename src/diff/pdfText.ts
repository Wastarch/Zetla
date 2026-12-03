// Diff 审阅 · D4/D5 的 pdf.js 侧：取词盒、按矩形裁剪成 dataURL、低倍率像素比对。
// 渲染内核与预览一致（legacy 构建；见 src/preview/pdfjs.ts 的 WebView2 说明）。
// 边界：只碰 pdf.js 与 canvas，不碰 store / IPC —— 编排在 reviewStore。
import { convertFileSrc } from "@tauri-apps/api/core";
import { getDocument, Util, type PDFDocumentProxy } from "@/preview/pdfjs";
import { cropBounds, type Box, type WordBox } from "./wordDiffModel";
import { pixelBoxToPt, pixelDiffBoxes } from "./pixelDiff";
import type { PdfRect } from "@/types/diff";

/** 裁剪渲染倍率：2 倍足够在 100% 缩放下清晰，再高只是白烧内存 */
const CROP_SCALE = 2;

/** 像素兜底的渲染倍率：0.5 倍 A4 约 30 万像素，几十毫秒；再高对「哪里变了」没有帮助 */
const PIXEL_SCALE = 0.5;

/** 打开的 PDF：doc 供取词/渲染，destroy 关掉 loadingTask（否则字节一直挂在内存里） */
export interface PdfHandle {
  doc: PDFDocumentProxy;
  destroy: () => Promise<void>;
}

/** 读盘拿 PDF 字节（no-store：同一路径重编译后也可能是新内容） */
export async function loadPdfBytes(path: string): Promise<ArrayBuffer> {
  const res = await fetch(convertFileSrc(path), { cache: "no-store" });
  if (!res.ok) throw new Error(`读取 PDF 失败（HTTP ${res.status}）`);
  return res.arrayBuffer();
}

/** 读盘 → pdf.js 文档 */
export async function loadPdf(path: string): Promise<PdfHandle> {
  const data = new Uint8Array(await loadPdfBytes(path));
  const task = getDocument({ data });
  const doc = await task.promise;
  return { doc, destroy: () => task.destroy() };
}

/**
 * 一页的词盒（pt，y 自页顶向下）。
 * 换算方式与 pdf.js 的文本层一致：`Util.transform(viewport.transform, item.transform)`
 * 拿到该 item 在视口里的位置与字号，宽度由 item.width（文本空间宽度）乘 scale 得到。
 */
export async function pageWords(doc: PDFDocumentProxy, pageNo: number): Promise<WordBox[]> {
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const out: WordBox[] = [];
  for (const item of content.items) {
    if (!("str" in item)) continue;
    const text = item.str;
    if (!text.trim()) continue;
    const tx = Util.transform(viewport.transform, item.transform);
    const h = Math.hypot(tx[2], tx[3]) || item.height || 10;
    const w = (item.width || 0) * viewport.scale;
    out.push({
      text,
      x: tx[4],
      // tx[5] 是基线；字形在基线之上约一个字高（再留一点余量给上下标）
      y: tx[5] - h,
      w: w > 0 ? w : h * 0.5,
      h,
    });
  }
  return out;
}

/** 整页渲染到离屏 canvas（一页只渲染一次，同页多个裁剪都从它上面切） */
export async function renderPageCanvas(
  doc: PDFDocumentProxy,
  pageNo: number,
  scale = CROP_SCALE,
): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 canvas 上下文");
  // PDF 页面本身不透明白底，但导出的 PNG 会保留 alpha：暗色主题下透明区看起来是黑的
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas: null, canvasContext: ctx, viewport }).promise;
  return canvas;
}

/** 从整页 canvas 上按区域切一块 PNG dataURL（区域外扩并夹进页面） */
export function cropDataUrl(
  canvas: HTMLCanvasElement,
  rect: PdfRect,
  pageW: number,
  pageH: number,
  scale = CROP_SCALE,
): string {
  const box = cropBounds(rect, pageW, pageH);
  const sx = Math.max(0, box.x * scale);
  const sy = Math.max(0, box.y * scale);
  const sw = Math.min(canvas.width - sx, Math.max(1, box.w * scale));
  const sh = Math.min(canvas.height - sy, Math.max(1, box.h * scale));

  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(sw));
  out.height = Math.max(1, Math.round(sh));
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("无法创建裁剪 canvas 上下文");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}

/** 页面基准尺寸（pt）—— 裁剪要把矩形夹进纸张边界 */
export async function pageSize(
  doc: PDFDocumentProxy,
  pageNo: number,
): Promise<{ w: number; h: number }> {
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: 1 });
  return { w: vp.width, h: vp.height };
}

// ── D5：图形页像素兜底 ─────────────────────────────────────────

/** 低倍率渲染一页并取像素（渲染完立刻释放位图：整页 canvas 不该长期驻留） */
async function pagePixels(
  doc: PDFDocumentProxy,
  pageNo: number,
  scale = PIXEL_SCALE,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const canvas = await renderPageCanvas(doc, pageNo, scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 canvas 上下文");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const out = { data: img.data, width: canvas.width, height: canvas.height };
  canvas.width = 0;
  canvas.height = 0;
  return out;
}

/**
 * 一对已对齐的页 → 像素层面的变化块（pt 坐标，旧页坐标系）。
 * 两侧纸张尺寸不同时返回空数组：坐标对不上，宁可退回锚点行盒也不要标错位置。
 */
export async function pixelChangeBoxes(
  beforeDoc: PDFDocumentProxy,
  beforePage: number,
  afterDoc: PDFDocumentProxy,
  afterPage: number,
): Promise<Box[]> {
  const [sizeBefore, sizeAfter] = await Promise.all([
    pageSize(beforeDoc, beforePage),
    pageSize(afterDoc, afterPage),
  ]);
  if (Math.abs(sizeBefore.w - sizeAfter.w) > 0.5 || Math.abs(sizeBefore.h - sizeAfter.h) > 0.5) {
    return [];
  }
  const [prev, next] = await Promise.all([
    pagePixels(beforeDoc, beforePage),
    pagePixels(afterDoc, afterPage),
  ]);
  if (prev.width !== next.width || prev.height !== next.height) return [];
  const blocks = pixelDiffBoxes(prev.data, next.data, prev.width, prev.height);
  return blocks.map((b) => pixelBoxToPt(b, PIXEL_SCALE, sizeBefore.w, sizeBefore.h));
}
