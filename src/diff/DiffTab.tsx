// Diff 审阅 · diff 伪标签页（统一 diff 只读渲染，不做编辑）。
import { useMemo } from "react";
import { useBuffersStore } from "@/editor/useBuffers";
import { parseUnifiedDiff, type DiffLineKind } from "./diffModel";

const PREFIX: Record<DiffLineKind, string> = {
  add: "+",
  del: "-",
  hunk: "",
  meta: "",
  ctx: " ",
};

export default function DiffTab() {
  const payload = useBuffersStore(
    (s) => s.buffers.find((b) => b.kind === "diff")?.diff ?? null,
  );
  const lines = useMemo(() => parseUnifiedDiff(payload?.text ?? ""), [payload]);

  if (!payload) return <div className="side-empty">没有可显示的差异内容</div>;
  return (
    <div className="diff-pane">
      <div className="diff-pane-head">
        <span>{payload.path}</span>
        <span className="diff-pane-view">
          {payload.commit
            ? `提交 ${payload.commit.slice(0, 7)}`
            : payload.staged
              ? "已暂存"
              : "未暂存"}
        </span>
      </div>
      <div className="diff-pane-body">
        {lines.length === 0 ? (
          <div className="diff-pane-empty">此文件在当前视角没有差异</div>
        ) : (
          lines.map((line, i) => (
            <div className={`diff-line ${line.kind}`} key={i}>
              <span className="diff-prefix">{PREFIX[line.kind]}</span>
              <span className="diff-text">{line.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
