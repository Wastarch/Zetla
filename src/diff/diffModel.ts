// Diff 审阅 · 统一 diff 纯解析（零 import，Node strip-types 可直测）。
export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "ctx";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** `git diff` 输出 → 行模型；空输入返回空数组（未跟踪文件走 syntheticUntrackedDiff） */
export function parseUnifiedDiff(text: string): DiffLine[] {
  if (!text) return [];
  const out: DiffLine[] = [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("@@")) out.push({ kind: "hunk", text: line });
    else if (line.startsWith("+++") || line.startsWith("---")) out.push({ kind: "meta", text: line });
    else if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("new file") || line.startsWith("deleted file")) {
      out.push({ kind: "meta", text: line });
    } else if (line.startsWith("+")) out.push({ kind: "add", text: line.slice(1) });
    else if (line.startsWith("-")) out.push({ kind: "del", text: line.slice(1) });
    else out.push({ kind: "ctx", text: line.replace(/^ /, "") });
  }
  return out;
}

/** 未跟踪文件：git diff 不给内容，按全文新增合成一个统一 diff（供同一渲染器复用） */
export function syntheticUntrackedDiff(path: string, content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const head = ["--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`];
  return [...head, ...lines.map((l) => `+${l}`)].join("\n");
}
