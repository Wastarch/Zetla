// Diff 审阅 · 与 diff 展示层共用的协议类型（camelCase，与 Rust 侧对齐）。
// v1（G1）：单文件统一 diff 载荷；P1 起扩展为 SourceHunk[] / PdfRegion[] / DiffMeta。

/** diff 伪标签页载荷（单例；content/savedContent 恒空，不脏不落盘） */
export interface DiffPayload {
  /** 项目内相对路径 */
  path: string;
  /** true = 暂存区视角（git diff --cached） */
  staged: boolean;
  /** 未跟踪文件：git diff 无输出，前端按文件内容合成新增行 */
  untracked: boolean;
  /** 统一 diff 原文（GBK 正文已由 Rust 按文件探测编码解码） */
  text: string;
  /** G2：来自 Git Graph 的「提交视角」diff（git diff <first-parent> <oid>）；缺省为工作区/暂存区视角 */
  commit?: string;
}
