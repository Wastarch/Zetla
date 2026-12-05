// 改动卡正文的 LaTeX → 纯文本：纯逻辑单测（不 import store/editor/@/）。
// 运行：node --experimental-strip-types scripts/diff-latex-plain.test.ts
import { plainDiffWords, plainText, citedKeys, type PlainWord } from "../src/preview/latexPlain.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string) {
  total++;
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failures++;
}

function words(text: string, changed = false): PlainWord[] {
  return [{ text, changed }];
}
function joined(ws: readonly PlainWord[]): string {
  return ws.map((w) => w.text).join("");
}
function flags(ws: readonly PlainWord[]): boolean[] {
  return ws.flatMap((w) => Array.from({ length: w.text.length }, () => w.changed));
}

console.log("=== 纯文本渲染：命令剥离 ===");
check(plainText("你好，Zetla！") === "你好，Zetla！", "无命令的中文正文原样保留");
check(plainText("\\cite{key2024}") === "[key2024]", "\\cite{key} → [key]，不露出反斜杠源码");
check(plainText("\\citep{a,b}") === "[a,b]", "多键引用保留键名");
check(plainText("这是 \\textbf{重点} 内容") === "这是 重点 内容", "\\textbf{词} 只留下词");
check(plainText("\\emph{强调}与\\texttt{代码}") === "强调与代码", "强调/等宽命令只留内容");
check(plainText("\\section{引言}正文") === "引言正文", "标题命令只留标题文字");
check(plainText("\\begin{itemize}\\item 一\\end{itemize}").trim() === "一", "环境名被吞掉，正文保留");
check(plainText("比例 \\% 与下划线 \\_") === "比例 % 与下划线 _", "LaTeX 转义变成可见字符");
check(plainText("公式 $x^2$ 与 \\(y\\)") === "公式 x^2 与 (y)", "数学定界符隐藏，内容可读");
check(plainText("第一行\\\\第二行") === "第一行 第二行", "\\\\ 换行变成空格");
check(plainText("内容~后") === "内容 后", "不可断空格 ~ 变成普通空格");
check(plainText("正文 % 这是注释\n下一行") === "正文 \n下一行", "行注释吞掉，换行保留");
check(plainText("\\unknowncmd{保留我}") === "保留我", "未知命令吞命令名、保留参数正文");
check(plainText("正文\\label{sec:intro}结束") === "正文结束", "\\label 是定义不是引用，整体隐藏");

console.log("=== changed 标记随字符保留 ===");
{
  const src: PlainWord[] = [
    { text: "由 ", changed: false },
    { text: "\\cite{", changed: false },
    { text: "new", changed: true },
    { text: "}", changed: false },
    { text: " 生成。", changed: false },
  ];
  const out = plainDiffWords(src);
  check(joined(out) === "由 [new] 生成。", "引用键与周围文本拼成正确纯文本");
  const text = joined(out);
  const n = text.indexOf("n");
  check(n >= 0 && flags(out)[n] === true, "引用键里被改动的字仍带 changed（高亮不错位）");
  const other = text.indexOf("生成");
  check(other >= 0 && flags(out)[other] === false, "未改动的正文 changed=false");
}
{
  const out = plainDiffWords(words("旧\\textbf{词}新", false));
  check(joined(out) === "旧词新" && flags(out).every((f) => !f), "全部未改动时输出全 false");
}

console.log("=== 辅助函数 ===");
check(citedKeys("\\cite{a, b} 与 \\citep{c}").join("|") === "a|b|c", "citedKeys 识别引用键（不参与渲染）");
check(plainText("") === "", "空串安全");
check(plainDiffWords([]).length === 0, "空词表安全");

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} ${total - failures}/${total}`);
process.exit(failures === 0 ? 0 : 1);
