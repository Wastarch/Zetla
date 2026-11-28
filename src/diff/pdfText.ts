// Diff 审阅 · D4 的 pdf.js 侧：取词盒、按矩形裁剪成 dataURL。
// 渲染内核与预览一致（legacy 构建；见 src/preview/pdfjs.ts 的 WebView2 说明）。
// 边界：只碰 pdf.js 与 canvas，不碰 store / IPC —— 编排在 reviewStore。
import { convertFileSrc } from "@tauri-apps/api/core";
import { getDocument, Util, type PDFDocumentProxy } from "@/preview/pdfjs";
import { cropBounds, type WordBox } from "./wordDiffModel";
import type { PdfRect } from "@/types/diff";

/** 裁剪渲染倍率：2 倍足够在 100% 缩放下清晰，再高只是白烧内存 */
const CROP_SCALE = 2;

/** 打开的 PDF：doc 供取词/渲染，destroy 关掉 loadingTask（否则字节一直挂在内存里） */
export interface PdfHandle {
  doc: PDFDocumentProxy;
  destroy: () => Promise<void>;
}

/** 读盘 → pdf.js 文档（no-store：同一路径重编译后也可能是新内容） */
export async function loadPdf(path: string): Promise<PdfHandle> {
  const res = await fetch(convertFileSrc(path), { cache: "no-store" });
  if (!res.ok) throw new Error(`读取 PDF 失败（HTTP ${res.status}）`);
  const data = new Uint8Array(await res.arrayBuffer());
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
