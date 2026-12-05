// Diff 卡片正文的 LaTeX → 纯文本。
// 目标不是编译 LaTeX，而是让审阅者像读正文一样读改动：\cite{key} 这类原始命令
// 不出现在卡片上，\textbf{词} 只留下「词」。处理按字符携带原词级 changed 标记，
// 因此高亮/删除线仍然落在真正改动的字上，不会因为剥掉命令而错位。
// 纯函数、零 DOM/IPC，Node strip-types 可直接测。

export interface PlainWord {
  text: string;
  changed: boolean;
}

/** 剥掉命令本身、保留花括号内容的命令（人类可读的强调类） */
const CONTENT_CMDS = new Set([
  "textbf", "textit", "emph", "texttt", "textsc", "underline", "textrm", "textsf",
  "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathcal", "mathbb", "operatorname",
  "text", "mbox", "hbox",
]);

/** 引用类命令：把 \cite{key} 渲染成 [key]，而不是裸露的反斜杠源码 */
const REF_CMDS = new Set(["cite", "citep", "citet", "ref", "eqref", "autoref", "cref", "Cref", "pageref"]);

/** 标题类命令：只留下标题文字 */
const TITLE_CMDS = new Set(["section", "subsection", "subsubsection", "chapter", "paragraph", "title"]);

/** 整体丢弃的命令（含其花括号参数通常是环境名/排版指令） */
const DROP_CMDS = new Set([
  "begin", "end", "label", "index", "glossary", "nocite",
  "noindent", "indent", "par", "centering", "raggedright", "raggedleft",
]);

/** LaTeX 转义字符：\'\% 这类第二个字符本身就是可见字符 */
const ESCAPABLE = new Set(["%", "_", "&", "#", "$", "{", "}", "\\"]);

/** 数学排版里的间隙命令，直接吞掉 */
const SPACE_CMDS = new Set([",", ";", ":", "!", "quad", "qquad", "left", "right", "displaystyle", "textstyle", "limits", "nolimits"]);

/**
 * 把词级差分结果转成可直接渲染的纯文本片段，保留 changed 标记。
 *
 * 例：[\cite{key}, 生成, 。] → [[key], 生成, 。]，其中 key 的 changed 沿用原文。
 * 中文按字切词（见 diffStreamModel.tokenize），本函数按字符扫描，两者天然对齐。
 */
export function plainDiffWords(words: readonly PlainWord[]): PlainWord[] {
  let src = "";
  const changed: boolean[] = [];
  for (const w of words) {
    src += w.text;
    for (let i = 0; i < w.text.length; i += 1) changed.push(w.changed);
  }

  const out: PlainWord[] = [];
  let buf = "";
  let bufChanged = false;
  let hasBuf = false;
  const flush = () => {
    if (hasBuf) out.push({ text: buf, changed: bufChanged });
    buf = "";
    hasBuf = false;
  };
  const emit = (text: string, chg: boolean) => {
    if (!text) return;
    if (hasBuf && chg !== bufChanged) flush();
    buf += text;
    bufChanged = chg;
    hasBuf = true;
  };
  const chgAt = (i: number) => changed[i] ?? false;
  /** 读 {…} 的内容（不处理嵌套：引用键/标题参数都不会嵌套花括号） */
  const braceContent = (open: number): { text: string; from: number; to: number } | null => {
    if (src[open] !== "{") return null;
    const close = src.indexOf("}", open + 1);
    if (close < 0) return null;
    return { text: src.slice(open + 1, close), from: open + 1, to: close };
  };

  for (let i = 0; i < src.length; ) {
    const c = src[i]!;

    if (c === "\\") {
      const next = src[i + 1];
      if (next && /[A-Za-z]/.test(next)) {
        let j = i + 1;
        while (j < src.length && /[A-Za-z]/.test(src[j]!)) j += 1;
        const name = src.slice(i + 1, j);
        const arg = braceContent(j);
        if (REF_CMDS.has(name) && arg) {
          emit("[", false);
          // 引用键逐字保留 changed；\cite 命令本身不显示
          for (let k = arg.from; k < arg.to; k += 1) emit(src[k]!, chgAt(k));
          emit("]", false);
          i = arg.to + 1;
        } else if (CONTENT_CMDS.has(name) || TITLE_CMDS.has(name)) {
          flush();
          i = j; // 花括号留给下一轮按普通字符处理（{ } 会被吞掉）
        } else if (DROP_CMDS.has(name)) {
          flush();
          i = arg ? arg.to + 1 : j;
        } else if (SPACE_CMDS.has(name)) {
          flush();
          i = j;
        } else {
          // 未知命令：只吞命令名；若带参数则保留参数内容，避免丢掉正文
          flush();
          i = j;
        }
        continue;
      }
      if (next === "\\") {
        emit(" ", chgAt(i) || chgAt(i + 1));
        i += 2;
        continue;
      }
      if (next && ESCAPABLE.has(next)) {
        emit(next, chgAt(i) || chgAt(i + 1));
        i += 2;
        continue;
      }
      flush();
      i += 1;
      continue;
    }

    if (c === "{" || c === "}") {
      flush();
      i += 1;
      continue;
    }
    if (c === "$") {
      flush();
      i += 1;
      continue;
    }
    if (c === "%") {
      // 行注释：吞到换行（换行本身保留）
      flush();
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (c === "~") {
      emit(" ", chgAt(i));
      i += 1;
      continue;
    }

    emit(c, chgAt(i));
    i += 1;
  }
  flush();
  return out;
}

/** 只取纯文本（不需要 changed 的场景，例如 alt 文案） */
export function plainText(text: string): string {
  return plainDiffWords([{ text, changed: false }])
    .map((w) => w.text)
    .join("");
}

/** 供测试/诊断：确认识别出的引用键（不改渲染结果） */
export function citedKeys(text: string): string[] {
  const keys: string[] = [];
  const re = /\\cite[a-zA-Z]*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) keys.push(...m[1]!.split(",").map((s) => s.trim()).filter(Boolean));
  return keys;
}
