// Diff 审阅 · v1 统一 diff 只读渲染（提交视角与降级路径复用；D1 的源码视图走 SourceDiffView）。
// G4：按扩展名复用编辑器 Lezer 解析器做行内语法着色。
import { useMemo } from "react";
import { parseUnifiedDiff, type DiffLineKind } from "./diffModel";
import { highlightDiffLines, type HighlightSegment } from "./highlight";

const PREFIX: Record<DiffLineKind, string> = {
  add: "+",
  del: "-",
  hunk: "",
  meta: "",
  ctx: " ",
};

function isBody(kind: DiffLineKind): boolean {
  return kind === "add" || kind === "del" || kind === "ctx";
}

export interface UnifiedDiffViewProps {
  path: string;
  /** 统一 diff 原文（GBK 正文已由 Rust 按文件探测编码解码） */
  text: string;
}

/** 单栏统一 diff：提交视角（`git diff <parent> <oid>`）与无结构化 hunk 的兜底 */
export default function UnifiedDiffView({ path, text }: UnifiedDiffViewProps) {
  const rendered = useMemo(() => {
    const parsed = parseUnifiedDiff(text);
    const bodies = parsed.filter((line) => isBody(line.kind)).map((line) => line.text);
    const segments = highlightDiffLines(path, bodies);
    let cursor = 0;
    return parsed.map((line) => ({
      line,
      segments: isBody(line.kind) ? segments[cursor++] ?? [] : null,
    }));
  }, [path, text]);

  if (rendered.length === 0) {
    return <div className="diff-pane-empty">此文件在当前视角没有差异</div>;
  }
  return (
    <div className="diff-pane-body">
      {rendered.map(({ line, segments }, i) => (
        <div className={`diff-line ${line.kind}`} key={i}>
          <span className="diff-prefix">{PREFIX[line.kind]}</span>
          <span className="diff-text">
            {segments
              ? segments.map((seg: HighlightSegment, j) => (
                  <span className={seg.classes || undefined} key={j}>
                    {seg.text}
                  </span>
                ))
              : line.text}
          </span>
        </div>
      ))}
    </div>
  );
}
