// 极简内嵌改动卡 · 右侧预览差异流的唯一卡片实现。
// 设计口径：不是 IDE 弹窗 —— 无窗口控制按钮、无边框阴影、block 级 100% 宽，
// 像正文里的一段审阅批注。元数据压缩成顶部一行灰度小字；正文是深红「修改前」
// / 深绿「修改后」两条 band；操作条沉到右下角，Hover / 选中时才显现。
// 定位（整页原位覆盖 / 页尾列表 / 无 PDF 纸面）由父组件负责，本组件只管卡片自身。
import { useEffect, useState, type MouseEvent } from "react";
import { Icon } from "@/ui/Icon";
import type { HunkAction, HunkActionState } from "@/diff/actionModel";
import { plainDiffWords } from "./latexPlain";
import type { DiffStreamBand, DiffStreamBlock } from "./diffStreamModel";

export interface DiffCardProps {
  block: DiffStreamBlock;
  selected: boolean;
  folded: boolean;
  actions: HunkActionState;
  acting: boolean;
  /** 该 hunk 的批注（按 session+hunk 存于 reviewStore） */
  comment: string;
  onSelect: () => void;
  onJumpSource: () => void;
  onAction: (action: HunkAction) => void;
  onToggleFold: () => void;
  onComment: (text: string) => void;
}

/** 三种卡片摆放（整页原位 / 页尾 / 纯源码纸面）共用同一个渲染入口 */
export default function DiffCard({
  block,
  selected,
  folded,
  actions,
  acting,
  comment,
  onSelect,
  onJumpSource,
  onAction,
  onToggleFold,
  onComment,
}: DiffCardProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment);

  // 外部批注变化（切端点/会话）时同步草稿，避免把上一处的内容带进编辑器
  useEffect(() => {
    if (!editing) setDraft(comment);
  }, [comment, editing]);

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

  const saveComment = () => {
    onComment(draft.trim());
    setEditing(false);
  };

  return (
    <section
      className={`dc-card${selected ? " sel" : ""}${folded ? " folded" : ""}`}
      data-state={selected ? "sel" : "idle"}
      onClick={onSelect}
    >
      {/* 元数据：一行灰度小字，悬浮在卡片顶部 */}
      <header className="dc-meta">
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
          className="dc-fold"
          title={folded ? "展开这一处" : "折叠这一处"}
          onClick={(e) => stop(e, onToggleFold)}
        >
          {folded ? "+" : "−"}
        </button>
      </header>

      {!folded ? (
        <div className="dc-body">
          {pureAdd ? null : <BandView band={before} />}
          {pureDelete ? null : <BandView band={after} />}
          {comment && !editing ? (
            <button
              type="button"
              className="dc-note"
              title="点击编辑批注"
              onClick={(e) => stop(e, () => setEditing(true))}
            >
              <Icon name="comment" size={11} />
              <span>{comment}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 紧凑操作条：Accept / Reject / Comment，Hover 或选中时显现 */}
      <div className="dc-actions">
        <button
          type="button"
          className="dc-act ok"
          title={actions.stage ? "接受（暂存此块）" : actions.reason ?? ""}
          disabled={!actions.stage || acting}
          onClick={(e) => stop(e, () => onAction("stage"))}
        >
          <Icon name="check" size={13} />
        </button>
        <button
          type="button"
          className="dc-act bad"
          title={actions.restore ? actions.restoreHint : actions.reason ?? ""}
          disabled={!actions.restore || acting}
          onClick={(e) => stop(e, () => onAction("restore"))}
        >
          <Icon name="x" size={13} />
        </button>
        <button
          type="button"
          className="dc-act note"
          title={comment ? "编辑批注" : "添加批注"}
          onClick={(e) =>
            stop(e, () => {
              setDraft(comment);
              setEditing(true);
            })
          }
        >
          <Icon name="comment" size={13} />
        </button>
      </div>

      {editing ? (
        <div className="dc-comment" onClick={(e) => e.stopPropagation()}>
          <textarea
            aria-label="批注内容"
            value={draft}
            autoFocus
            rows={2}
            placeholder="写一条批注…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                saveComment();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditing(false);
              }
            }}
          />
          <div className="dc-comment-bar">
            <button type="button" onClick={() => setEditing(false)}>取消</button>
            <button type="button" className="primary" onClick={saveComment}>保存</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** 一条 band：深红/深绿底 + 2px 左侧边；原始 LaTeX 已转纯文本 */
function BandView({ band }: { band: DiffStreamBand }) {
  const mark = band.side === "before" ? "−" : "+";
  return (
    <div className={`dc-band ${band.side}`}>
      <span className="dc-band-mark" aria-hidden="true">{mark}</span>
      <div className="dc-band-body">
        {band.crop ? (
          <img
            className="dc-crop"
            src={band.crop}
            alt={`${band.side === "before" ? "修改前" : "修改后"}排版裁剪`}
          />
        ) : null}
        {!band.crop && band.lines.length > 0 ? (
          <div className="dc-lines">
            {band.lines.map((line, i) => (
              <div className="dc-line" key={i}>
                {line.no != null ? <span className="dc-line-no">{line.no}</span> : null}
                <span className="dc-line-text">
                  {plainDiffWords(line.words).map((w, j) => (
                    <span key={j} className={w.changed ? "hl" : undefined}>
                      {w.text}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        {!band.hasLines && !band.crop ? (
          <span className="dc-empty">
            {band.side === "before" ? "修改前没有对应行" : "修改后没有对应行"}
          </span>
        ) : null}
      </div>
    </div>
  );
}
