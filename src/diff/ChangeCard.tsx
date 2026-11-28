// Diff 审阅 · 对照卡（D3：源码文本占位；D4 起换成页面裁剪图）。
// 卡片只吃 hunk + anchor，不碰 store：同一份组件在「有 PDF（贴在高亮块旁）」与
// 「无 PDF（窗格空态里常驻）」两种位置复用。
// 视觉：修改前红底 / 修改后绿底，属「画布内容表面」例外（UI_INVENTORY I-10）。
import { cardLines, rangeText } from "./pdfStageModel";
import type { DiffSide, SourceHunk } from "@/types/diff";

const KIND_LABEL: Record<SourceHunk["kind"], string> = {
  added: "新增",
  removed: "删除",
  modified: "修改",
};

const SIDE_LABEL: Record<DiffSide, string> = { before: "修改前", after: "修改后" };

export interface ChangeCardProps {
  hunk: SourceHunk | null;
  side: DiffSide;
  /** 已定位到的候选页（null = 该处没有对应位置） */
  pageNo: number | null;
}

export default function ChangeCard({ hunk, side, pageNo }: ChangeCardProps) {
  return (
    <div className="change-card" data-side={side}>
      <div className="change-card-head">
        <span className="cc-side">{SIDE_LABEL[side]}</span>
        {hunk ? (
          <>
            <span className="cc-kind" data-kind={hunk.kind}>
              {KIND_LABEL[hunk.kind]}
            </span>
            <span className="cc-where" title={hunk.file}>
              {hunk.file.split(/[\\/]/).pop()}:{rangeText(hunk, side)}
            </span>
            <span className="cc-page">
              {pageNo ? `第 ${pageNo} 页` : side === "before" ? "无对应位置" : "未定位"}
            </span>
          </>
        ) : (
          <span className="cc-where">点左侧任一处改动，定位到这一侧的页面位置</span>
        )}
      </div>
      {hunk ? <CardBody hunk={hunk} side={side} /> : null}
    </div>
  );
}

function CardBody({ hunk, side }: { hunk: SourceHunk; side: DiffSide }) {
  const { lines, hidden } = cardLines(hunk, side);
  if (lines.length === 0) {
    return (
      <div className="cc-body">
        <div className="cc-none">
          {hidden > 0
            ? "该侧正文未载入（文件较大或编码不可解）"
            : side === "before"
              ? "这一处是纯新增：修改前没有对应行"
              : "这一处是纯删除：修改后没有对应行"}
        </div>
      </div>
    );
  }
  return (
    <div className="cc-body">
      {lines.map((line, i) => (
        <div className="cc-line" data-kind={side === "before" ? "removed" : "added"} key={`${hunk.id}-${i}`}>
          <span className="cc-no">{line.no ?? ""}</span>
          <span className="cc-sign">{line.sign}</span>
          <span className="cc-text">{line.text}</span>
        </div>
      ))}
      {hidden > 0 ? <div className="cc-more">还有 {hidden} 行未显示</div> : null}
    </div>
  );
}
