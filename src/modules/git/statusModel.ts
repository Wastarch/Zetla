// Git 客户端集成 · G0：porcelain v2 (-z) 纯解析层。
// 零 import（仅 type），可经 node --experimental-strip-types 直接单测，不碰 store/editor。
// 格式实测（git 2.x）：
//   "# branch.oid <sha>\0# branch.head <name>\0# branch.upstream <ref>\0# branch.ab +N -M\0"
//   "1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>\0"
//   "2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0"
//   "u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <hX> <path>\0"
//   "? <path>\0"（! 忽略文件不进列表；--untracked-files=all 下 path 恒为文件）
import type {
  GitBranchInfo,
  GitStatusEntry,
  GitStatusRaw,
  GitStatusSnapshot,
} from "../../types/git";

const CONFLICT_XY = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export function isConflictXY(xy: string): boolean {
  return CONFLICT_XY.has(xy);
}

/** 取 space 分隔的前 n 个字段，剩余部分（含空格）作为路径返回 */
function splitFields(record: string, n: number): { fields: string[]; rest: string } {
  const fields: string[] = [];
  let pos = 0;
  while (fields.length < n) {
    const space = record.indexOf(" ", pos);
    if (space < 0) return { fields, rest: "" };
    fields.push(record.slice(pos, space));
    pos = space + 1;
  }
  return { fields, rest: record.slice(pos) };
}

function emptyBranch(): GitBranchInfo {
  return {
    branch: null,
    detached: false,
    oid: null,
    upstream: null,
    ahead: 0,
    behind: 0,
  };
}

/**
 * 解析 porcelain v2 原文 → 视图快照（纯函数，无副作用）。
 * 同一文件在 index 与 worktree 都有改动时会同时出现在 staged 与 changes（VS Code 语义）。
 */
export function parsePorcelain(porcelain: string): GitBranchInfo & {
  staged: GitStatusEntry[];
  changes: GitStatusEntry[];
  conflicts: GitStatusEntry[];
  untracked: GitStatusEntry[];
  clean: boolean;
} {
  const branch = emptyBranch();
  const staged: GitStatusEntry[] = [];
  const changes: GitStatusEntry[] = [];
  const conflicts: GitStatusEntry[] = [];
  const untracked: GitStatusEntry[] = [];
  const records = porcelain.split("\0");

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;

    if (rec.startsWith("# ")) {
      const head = splitFields(rec, 2);
      const key = head.fields[1];
      const value = head.rest;
      if (key === "branch.oid") branch.oid = value || null;
      else if (key === "branch.head") {
        if (value === "(detached)") {
          branch.detached = true;
          branch.branch = null;
        } else branch.branch = value || null;
      } else if (key === "branch.detached") {
        branch.detached = true;
        if (!branch.oid) branch.oid = value || null;
      } else if (key === "branch.upstream") branch.upstream = value || null;
      else if (key === "branch.ab") {
        const m = /^\+(\d+)\s-(\d+)$/.exec(value);
        if (m) {
          branch.ahead = Number(m[1]);
          branch.behind = Number(m[2]);
        }
      }
      continue;
    }

    const tag = rec[0];
    if (tag === "?") {
      const path = rec.slice(2);
      // --untracked-files=all 已展开目录；尾斜杠只可能来自嵌套仓库等 git 不递归的情形，
      // 那不是文件，按「未跟踪仅限文件」口径丢弃。
      if (path && !path.endsWith("/") && !path.endsWith("\\")) {
        untracked.push({
          path,
          oldPath: null,
          index: "?",
          worktree: "?",
          conflict: false,
          untracked: true,
        });
      }
      continue;
    }
    if (tag === "!") continue; // ignored

    if (tag === "u") {
      const { fields, rest } = splitFields(rec, 11);
      const xy = fields[1] ?? "UU";
      if (rest) {
        conflicts.push({
          path: rest,
          oldPath: null,
          index: xy[0] ?? "U",
          worktree: xy[1] ?? "U",
          conflict: true,
          untracked: false,
        });
      }
      continue;
    }

    if (tag === "1" || tag === "2") {
      const fieldCount = tag === "1" ? 8 : 9;
      const { fields, rest } = splitFields(rec, fieldCount);
      const xy = fields[1] ?? "..";
      const index = xy[0] ?? ".";
      const worktree = xy[1] ?? ".";
      const conflict = isConflictXY(xy);
      // 2 类记录下一条 NUL 记录是原路径（实测 -z 行为）
      const oldPath = tag === "2" ? records[++i] || null : null;
      const base: GitStatusEntry = {
        path: rest,
        oldPath,
        index,
        worktree,
        conflict,
        untracked: false,
      };
      if (conflict) conflicts.push(base);
      if (index !== "." && index !== " ") staged.push(base);
      if (worktree !== "." && worktree !== " ") changes.push(base);
    }
  }

  return {
    ...branch,
    staged,
    changes,
    conflicts,
    untracked,
    clean:
      staged.length === 0 &&
      changes.length === 0 &&
      conflicts.length === 0 &&
      untracked.length === 0,
  };
}

/** Rust 回执 → 前端快照 */
export function statusSnapshot(raw: GitStatusRaw): GitStatusSnapshot {
  return { root: raw.root, ...parsePorcelain(raw.porcelain) };
}
