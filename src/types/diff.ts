// Diff 审阅 · 与 diff 展示层共用的协议类型（camelCase，与 Rust 侧对齐）。
// v1（G1）：单文件统一 diff 载荷；v2（D0）：结构化 hunk / PDF 区 / 审阅会话。
// 设计真源 docs/dev/Git客户端集成/Diff展示页面设计.md §2。
import type { CompileResult } from "@/types/compile";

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
  /** D0：审阅会话 id（会话表在 reviewStore，buffer 只持 id）；缺省走 v1 单栏渲染 */
  sessionId?: string;
  /** U2b：会话端点。有 sessionId + commit-vs-parent 时走结构化 PDF 审阅，不是 v1 提交差异 */
  endpoint?: DiffEndpoint;
  /** U2b：第一父提交 oid（根提交为空串） */
  baseOid?: string;
  /** U2b：目标提交 oid */
  targetOid?: string;
}

// ── v2：结构化 hunk / PDF 区 / 审阅会话 ─────────────────────────

/** 行级差异：带 old/new 行号，供 hunk 折叠与 PDF 区映射 */
export interface DiffLine {
  kind: "context" | "added" | "removed";
  oldNo: number | null;
  newNo: number | null;
  oldText: string | null;
  newText: string | null;
}

/** 源码 hunk —— 带行号范围，是 Synctex 批量映射的请求单位 */
export interface SourceHunk {
  id: string;
  /** 项目内相对路径 */
  file: string;
  oldRange: [number, number];
  newRange: [number, number];
  kind: "added" | "removed" | "modified";
  lines: DiffLine[];
}

/** PDF 上的矩形（pt，y 自页顶向下，与 SyncTexHit 同坐标系） */
export interface PdfRect {
  /** 1-based */
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * PDF 改动区（D4）。
 * 一处逻辑改动 = 一个 region，两侧各记自己的落点：before 是暂存区/HEAD 的页面位置，
 * after 是工作区的页面位置 —— 行号不同、页码也可能不同，不能只存一份。
 * 纯新增没有 before、纯删除没有 after（对应字段为 null）。
 */
export interface PdfRegion {
  /** 与 hunkId 一一对应（一处改动一个区域），UI 选中态也用它 */
  id: string;
  hunkId: string;
  kind: "added" | "removed" | "modified";
  before: PdfRect | null;
  after: PdfRect | null;
  /**
   * 词级/像素比对是否在这一处找到了可归因的文字变化。
   * false 时区域退回 Synctex 锚点行盒；仍然会裁出两侧排版图，
   * 只是没有精确词盒可用于额外高亮。
   */
  typeset: boolean;
  sourceHint: { file: string; line: number } | null;
}

/** 裁图上的词级标记：相对裁图矩形的百分比（0–100），与显示尺寸无关 */
export interface ReviewMark {
  left: number;
  top: number;
  width: number;
  height: number;
  /** D6：全文对齐的归因；缺省 = changed（局部比对产出的旧标记） */
  kind?: "changed" | "moved";
}

export type DiffStage = "coarse" | "refining" | "precise";
/** 仅 UI 标签：数据来自 Git 还是 AI 沙箱 */
export type DiffSource = "git" | "ai";

/**
 * diff 端点（与 Rust `git_diff_hunks` 入参同字符串）。命名沿用设计文档，
 * 但差异口径按 git 语义：`worktree-vs-head` = `git diff`（工作区 vs 暂存区）、
 * `index-vs-head` = `git diff --cached`（暂存区 vs HEAD）。
 */
export type DiffEndpoint = "worktree-vs-head" | "index-vs-head" | "commit-vs-parent";

export interface DiffMeta {
  source: DiffSource;
  /** "HEAD" / "AI v1" / U2b："父提交 <sha>" / "根提交（空树）" */
  baseLabel: string;
  /** "工作区" / "暂存区" / U2b："提交 <sha>" */
  targetLabel: string;
  /** ISO */
  generatedAt: string;
  stage: DiffStage;
  endpoint: DiffEndpoint;
  /** U2b：提交对照的两端 oid（根提交的 base 为空） */
  baseOid?: string | null;
  targetOid?: string | null;
}

/** D3：Synctex 正查命中（pt、距页顶向下；与 `PdfPageView` 的 highlight 同坐标系） */
export interface PdfAnchor {
  /** 1-based */
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 审阅会话（单例 diff buffer 的载荷 v2） */
export interface ReviewSession {
  id: string;
  root: string;
  path: string;
  /**
   * 未跟踪文件（git diff 无输出，hunk 由磁盘内容合成）。
   * 影响操作条：整文件暂存可用，但按块暂存/还原没有 git 语义可依。
   */
  untracked: boolean;
  meta: DiffMeta;
  hunks: SourceHunk[];
  regions: PdfRegion[];
  /** 对照卡裁剪图 dataURL（MuPDF 矢量 SVG 优先，失败回退 PNG）；key = `${regionId}:${side}` */
  crops: Record<string, string>;
  /**
   * Papilot 式词级标记（D4 词盒 → 相对裁图的百分比矩形）；key 与 crops 相同。
   * before 侧 = 被删词（红带删除线），after 侧 = 新增词（绿带高亮）。
   * 生命周期与 crops 严格一致：startSession 沿用/清空、refine 清空、precise 同批写入。
   */
  marks: Record<string, ReviewMark[]>;
  /** 合成 PDF 的本地资源 URL（blob:），pdf.js 直接消费（D3 起填充） */
  pdfs: { before: string | null; after: string | null };
  /** D2：两侧编译产物的绝对路径（pdf.js 读盘前用它做存在性判断） */
  pdfFiles: { before: string | null; after: string | null };
  /** D2：两侧是否已编译成功。stage 进 precise 还要等 D4 的词级比对 */
  compiled: { before: boolean; after: boolean };
  /** D3：两侧物化目录（Synctex 正查要把相对路径拼到该侧快照根上，不能用真实项目路径） */
  matDirs: { before: string | null; after: string | null };
  /** D3：每个 (hunk, side) 的候选页命中，键 `${hunkId}:${side}`；缺失 = 未定位到 */
  anchors: Record<string, PdfAnchor>;
  /** D3：单侧编译错误（两侧各自失败，不互相覆盖全局 error） */
  sideErrors: { before: string | null; after: string | null };
  /** D3：该侧物化为空（空仓库 / 空暂存区 / 工作区无该文件） */
  emptySides: { before: boolean; after: boolean };
  /** D4：词级比对失败的原因（不影响两侧 PDF 渲染，阶段停在「已编译 · 待比对」） */
  preciseError: string | null;
  error: string | null;
}

/** ReviewAction：类型预留，当前一律拒绝（D5 落地） */
export type ReviewAction = "accept" | "reject" | { acceptPartial: string[] };

/** 精算的一侧（`git_materialize` / `diff_compile` 的 side 参数） */
export type DiffSide = "before" | "after";

// ── git_materialize 回执（D2）────────────────────────────────────

/** 一侧内容物化结果：目录里是完整项目树（主文件相对路径不变） */
export interface DiffMaterialize {
  side: DiffSide;
  /** 物化目录绝对路径 */
  dir: string;
  /** 该侧内容为空（空仓库 / 空暂存区）：前端提示而不是当编译错误 */
  empty: boolean;
  files: number;
}

// ── diff_compile 回执与事件（D2）─────────────────────────────────

/**
 * 编译回执：命中内容缓存时 `result` 立即带回（不必等事件）；
 * 未命中则 `cached=false`、`result=null`，结果走 `diff_compile_finished`。
 */
export interface DiffCompileAck {
  cached: boolean;
  result: CompileResult | null;
}

/** `diff_compile_progress`：带 sessionId/side，绝不与主编译进度混用 */
export interface DiffCompileProgress {
  sessionId: string;
  side: DiffSide;
  /** prepare / running / done */
  stage: string;
  pct: number;
  current: string;
}

/** `diff_compile_finished`：CompileResult 摊平 + 会话标记 */
export interface DiffCompileFinished extends CompileResult {
  sessionId: string;
  side: DiffSide;
  cached: boolean;
}

// ── git_diff_hunks 原始回执（Rust 侧解码 + 前端组装的分界）──────────

/** `@@ -oldStart,oldCount +newStart,newCount @@` 的行号范围 */
export interface HunkRange {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/**
 * 结构化 hunk 的原始回执：Rust 只挑 `@@` 头行（截到第二个 `@@`，丢弃可能非 UTF-8
 * 的函数上下文）并按侧探测编码回读两侧全文；行号/类型/id 由 `src/diff/hunkModel.ts`
 * 组装 —— 那段纯逻辑走 Node 单测。
 */
export interface DiffHunksRaw {
  root: string;
  path: string;
  endpoint: DiffEndpoint;
  /** `@@ … @@` 头行原文（已截断尾部上下文，纯 ASCII） */
  headers: string[];
  /** 旧侧全文行；null = 该侧不可得或超上限（前端只渲染行号，文本为 null） */
  before: string[] | null;
  /** 新侧全文行；同上 */
  after: string[] | null;
  /** 二进制文件：git 不给 hunk，前端提示不可比对 */
  binary: boolean;
}
