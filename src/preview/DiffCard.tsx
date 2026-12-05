// 极简内嵌改动卡 · 右侧预览差异流的唯一卡片实现。
// 设计口径：不是 IDE 弹窗 —— 无窗口控制按钮、无边框阴影、block 级 100% 宽，
// 像正文里的一段审阅块。元数据压缩成顶部一行灰度小字；正文是浅红「修改前」
// / 浅绿「修改后」两条 band；操作条沉到右下角，Hover / 选中时才显现。
// 定位（页面切片缺口）由父组件负责，本组件只管卡片自身。
import { type MouseEvent } from "react";
import { Icon } from "@/ui/Icon";
import type { HunkAction, HunkActionState } from "@/diff/actionModel";
import type { DiffStreamBand, DiffStreamBlock } from "./diffStreamModel";

export interface DiffCardProps {
  block: DiffStreamBlock;
  selected: boolean;
  folded: boolean;
  actions: HunkActionState;
  acting: boolean;
  /** 两侧 PDF 还没编译完 / 正在精算：裁图占位文案用「对照中」 */
  awaitingTypeset: boolean;
  /**
   * 页面缩放。裁图按「区域 pt 宽 × scale」显示，与页面文字同尺寸 ——
   * 裁图看起来是排进 PDF 里的一段字，而不是一张贴上去的截图。
   * 原位覆盖层必须传；非 PDF 纸面语境不传时按 1（pt=px）显示。
   */
  scale?: number;
  /** 卡片左缘在页内的 pt 坐标（版心左缘）；裁图按相对卡片左缘定位 */
  cardLeft?: number;
  onSelect: () => void;
  onJumpSource: () => void;
  onAction: (action: HunkAction) => void;
  onToggleFold: () => void;
}

/** 页面切片缺口里的改动卡（DiffCutCards 逐块渲染） */
export default function DiffCard({
  block,
  selected,
  folded,
  actions,
  acting,
  awaitingTypeset,
  scale = 1,
  cardLeft = 0,
  onSelect,
  onJumpSource,
  onAction,
  onToggleFold,
}: DiffCardProps) {
  const { hunk, before, after } = block;
  const line = hunk.newRange[1] > 0 ? hunk.newRange[0] : hunk.oldRange[0];
  const file = hunk.file.split(/[\\/]/).pop() || hunk.file;
  const pureAdd = !before.hasLines && !before.crop;
  const pureDelete = !after.hasLines && !after.crop;
  const kind = pureAdd ? "+ 新增" : pureDelete ? "− 删除" : "修改";
  const kindClass = pureAdd ? "add" : pureDelete ? "del" : "mod";
  const page = after.page ?? before.page;

  const stop = (e: MouseEvent, fn: () => void) => {
    e.stopPropagation();
    fn();
  };

  return (
    <section
      className={`dc-card${selected ? " sel" : ""}${folded ? " folded" : ""}`}
      data-state={selected ? "sel" : "idle"}
      onClick={onSelect}
    >
      {/* 卡头：改动序号 + 文件行号 + 操作（Papilot 的一行工具条） */}
      <header className="dc-meta">
        <span className="dc-no">修改 {block.index}</span>
        <button
          type="button"
          className="dc-where"
          title={`${hunk.file}${line > 0 ? `:${line}` : ""} · 点击在编辑器中打开`}
          onClick={(e) => stop(e, onJumpSource)}
        >
          {file}{line > 0 ? `:${line}` : ""}
        </button>
        <span className={`dc-kind ${kindClass}`}>{kind}</span>
        {page ? <span className="dc-page">p.{page}</span> : null}
        {pureAdd ? <span className="dc-kind add">+ 新增内容</span> : null}
        {pureDelete ? <span className="dc-kind del">− 删除内容</span> : null}
        <span className="dc-spacer" />
        <button
          type="button"
          className="dc-head-act ok"
          title={actions.stage ? "接受（暂存此块）" : actions.reason ?? ""}
          disabled={!actions.stage || acting}
          onClick={(e) => stop(e, () => onAction("stage"))}
        >
          <Icon name="check" size={14} />
        </button>
        <button
          type="button"
          className="dc-head-act bad"
          title={actions.restore ? actions.restoreHint : actions.reason ?? ""}
          disabled={!actions.restore || acting}
          onClick={(e) => stop(e, () => onAction("restore"))}
        >
          <Icon name="x" size={14} />
        </button>
        <button
          type="button"
          className="dc-head-act"
          title="在源码中查看这一处"
          onClick={(e) => stop(e, onJumpSource)}
        >
          <Icon name="tex" size={14} />
        </button>
        <button
          type="button"
          className="dc-fold"
          title={folded ? "展开这一处" : "折叠这一处"}
          onClick={(e) => stop(e, onToggleFold)}
        >
          {folded ? "+" : "−"}
        </button>
      </header>

      {!folded ? (
        <div className="dc-body">
          {pureAdd ? null : (
            <BandView band={before} awaiting={awaitingTypeset} scale={scale} cardLeft={cardLeft} />
          )}
          {pureDelete ? null : (
            <BandView band={after} awaiting={awaitingTypeset} scale={scale} cardLeft={cardLeft} />
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * 一条 band：浅红/浅绿底 + 2px 左侧边，正文只显示 LaTeX 编译后的排版裁剪图，
 * 裁图上叠加 Papilot 式词级标记（before=被删词删除线，after=新增词高亮）。
 * 裁图按页面缩放显示且底色透明（SVG/PNG 均无白底），文字直接排在 band 背景色上 ——
 * 与原页面同字号的段落 + 彩色 band，就是「在 PDF 里渲染了一个修改框」的观感。
 * 不再把源码行塞进卡片——这是 Papilot 式阅读器与 IDE diff 的分界线。
 */
function BandView({
  band,
  awaiting,
  scale,
  cardLeft,
}: {
  band: DiffStreamBand;
  awaiting: boolean;
  scale: number;
  cardLeft: number;
}) {
  const mark = band.side === "before" ? "−" : "+";
  const label = band.side === "before" ? "修改前" : "修改后";
  const offset = band.ptX != null ? Math.max(0, band.ptX - cardLeft) : 0;
  return (
    <div className={`dc-band ${band.side}`}>
      <span className="dc-band-mark" aria-hidden="true">{mark}</span>
      <div className="dc-band-body">
        {band.render === "crop" && band.crop ? (
          <div
            className="dc-crop-wrap"
            style={offset ? { marginLeft: offset * scale } : undefined}
          >
            <img
              className="dc-crop"
              src={band.crop}
              alt={`${label}排版裁剪`}
              style={band.ptW ? { width: `${band.ptW * scale}px` } : undefined}
            />
            {band.marks.map((m, i) => (
              <span
                key={i}
                className={`dc-word-mark ${band.side} ${m.kind ?? "changed"}`}
                style={{
                  left: `${m.left}%`,
                  top: `${m.top}%`,
                  width: `${m.width}%`,
                  height: `${m.height}%`,
                }}
              />
            ))}
          </div>
        ) : (
          <span className="dc-pending">
            {awaiting
              ? "排版对照中…"
              : !band.hasLines || band.page === null
                ? `${label}没有对应的排版位置`
                : `${label}的排版图暂不可用`}
          </span>
        )}
      </div>
      <span className="dc-band-label" aria-hidden="true">{label}</span>
    </div>
  );
}
