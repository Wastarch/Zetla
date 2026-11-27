// Diff 审阅 · diff 伪标签页（统一 diff 只读渲染，不做编辑）。
// G4：按扩展名复用编辑器 Lezer 解析器做行内语法着色；工作区 diff 可切暂存/未暂存视角。
import { useMemo, useState } from "react";
import { useBuffersStore } from "@/editor/useBuffers";
import { gitApi } from "@/ipc/invoke";
import { gitErrorText } from "@/modules/git/gitClient";
import { useProjectStore, notify } from "@/project/useProject";
import { parseUnifiedDiff, type DiffLineKind } from "./diffModel";
import { highlightDiffLines, type HighlightSegment } from "./highlight";

const PREFIX: Record<DiffLineKind, string> = {
  add: "+",
  del: "-",
  hunk: "",
  meta: "",
  ctx: " ",
};

function isBody(kind: DiffLineKind): boolean {
  return kind === "add" || kind === "del" || kind === "ctx";
}

export default function DiffTab() {
  const payload = useBuffersStore(
    (s) => s.buffers.find((b) => b.kind === "diff")?.diff ?? null,
  );
  const root = useProjectStore((s) => s.root);
  const [busy, setBusy] = useState(false);

  const rendered = useMemo(() => {
    const parsed = parseUnifiedDiff(payload?.text ?? "");
    const bodies = parsed.filter((line) => isBody(line.kind)).map((line) => line.text);
    const segments = highlightDiffLines(payload?.path ?? "", bodies);
    let cursor = 0;
    return parsed.map((line) => ({
      line,
      segments: isBody(line.kind) ? segments[cursor++] ?? [] : null,
    }));
  }, [payload]);

  // 工作区视角切换：复用单例 diff buffer，只替换载荷；提交视角/未跟踪文件不提供切换。
  const switchView = async (staged: boolean) => {
    if (!payload || !root || busy || payload.commit || payload.untracked || staged === payload.staged) return;
    setBusy(true);
    try {
      const text = await gitApi.diffFile(root, payload.path, staged);
      useBuffersStore.getState().openDiff({ ...payload, staged, text });
    } catch (err) {
      notify(gitErrorText(err), "err");
    } finally {
      setBusy(false);
    }
  };

  if (!payload) return <div className="side-empty">没有可显示的差异内容</div>;
  const switchable = !payload.commit && !payload.untracked;
  return (
    <div className="diff-pane">
      <div className="diff-pane-head">
        <span>{payload.path}</span>
        <span className="diff-pane-view">
          {payload.commit ? (
            `提交 ${payload.commit.slice(0, 7)}`
          ) : switchable ? (
            <>
              <button
                type="button"
                className={!payload.staged ? "active" : ""}
                disabled={busy}
                title="查看工作区与暂存区的差异"
                onClick={() => void switchView(false)}
              >
                未暂存
              </button>
              <button
                type="button"
                className={payload.staged ? "active" : ""}
                disabled={busy}
                title="查看暂存区与 HEAD 的差异"
                onClick={() => void switchView(true)}
              >
                已暂存
              </button>
            </>
          ) : (
            payload.untracked ? "未跟踪文件" : "已暂存"
          )}
        </span>
      </div>
      <div className="diff-pane-body">
        {rendered.length === 0 ? (
          <div className="diff-pane-empty">此文件在当前视角没有差异</div>
        ) : (
          rendered.map(({ line, segments }, i) => (
            <div className={`diff-line ${line.kind}`} key={i}>
              <span className="diff-prefix">{PREFIX[line.kind]}</span>
              <span className="diff-text">
                {segments
                  ? segments.map((seg: HighlightSegment, j) => (
                      <span className={seg.classes || undefined} key={j}>
                        {seg.text}
                      </span>
                    ))
                  : line.text}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
