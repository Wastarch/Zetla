// pdfjs 统一入口
// 必须用 legacy 构建：现代构建依赖 Map.prototype.getOrInsertComputed，
// WebView2（144.0.3719.115）尚无该 API，会在 page.render 时抛错；
// legacy 内联 core-js polyfill。类型仍取主包（legacy/build/pdf.d.mts 只是 export *）。
import { GlobalWorkerOptions, getDocument as loadDocument, Util } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

const resourceDir = import.meta.env.DEV ? "node_modules/pdfjs-dist/" : "pdfjs/";

export function getDocument({ data }: { data: Uint8Array }) {
  const resources = new URL(import.meta.env.BASE_URL + resourceDir, document.baseURI);
  return loadDocument({
    data,
    cMapUrl: new URL("cmaps/", resources).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("standard_fonts/", resources).href,
  });
}

export { Util };
export { TextLayer } from "pdfjs-dist/legacy/build/pdf.mjs";
export type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  PageViewport,
  RenderTask,
} from "pdfjs-dist";
