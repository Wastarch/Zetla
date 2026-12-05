// Git 客户端集成 · U3：储藏列表解析 / 文案 / 动作可用性（纯函数）。
// 输入 `git stash list --format=%gd%x00%ct%x00%gs%x1e`，零 store/IPC 依赖。
import { relativeTime } from "./workbench/commitActionModel.ts";

export interface GitStashRow {
  /** stash@{n} 的下标 n */
  index: number;
  /** stash@{n} 完整引用（仅展示；IPC 只传 index） */
  ref: string;
  /** Unix 秒 */
  timestamp: number;
  /** `%gs` 原文：`WIP on main: abc123 subject` / `On main: 自定义消息` */
  rawMessage: string;
  /** 解析出的来源分支；无法识别为 null */
  branch: string | null;
  /** 展示用消息：自定义消息优先，WIP 取提交摘要 */
  message: string;
}

/** 从 `%gs` 解析分支与展示消息。 */
export function parseStashMessage(raw: string): { branch: string | null; message: string } {
  const text = raw.trim();
  const m = /^(?:WIP on|On) ([^:]+): ?(.*)$/.exec(text);
  if (!m) return { branch: null, message: text };
  const branch = m[1].trim();
  let rest = m[2].trim();
  // WIP 形式：`<sha7> <subject>`，去掉短哈希留下摘要
  if (/^WIP on/.test(text)) {
    rest = rest.replace(/^[0-9a-f]{4,64}\s+/i, "").trim();
  }
  return { branch: branch || null, message: rest };
}

export function parseStashList(raw: string): GitStashRow[] {
  if (!raw.trim()) return [];
  const out: GitStashRow[] = [];
  for (const chunk of raw.split("\x1e")) {
    const record = chunk.replace(/^[\r\n]+/, "");
    if (!record.trim()) continue;
    const [ref, ts, ...rest] = record.split("\0");
    const index = Number(/stash@\{(\d+)\}/.exec(ref ?? "")?.[1] ?? NaN);
    if (!Number.isInteger(index) || index < 0) continue;
    const rawMessage = rest.join("\0");
    const parsed = parseStashMessage(rawMessage);
    out.push({
      index,
      ref: ref.trim(),
      timestamp: Number(ts ?? "0") || 0,
      rawMessage,
      branch: parsed.branch,
      message: parsed.message,
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

export function stashTimeLabel(row: GitStashRow, now: number = Date.now()): string {
  return row.timestamp > 0 ? relativeTime(row.timestamp, now) : "—";
}

/** 列表主文案：有自定义消息显示消息，否则显示来源分支 + 短哈希。 */
export function stashTitle(row: GitStashRow): string {
  if (row.message) return row.message;
  return row.branch ? `WIP on ${row.branch}` : `stash@{${row.index}}`;
}

/** 危险确认文案（drop / pop）：明确下标与来源分支，避免删错条目。 */
export function stashConfirmText(row: GitStashRow, action: "drop" | "pop"): string {
  const what = `stash@{${row.index}}${row.branch ? `（来自 ${row.branch}）` : ""}`;
  return action === "drop"
    ? `确定删除 ${what}？该储藏内容将无法恢复。`
    : `确定应用并删除 ${what}？若与当前改动冲突，储藏会保留。`;
}

/** 储藏消息前端预校验（与 Rust validate_stash_message 同口径）；null 表示合法。 */
export function stashMessageError(message: string): string | null {
  if (/[\0\n\r]/.test(message)) return "消息不能包含换行或控制字符";
  if ([...message].length > 500) return "消息最多 500 字";
  return null;
}
