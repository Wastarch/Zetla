// Diff 审阅 · MuPDF.js 裁剪 Worker。
// 为什么不放主线程：WASM 初始化 + 每页几十个 text=path 字形会很重，且必须和
// pdf.js 的渲染线程错开。WASM 文件用 ?url 交给 Vite 产物化，再经 locateFile 指过去；
// mupdf.js 顶层就初始化，所以全局配置必须在动态 import 之前设好。
// 注意：Vite 的 worker 默认是 iife 输出，不支持顶层 await —— 首次消息时才懒加载。
import wasmUrl from "../../node_modules/mupdf/dist/mupdf-wasm.wasm?url";
import {
  MAX_SVG_BYTES,
  clipGeometry,
  stripDataText,
  svgDataUrl,
  type MuPDFClipJob,
  type MuPDFClipResponse,
} from "./mupdfClip";

type MuPDFModuleHost = typeof globalThis & {
  $libmupdf_wasm_Module?: { locateFile?: (name: string) => string };
};
type MuPDF = typeof import("mupdf")["default"];

let modulePromise: Promise<MuPDF> | null = null;

function loadMuPDF(): Promise<MuPDF> {
  if (!modulePromise) {
    (globalThis as MuPDFModuleHost).$libmupdf_wasm_Module = { locateFile: () => wasmUrl };
    modulePromise = import("mupdf").then((mod) => mod.default);
  }
  return modulePromise;
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<MuPDFClipJob>) => void) | null;
  postMessage: (msg: MuPDFClipResponse) => void;
};

function render(job: MuPDFClipJob, mupdf: MuPDF): void {
  const reply: MuPDFClipResponse = { id: job.id, crops: {} };
  let doc: InstanceType<MuPDF["Document"]> | null = null;
  try {
    doc = mupdf.Document.openDocument(new Uint8Array(job.pdfBytes), "application/pdf");
    for (const pageJob of job.pages) {
      const page = doc.loadPage(pageJob.page - 1);
      try {
        const bounds = page.getBounds() as [number, number, number, number];
        for (const item of pageJob.items) {
          const geometry = clipGeometry(item.rect, pageJob.pageW, pageJob.pageH, bounds);
          if (!geometry) continue;
          const buffer = new mupdf.Buffer();
          let writer: InstanceType<MuPDF["DocumentWriter"]> | null = null;
          let device: ReturnType<InstanceType<MuPDF["DocumentWriter"]>["beginPage"]> | null = null;
          try {
            writer = new mupdf.DocumentWriter(buffer, "svg", "text=path");
            device = writer.beginPage([0, 0, geometry.width, geometry.height]);
            page.run(device, geometry.matrix);
            writer.endPage();
            writer.close();
            const svg = stripDataText(buffer.asString());
            if (svg.length > MAX_SVG_BYTES) continue;
            reply.crops[item.key] = svgDataUrl(svg);
          } finally {
            device?.destroy();
            writer?.destroy();
            buffer.destroy();
          }
        }
      } finally {
        page.destroy();
      }
    }
  } catch (err) {
    reply.error = err instanceof Error ? err.message : String(err);
  } finally {
    doc?.destroy();
    scope.postMessage(reply);
  }
}

scope.onmessage = (e) => {
  const job = e.data;
  void loadMuPDF()
    .then((mupdf) => render(job, mupdf))
    .catch((err: unknown) => {
      scope.postMessage({
        id: job.id,
        crops: {},
        error: err instanceof Error ? err.message : String(err),
      });
    });
};
