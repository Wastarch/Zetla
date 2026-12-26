import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { undo, redo, undoDepth, redoDepth, selectAll } from "@codemirror/commands";
import { attachChatQuote, quoteFileLabel } from "@/modules/chat/attachChatQuote";
import { useChat, type SourceQuote } from "@/modules/chat/useChat";
import { InsertCtxMenu } from "@/ui/InsertCtxMenu";
import { notify } from "@/project/useProject";

export function quoteSelection(state: EditorState, path: string): SourceQuote | null {
  const ranges = state.selection.ranges.filter(r => !r.empty).map(({ from, to }) => ({
    firstLine: state.doc.lineAt(from).number,
    lastLine: state.doc.lineAt(to - 1).number,
    text: state.sliceDoc(from, to),
  }));
  return ranges.length ? { file: quoteFileLabel(path), localPath: path, ranges } : null;
}

export function SelectionChatMenu({ x, y, view, source, onClose }: {
  x: number; y: number; view: EditorView; source: SourceQuote | null; onClose: () => void;
}) {
  const busy = useChat(s => s.request !== null);
  const { state } = view;
  const selected = state.selection.ranges.some(r => !r.empty);
  const selectionText = state.selection.ranges.filter(r => !r.empty).map(r => state.sliceDoc(r.from, r.to)).join(state.lineBreak);
  const editClipboard = async (action: "剪切" | "复制" | "粘贴") => {
    view.focus();
    try {
      let replacement = "";
      if (action === "粘贴") {
        replacement = await navigator.clipboard.readText();
        if (!replacement) return;
      } else {
        await navigator.clipboard.writeText(selectionText);
        if (action === "复制") return;
      }
      if (!view.hasFocus || view.state.readOnly || view.state.doc !== state.doc || !view.state.selection.eq(state.selection)) return;
      view.dispatch(view.state.replaceSelection(replacement), {
        userEvent: action === "剪切" ? "delete.cut" : "input.paste",
        scrollIntoView: true,
      });
    } catch {
      notify(`${action}失败，请使用系统快捷键`, "err");
    }
  };
  return <InsertCtxMenu x={x} y={y} onClose={onClose} actions={[
    { label: "撤销", disabled: state.readOnly || !undoDepth(state), onClick: () => { view.focus(); undo(view); } },
    { label: "重做", disabled: state.readOnly || !redoDepth(state), onClick: () => { view.focus(); redo(view); } },
    { label: "剪切", disabled: state.readOnly || !selected, onClick: () => void editClipboard("剪切") },
    { label: "复制", disabled: !selected, onClick: () => void editClipboard("复制") },
    { label: "粘贴", disabled: state.readOnly, onClick: () => void editClipboard("粘贴") },
    { label: "全选", onClick: () => { view.focus(); selectAll(view); } },
    ...(source ? [{
      label: "引用到 AI Chat",
      disabled: busy,
      onClick: () => attachChatQuote(source),
    }] : []),
  ]} />;
}
