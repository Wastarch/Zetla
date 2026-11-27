// Git 客户端集成 · G4：diff 只读视图的行内语法高亮。
// 复用编辑器既有语言档位（langByExt）与 CM6/Lezer 解析器，不引入第二套词法；
// 用 classHighlighter 输出 tok-* 类名，颜色由 zetla.css 从主题 --t-hl-*-light/dark 取值。
import { classHighlighter, highlightCode } from "@lezer/highlight";
import { latexLanguage } from "codemirror-lang-latex";
import { bibtexLanguage } from "@/editor/bibtex";
import { bstLanguage } from "@/editor/bst";
import { logLanguage } from "@/editor/log";
import { langOf } from "@/editor/langByExt";
import type { EditorLang } from "@/editor/langByExt";

export interface HighlightSegment {
  text: string;
  /** classHighlighter 生成的 tok-* 类名（空串 = 无着色） */
  classes: string;
}

/** 按编辑器同款扩展名映射选解析器；未收录扩展名 = 纯文本。 */
export function diffLangOf(path: string): EditorLang {
  return langOf(path);
}

function parserOf(lang: EditorLang) {
  switch (lang) {
    case "latex":
      return latexLanguage.parser;
    case "bib":
      return bibtexLanguage.parser;
    case "bst":
      return bstLanguage.parser;
    case "log":
      return logLanguage.parser;
    case "plain":
      return null;
  }
}

/**
 * 把 diff 正文行拼成一份虚拟文档跑词法（保留 \begin{...} 等跨行上下文），
 * 再按行拆回片段。putBreak 保证片段内不含换行，行数与输入一致。
 * 无解析器/空输入时原样返回单行单片段。
 */
export function highlightDiffLines(path: string, lines: string[]): HighlightSegment[][] {
  const parser = parserOf(diffLangOf(path));
  if (!parser || lines.length === 0) {
    return lines.map((text) => [{ text, classes: "" }]);
  }
  const src = lines.join("\n");
  const tree = parser.parse(src);
  const perLine: HighlightSegment[][] = [[]];
  highlightCode(
    src,
    tree,
    classHighlighter,
    (text, classes) => {
      perLine[perLine.length - 1]!.push({ text, classes });
    },
    () => {
      perLine.push([]);
    },
  );
  while (perLine.length < lines.length) perLine.push([]);
  return perLine.slice(0, lines.length).map((segments, i) =>
    segments.length > 0 ? segments : [{ text: lines[i] ?? "", classes: "" }],
  );
}
