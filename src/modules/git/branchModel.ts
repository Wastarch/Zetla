// Git 客户端集成 · G3：分支列表解析 + 分支名校验 + 状态栏 chip 文案（纯函数）。
// 零运行时 import（仅 type），可经 node --experimental-strip-types 直接单测，不碰 store/editor。
import type { GitBranchInfo, GitBranchItem } from "../../types/git";

/** 解析 `git branch --format='%(HEAD) %(refname:short)'` 行 → 本地分支列表。
 *  detached HEAD 行形如 `* (HEAD detached at 51c2b2a)`，保留为 detached 项但不列入可切换项。 */
export function parseBranches(raw: string): GitBranchItem[] {
  const out: GitBranchItem[] = [];
  for (const line of raw.split("\n")) {
    const l = line.endsWith("\r") ? line.slice(0, -1) : line;
    let current = false;
    let name = l;
    if (l.startsWith("*")) {
      current = true;
      name = l.slice(1).trimStart();
    } else if (l.startsWith(" ")) {
      name = l.slice(1).trimStart();
    } else {
      continue;
    }
    if (!name) continue;
    out.push({
      name,
      current,
      detached: name.startsWith("(HEAD detached"),
    });
  }
  return out;
}

/** 可切换的本地分支（过滤 detached 伪分支）。 */
export function switchableBranches(items: GitBranchItem[]): GitBranchItem[] {
  return items.filter((b) => !b.detached);
}

/** 分支名合法性预校验（与 Rust validate_branch_name / git check-ref-format 同口径）；
 *  返回 null 表示合法，否则返回中文错误提示。中文/短横线合法。 */
export function branchNameError(name: string): string | null {
  if (!name.trim()) return "请输入分支名";
  if (name.startsWith("-")) return "分支名不能以 - 开头";
  if (/[\0\n\r]/.test(name)) return "分支名不能包含控制字符";
  if (/\s/.test(name)) return "分支名不能包含空格";
  if (name.includes("..")) return "分支名不能包含 ..";
  if (name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) {
    return "分支名不能以 /、. 或 .lock 结尾";
  }
  if (/[~^:?*[\]\\]/.test(name) || name.includes("@{")) {
    return "分支名包含 git 保留字符（~ ^ : ? * [ \\ @{）";
  }
  return null;
}

/** 状态栏 chip 文案：detached 取 oid 前 7 位；其余显示分支名。 */
export function branchChipLabel(info: Pick<GitBranchInfo, "branch" | "detached" | "oid">): string {
  if (info.detached) return info.oid ? info.oid.slice(0, 7) : "(detached)";
  return info.branch ?? "未检出";
}

/** ahead/behind 提示（chip 的 ↑N ↓M）；都为 0 返回空串。 */
export function aheadBehindLabel(ahead: number, behind: number): string {
  const parts: string[] = [];
  if (ahead > 0) parts.push(`↑${ahead}`);
  if (behind > 0) parts.push(`↓${behind}`);
  return parts.join(" ");
}
