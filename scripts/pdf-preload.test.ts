// M0-10b 补强 · 打开项目自动加载已有 PDF 的纯逻辑单测
// 运行：node --experimental-strip-types scripts/pdf-preload.test.ts
import type { BuildArtifact, ProjectNode } from "../src/types/project.ts";
import {
  compiledPdfName,
  findNamedPdf,
  pickArtifactPdf,
} from "../src/project/pdfPreload.ts";

let failures = 0;
let total = 0;
function eq<T>(got: T, want: T, msg: string) {
  total++;
  console.log(
    (Object.is(got, want) ? "  ✓ " : "  ✗ ") +
      `${msg}（得到 ${String(got)}，期望 ${String(want)}）`,
  );
  if (!Object.is(got, want)) failures++;
}

const artifact = (name: string, modified: number): BuildArtifact => ({
  name,
  path: `/proj/build/${name}`,
  size: 1024,
  modified,
});

eq(
  compiledPdfName("C:\\proj\\main.tex"),
  "main.pdf",
  "Windows 反斜杠路径取主文件名",
);
eq(
  compiledPdfName("/proj/chap/Report.TEX"),
  "Report.pdf",
  "大写 .TEX 后缀也能去后缀",
);

eq(
  pickArtifactPdf(
    [artifact("old.pdf", 10), artifact("main.pdf", 5), artifact("main.aux", 99)],
    "main.pdf",
  ),
  "/proj/build/main.pdf",
  "同名 PDF 优先于更新的 PDF，且忽略非 PDF",
);
eq(
  pickArtifactPdf(
    [artifact("old.pdf", 10), artifact("main.pdf", 5)],
    "MAIN.PDF",
    true,
  ),
  "/proj/build/main.pdf",
  "大小写不敏感的同名匹配",
);
eq(
  pickArtifactPdf([artifact("newer.pdf", 20), artifact("old.pdf", 10)], "main.pdf", true),
  null,
  "exactOnly 时没有同名产物返回 null",
);
eq(
  pickArtifactPdf([artifact("newer.pdf", 20), artifact("old.pdf", 10)], "main.pdf"),
  "/proj/build/newer.pdf",
  "无同名时取首个 PDF（Rust 已按修改时间倒序）",
);
eq(
  pickArtifactPdf([artifact("main.aux", 1)], "main.pdf"),
  null,
  "只有辅助文件时返回 null",
);

const node = (name: string, path: string, type: "file" | "dir"): ProjectNode => ({
  name,
  path,
  type,
});
const nodes: ProjectNode[] = [
  node("chap", "/proj/chap", "dir"),
  node("main.pdf", "/proj/chap/main.pdf", "file"),
  node("notes.md", "/proj/notes.md", "file"),
];
eq(findNamedPdf(nodes, "MAIN.PDF"), "/proj/chap/main.pdf", "树内递归找同名 PDF");
eq(findNamedPdf(nodes, "other.pdf"), null, "树内无同名时返回 null");

console.log(`\n${failures === 0 ? "✅ ALL PASS" : "❌ FAILED"} — ${total - failures}/${total}`);
if (failures > 0) process.exit(1);
