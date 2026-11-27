// Git 客户端集成 · G4：Graph 过滤条「按任意引用过滤」的 ref 解析（纯函数，零运行时 import）。
// 输入为 `git for-each-ref --format=%(refname)` 原文，输出可直接喂 rev-parse 的完整 ref。
export type GitRefKind = "branch" | "remote" | "tag";

export interface GitRefItem {
  kind: GitRefKind;
  /** 完整 ref，如 refs/heads/main（后端 rev-parse 可解析） */
  full: string;
  /** 去前缀的展示名，本地 main / 远程 origin/main / 标签 v1.0 */
  name: string;
}

/** 解析完整 ref 行；忽略 stash/notes 等非分支标签引用与远程 HEAD 符号引用。 */
export function parseRefs(raw: string): GitRefItem[] {
  const out: GitRefItem[] = [];
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    const full = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!full.startsWith("refs/") || seen.has(full)) continue;
    let kind: GitRefKind;
    let name: string;
    if (full.startsWith("refs/heads/")) {
      kind = "branch";
      name = full.slice("refs/heads/".length);
    } else if (full.startsWith("refs/remotes/")) {
      kind = "remote";
      name = full.slice("refs/remotes/".length);
      if (name === "HEAD" || name.endsWith("/HEAD")) continue;
    } else if (full.startsWith("refs/tags/")) {
      kind = "tag";
      name = full.slice("refs/tags/".length);
    } else {
      continue;
    }
    if (!name) continue;
    seen.add(full);
    out.push({ kind, full, name });
  }
  return out;
}

/** 过滤下拉选项：本地分支 → 远程分支（受 showRemote 控制）→ 标签，各自按名称排序。 */
export function refFilterOptions(items: GitRefItem[], includeRemote: boolean): GitRefItem[] {
  const rank: Record<GitRefKind, number> = { branch: 0, remote: 1, tag: 2 };
  return items
    .filter((item) => item.kind !== "remote" || includeRemote)
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name, "zh-CN"));
}

/** 恢复持久化过滤条件：引用已不存在时返回 null（调用方清空选择）。 */
export function restoreRefFilter(items: GitRefItem[], full: string | null): GitRefItem | null {
  if (!full) return null;
  return items.find((item) => item.full === full) ?? null;
}

/** 下拉文案：分类前缀 + 短名，避免同名本地/远程分支混淆。 */
export function refLabel(item: GitRefItem): string {
  const prefix = item.kind === "branch" ? "分支" : item.kind === "remote" ? "远程" : "标签";
  return `${prefix} · ${item.name}`;
}
