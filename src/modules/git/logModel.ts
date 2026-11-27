// Git 客户端集成 · G2：git log / show 原文 → 视图模型（纯函数，零副作用）。
// 与 statusModel.ts 同约定：相对 type import 不带 .ts（Node strip-types 会擦除），
// 不 import store/editor，可用 node --experimental-strip-types 直接单测。
import type {
  GitCommitDetail,
  GitCommitFile,
  GitLogEntry,
  GitRefBadge,
  GitShowRaw,
} from "../../types/git";

/**
 * 解析 `git log --format=%H%x00%P%x00%an%x00%at%x00%D%x00%s%x1e` 原文。
 * git 在每条 RS 后补一个 `\n`，因此分块后先剥离前导空白。
 */
export function parseLog(raw: string): GitLogEntry[] {
  if (!raw.trim()) return [];
  const out: GitLogEntry[] = [];
  for (const chunk of raw.split("\x1e")) {
    const record = chunk.replace(/^\s+/, "");
    if (!record) continue;
    const [oid, parents, author, ts, decorations, ...subjectParts] = record.split("\0");
    if (!oid) continue;
    out.push({
      oid,
      parents: parents ? parents.split(/\s+/).filter(Boolean) : [],
      author: author ?? "",
      timestamp: Number(ts ?? "0") || 0,
      decorations: decorations ?? "",
      subject: subjectParts.join("\0"),
    });
  }
  return out;
}

function badgeOf(ref: string): GitRefBadge {
  if (ref.startsWith("refs/heads/")) {
    return { kind: "branch", name: ref.slice("refs/heads/".length) };
  }
  if (ref.startsWith("refs/remotes/")) {
    return { kind: "remote", name: ref.slice("refs/remotes/".length) };
  }
  if (ref.startsWith("tag: refs/tags/")) {
    return { kind: "tag", name: ref.slice("tag: refs/tags/".length) };
  }
  if (ref.startsWith("refs/tags/")) {
    return { kind: "tag", name: ref.slice("refs/tags/".length) };
  }
  if (ref === "HEAD") return { kind: "head", name: "HEAD" };
  if (ref.startsWith("tag: ")) return { kind: "tag", name: ref.slice(5) };
  // 未识别的装饰按本地分支展示（例如 --decorate=short 的裸名）
  return { kind: "branch", name: ref };
}

/** 解析 `--decorate=full` 的 %D：`HEAD -> refs/heads/main, tag: refs/tags/v1, refs/remotes/o/x` */
export function parseDecorations(decorations: string): GitRefBadge[] {
  if (!decorations.trim()) return [];
  const badges: GitRefBadge[] = [];
  for (const part of decorations.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith("HEAD ->")) {
      badges.push({ kind: "head", name: "HEAD" });
      const target = token.slice("HEAD ->".length).trim();
      if (target) badges.push(badgeOf(target));
    } else {
      badges.push(badgeOf(token));
    }
  }
  return badges;
}

/** 解析 `git show --numstat -z --no-renames`：NUL 分隔记录，TAB 分隔 added/deleted/path */
export function parseNumstat(raw: string): GitCommitFile[] {
  const out: GitCommitFile[] = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const [added, deleted, ...pathParts] = record.split("\t");
    const path = pathParts.join("\t");
    if (!path) continue;
    const binary = added === "-" || deleted === "-";
    out.push({
      path,
      added: added === "-" ? null : Number(added),
      deleted: deleted === "-" ? null : Number(deleted),
      binary,
    });
  }
  return out;
}

/** 解析 `%H%n%an%n%ae%n%at%n%B`：前四行定长，余下为可多行的完整提交消息 */
export function parseCommitMeta(meta: string): Omit<GitCommitDetail, "files"> {
  const lines = meta.split("\n");
  return {
    oid: lines[0] ?? "",
    author: lines[1] ?? "",
    email: lines[2] ?? "",
    timestamp: Number(lines[3] ?? "0") || 0,
    message: lines.slice(4).join("\n").replace(/\s+$/, ""),
  };
}

export function parseCommitDetail(raw: GitShowRaw): GitCommitDetail {
  return { ...parseCommitMeta(raw.meta), files: parseNumstat(raw.numstat) };
}
