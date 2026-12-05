// Diff 审阅 · 对照卡（D3 源码占位 / D4 页面裁剪图 + 源码回跳）。
// 卡片只吃 hunk + 该侧数据，不碰 store：同一份组件在「有 PDF（贴在高亮块旁）」与
// 「无 PDF（窗格空态里常驻）」两种位置复用。
// 视觉：修改前红底 / 修改后绿底，属「画布内容表面」例外（UI_INVENTORY I-10）。
import { Icon } from "@/ui/Icon";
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
  /** D4：该侧页面裁剪图（dataURL）；null = 还没有精确结果，退回源码占位 */
  crop: string | null;
  /** D4：词级比对是否在这一侧找到了改动；null = 尚未比对 */
  typeset: boolean | null;
  /** 第几处 / 共几处（1-based；用于卡头「修改 2 / 3」） */
  index: number;
  total: number;
  onPrev?: () => void;
  onNext?: () => void;
  /** 点卡头的「文件:行」→ 在编辑器中打开并跳到该行 */
  onJumpSource?: () => void;
}

export default function ChangeCard({
  hunk,
  side,
  pageNo,
  crop,
  typeset,
  index,
  total,
  onPrev,
  onNext,
  onJumpSource,
}: ChangeCardProps) {
  return (
    <div className="change-card" data-side={side}>
      <div className="change-card-head">
        {total > 1 ? (
          <span className="cc-nav">
            <button
              type="button"
              className="cc-nav-btn"
              title="上一处改动"
              disabled={index <= 1}
              onClick={onPrev}
            >
              <Icon name="chev" size={10} style={{ transform: "rotate(180deg)" }} />
            </button>
            <span className="cc-nav-pos">
              {index} / {total}
            </span>
            <button type="button" className="cc-nav-btn" title="下一处改动" disabled={index >= total} onClick={onNext}>
              <Icon name="chev" size={10} />
            </button>
          </span>
        ) : null}
        <span className="cc-side">{SIDE_LABEL[side]}</span>
        {hunk ? (
          <>
            <span className="cc-kind" data-kind={hunk.kind}>
              {KIND_LABEL[hunk.kind]}
            </span>
            <button
              type="button"
              className="cc-where"
              title={`${hunk.file}:${rangeText(hunk, side)} · 点击在编辑器中打开`}
              disabled={!onJumpSource}
              onClick={onJumpSource}
            >
              {hunk.file.split(/[\\/]/).pop()}:{rangeText(hunk, side)}
            </button>
            <span className="cc-page">
              {pageNo ? `第 ${pageNo} 页` : side === "before" ? "无对应位置" : "未定位"}
            </span>
          </>
        ) : (
          <span className="cc-hint">点左侧任一处改动，定位到这一侧的页面位置</span>
        )}
      </div>
      {hunk ? <CardBody hunk={hunk} side={side} crop={crop} typeset={typeset} /> : null}
    </div>
  );
}

function CardBody({
  hunk,
  side,
  crop,
  typeset,
}: {
  hunk: SourceHunk;
  side: DiffSide;
  crop: string | null;
  typeset: boolean | null;
}) {
  const { lines, hidden } = cardLines(hunk, side);
  // 纯新增没有「修改前」、纯删除没有「修改后」：即使有图也只是空白/错位，不如给文案
  const emptySide = lines.length === 0 && hidden === 0;

  return (
    <div className="cc-body">
      {crop ? (
        <img className="cc-crop" src={crop} alt={`${SIDE_LABEL[side]}页面裁剪`} />
      ) : null}
      {typeset === false ? (
        <div className="cc-note">这个词级比对没有在这一侧找到排版变化（注释或等价替换）</div>
      ) : null}
      {!crop && !emptySide
        ? lines.map((line, i) => (
            <div
              className="cc-line"
              data-kind={side === "before" ? "removed" : "added"}
              key={`${hunk.id}-${i}`}
            >
              <span className="cc-no">{line.no ?? ""}</span>
              <span className="cc-sign">{line.sign}</span>
              <span className="cc-text">{line.text}</span>
            </div>
          ))
        : null}
      {emptySide ? (
        <div className="cc-none">
          {hidden > 0
            ? "该侧正文未载入（文件较大或编码不可解）"
            : side === "before"
              ? "这一处是纯新增：修改前没有对应行"
              : "这一处是纯删除：修改后没有对应行"}
        </div>
      ) : null}
      {!crop && hidden > 0 ? <div className="cc-more">还有 {hidden} 行未显示</div> : null}
    </div>
  );
}
