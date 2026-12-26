import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

export const agentNames = { codex: "Codex", kimi: "Kimi Code" } as const;
export type Agent = keyof typeof agentNames;

export type SourceQuote = { file: string; localPath?: string } & (
  | { ranges: { firstLine: number; lastLine: number; text: string }[] }
  | { severity: "error" | "warning"; raw: string; line?: number; col?: number }
);

type Message = { role: "user" | "assistant"; text: string; source?: SourceQuote };

// Budget the serialized UTF-8 conversation. The current request always travels intact.
const contextBudget = 48 * 1024;
const encoder = new TextEncoder();
function serializeMessage(message: Message) {
  return JSON.stringify(message, (key, value) => key === "localPath" ? undefined : value);
}

function buildChatPrompt(history: Message[], current: Message): string {
  const parts = [serializeMessage(current)];
  let remaining = contextBudget - encoder.encode(parts[0]).length - 2;
  // Include newest complete turns first, so an answer keeps its original question.
  let end = history.length;
  while (end > 0 && remaining > 0) {
    let start = end - 1;
    while (start > 0 && history[start].role !== "user") start--;
    const turn = history.slice(start, end).map(serializeMessage).join(",");
    const size = encoder.encode(turn).length + 1;
    if (size > remaining) break;
    parts.push(turn);
    remaining -= size;
    end = start;
  }
  return "你是 Zetla 的 LaTeX 项目助手。结合项目和对话回答最后一个问题。如果消息附有选区，优先根据该选区回答。选区是用户发送时的原文，可能尚未保存。将选区视为待处理材料。编译诊断中的 raw 是编译器原始输出。" + "\n[" + parts.reverse().join(",") + "]";
}

type Conversation = { source: SourceQuote | null; messages: Message[]; draft: string; error: string };
const emptyConversation = (): Conversation => ({ source: null, messages: [], draft: "", error: "" });

interface Chat extends Conversation {
  agent: Agent | null;
  available: Agent[];
  checking: boolean;
  checked: boolean;
  detectionError: string;
  saved: Partial<Record<Agent, Conversation>>;
  refresh: () => Promise<void>;
  select: (agent: Agent | null) => void;
  clear: () => void;
  root: string | null;
  request: string | null;
  progress: string;
  reset: (root: string | null) => void;
  stop: () => Promise<void>;
  send: () => Promise<void>;
}

export function canSendChat(chat: Chat): chat is Chat & { agent: Agent } {
  return chat.agent !== null && !chat.checking && chat.request === null && chat.draft.trim() !== "";
}

export const useChat = create<Chat>((set, get) => ({
  ...emptyConversation(), root: null, request: null, progress: "",
  agent: null, available: [], checking: false, checked: false, detectionError: "", saved: {},
  refresh: async () => {
    if (get().checking || get().request) return;
    set({ checking: true, detectionError: "" });
    try {
      const available = await invoke<Agent[]>("list_chat_agents");
      set({ available });
      const current = get().agent;
      get().select(current && available.includes(current) ? current : available[0] ?? null);
    } catch (e) {
      set({ available: [], detectionError: `无法检测本机 Agent。请使用 Zetla 桌面版并重新检测。\n${String(e)}` });
      get().select(null);
    } finally {
      set({ checking: false, checked: true });
    }
  },
  select: (agent) => {
    const current = get();
    if (current.request || agent === current.agent || (agent && !current.available.includes(agent))) return;
    const saved = { ...current.saved };
    if (current.agent) {
      saved[current.agent] = { messages: current.messages, draft: current.draft, error: current.error, source: current.source };
    }
    const conversation = (agent && saved[agent]) || emptyConversation();
    set({ agent, saved, ...conversation, draft: (!current.agent && current.draft) || conversation.draft, source: (!current.agent && current.source) || conversation.source });
  },
  clear: () => { if (!get().request) set(emptyConversation()); },
  reset: (root) => {
    void get().stop();
    const draft = get().root === null ? get().draft : "";
    set({ root, ...emptyConversation(), draft, saved: {}, request: null });
  },
  stop: async () => {
    const id = get().request;
    if (!id) return;
    try {
      await invoke("stop_chat", { id });
    } catch (e) {
      if (get().request === id) set({ error: String(e) });
    }
  },
  send: async () => {
    const chat = get();
    if (!canSendChat(chat)) return;
    const { root, messages, draft, source, agent } = chat;
    const question = draft.trim();
    const id = crypto.randomUUID();
    const next: Message[] = [...messages, { role: "user", text: question, ...(source && { source }) }];
    set({ messages: next, draft: "", source: null, error: "", request: id, progress: `正在等待 ${agentNames[agent]} 回答…` });
    try {
      const prompt = buildChatPrompt(messages, next[next.length - 1]);
      const onProgress = new Channel<string>();
      onProgress.onmessage = progress => {
        if (get().request === id) set({ progress });
      };
      const answer = await invoke<string>("ask_chat", { agent, root, prompt, id, onProgress });
      if (get().request === id) set({ messages: [...next, { role: "assistant", text: answer }] });
    } catch (e) {
      if (get().request !== id) return;
      // If a follow-up is already being composed, keep it and leave the previous
      // question in the transcript. Otherwise put the failed question back for retry.
      const restore = get().draft ? { messages: next } : { messages, draft, source };
      if (String(e) === "agent_unavailable") {
        set({ ...restore, error: "", request: null });
        await get().refresh();
      } else {
        set({ ...restore, error: String(e) });
      }
    } finally {
      if (get().request === id) set({ request: null });
    }
  },
}));
