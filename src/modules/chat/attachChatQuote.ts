import { useAppStore } from "@/core/store";
import { relativePathOf } from "@/editor/tabCtx";
import { base, useProjectStore } from "@/project/useProject";
import { useChat, type SourceQuote } from "./useChat";

export function quoteFileLabel(path: string): string {
  const relative = relativePathOf(path, useProjectStore.getState().root);
  return relative === path ? base(path) : relative;
}

export function attachChatQuote(source: SourceQuote, suggestedDraft = "") {
  const chat = useChat.getState();
  if (chat.request) return;
  useChat.setState({ source, draft: chat.draft.trim() ? chat.draft : suggestedDraft });
  useAppStore.setState({ logTab: "chat", logVisible: true });
}
