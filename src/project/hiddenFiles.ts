// M1-38/M1-40 · 项目树「显示隐藏文件」判据（纯逻辑，与 Rust project.rs skip_name 同规则）
// showHidden=false：跳过重型目录与所有点号项（含 .git）；
// showHidden=true：放行其余全部——重型目录与点号项都显示（用户明确选择），
// 唯独 .git 恒跳过（版本库内部 + Zetla 自己物化的 Diff 快照）。
// 仅受 Rust 扫描的 5000 条 / 12 层上限兜底。

/** 默认口径下跳过的重型目录（与 Rust skip_name 一致，大小写敏感） */
export const TREE_ALWAYS_SKIPPED_DIRS: readonly string[] = [
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  "__pycache__",
];

/**
 * 版本库内部目录：无论 showHidden 一律不进树。
 * 必要性：Zetla 的 Diff 审阅把两侧内容物化在 `<git-dir>/zetla/review/<hash>/`，
 * 里面有 references.bib / main.tex / figures 的副本；一旦进树，引用面板会显示
 * 多份同名 .bib（重复分组 + 重复 key 告警），主文件启发式也会挑到快照副本。
 */
export const TREE_VCS_INTERNAL_DIRS: readonly string[] = [".git"];

/** 是否从项目树中剔除该名称（只判名称；中间文件后缀过滤在 Rust 侧按 outputDir 语境进行） */
export function shouldSkipTreeName(name: string, showHidden: boolean): boolean {
  if (TREE_VCS_INTERNAL_DIRS.includes(name)) return true;
  if (showHidden) return false;
  if (TREE_ALWAYS_SKIPPED_DIRS.includes(name)) return true;
  return name.startsWith(".");
}

/**
 * 绝对路径是否落在版本库内部（`.git/**`，含 Diff 快照）。
 * 供引用索引等「直接遍历已有项目树」的消费方做防御：即便树里残留 .git 节点
 * （旧会话的树 / 二次扫描前的缓存），也不把快照副本算进项目文献。
 */
export function isVcsInternalPath(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some((seg) => TREE_VCS_INTERNAL_DIRS.includes(seg.toLowerCase()));
}
