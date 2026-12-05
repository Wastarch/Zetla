// M0-10b 补强（2026-12-05）· 打开项目时已有编译 PDF 的发现纯逻辑
// 不依赖 store / IPC / 别名，scripts/pdf-preload.test.ts 可直接跑。
import type { BuildArtifact, ProjectNode } from "../types/project.ts";

/** 主文件对应的编译产物名（匹配时大小写不敏感） */
export function compiledPdfName(mainFile: string): string {
  const file = mainFile.split(/[\\/]/).pop() ?? mainFile;
  return `${file.replace(/\.tex$/i, "")}.pdf`;
}

/** 从浅扫产物列表选 PDF：先同名（jobname），否则取首个（Rust 已按修改时间倒序）。
 *  exactOnly=true 时只认同名，用于「配置输出目录的同名产物」优先于「别处的新 PDF」。 */
export function pickArtifactPdf(
  artifacts: BuildArtifact[],
  pdfName: string,
  exactOnly = false,
): string | null {
  const want = pdfName.toLowerCase();
  const pdfs = artifacts.filter((a) => a.name.toLowerCase().endsWith(".pdf"));
  const exact = pdfs.find((a) => a.name.toLowerCase() === want);
  if (exact) return exact.path;
  return exactOnly ? null : (pdfs[0]?.path ?? null);
}

/** 树内兜底：任意深度的同名 PDF（产物目录被树过滤 / 输出目录配置变更后的历史产物） */
export function findNamedPdf(nodes: ProjectNode[], pdfName: string): string | null {
  const want = pdfName.toLowerCase();
  for (const n of nodes) {
    if (n.type === "file" && n.name.toLowerCase() === want) return n.path;
    if (n.children) {
      const hit = findNamedPdf(n.children, pdfName);
      if (hit) return hit;
    }
  }
  return null;
}
