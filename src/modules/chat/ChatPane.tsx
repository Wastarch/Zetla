import { useEffect, useRef } from "react";
import { agentNames, canSendChat, useChat, type Agent, type SourceQuote } from "./useChat";
import { jumpToFile } from "@/editor/jump";
import { notify } from "@/project/useProject";
import { Icon } from "@/ui/Icon";
import "./chat.css";

function Quote({ source }: { source: SourceQuote }) {
  const isLog = "raw" in source;
  const ranges = isLog
    ? [{ firstLine: source.line, lastLine: source.line, text: source.raw }]
    : source.ranges;
  return <div className="chat-quote">
    {isLog && <strong>{source.severity === "error" ? "编译错误" : "编译警告"}</strong>}
    {ranges.map(({ firstLine, lastLine, text }, i) => {
      const location = firstLine ? ` · 第 ${firstLine === lastLine ? firstLine : `${firstLine}–${lastLine}`} 行` : " · 无行号";
      const path = source.localPath;
      return <section key={i}>
        {path && firstLine ? <button className="chat-source-link" type="button" title="定位到源码"
          onClick={() => jumpToFile(path, firstLine, isLog ? source.col : undefined, lastLine)}>
          {source.file}{location}
        </button> : <span>{source.file}{location}</span>}
        <details><summary>{isLog ? "原始报错" : "引用原文"}</summary><pre>{text}</pre></details>
      </section>;
    })}
  </div>;
}

export function ChatPane({ visible }: { visible: boolean }) {
  const chat = useChat();
  const { root, messages, draft, request, error, progress, send, stop, clear, agent, available, refresh, select, checking, checked, detectionError, source } = chat;
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (visible) input.current?.focus(); }, [visible, source]);
  const canSend = canSendChat(chat);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => { if (visible) void refresh(); }, [visible, refresh]);

  useEffect(() => {
    if (visible && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages, request, visible]);

  return <section className="ai-chat" aria-label="AI Chat">
    <header>
      <select aria-label="选择 Agent" value={agent ?? ""} disabled={!agent || checking || !!request}
        onChange={e => select(e.target.value as Agent)}>
        {!agent && <option value="">{checking || !checked ? "检测中…" : "暂无 Agent"}</option>}
        {available.map(id => <option key={id} value={id}>{agentNames[id]}</option>)}
      </select>
      <button type="button" disabled={checking || !!request} onClick={() => void refresh()}>重新检测</button>
      <span title={root ?? undefined}>{root?.split(/[\\/]/).filter(Boolean).pop()}</span>
      <button disabled={!!request || (!messages.length && !error && !draft && !source)} onClick={clear}>新对话</button>
    </header>
    <div ref={log} className="ai-chat-log" role="log" aria-label="对话记录">
      {detectionError && <div role="alert">{detectionError}</div>}
      {checked && !checking && !agent && !detectionError && <p className="ai-chat-hint" role="status">未检测到可用的 Agent。安装 Codex CLI 或 Kimi Code CLI 后，点击「重新检测」。</p>}
      {agent && !messages.length && <p className="ai-chat-hint">{root
        ? "可以询问编译问题，也可以直接要求 AI 修改当前工作目录中的 LaTeX 文件。"
        : "可以直接提问。打开项目后，还可以询问项目中的文件。"}</p>}
      {messages.map((message, i) => <article key={i} className={message.role}>
        <strong>{message.role === "user" ? "你" : agent && agentNames[agent]}</strong>
        {message.source && <Quote source={message.source} />}
        <div>{message.text}</div>
        {message.role === "assistant" && <button type="button" className="chat-copy" title="复制回答" aria-label="复制回答"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(message.text);
              notify("已复制回答", "ok");
            } catch {
              notify("复制失败，请选中回答并使用系统复制快捷键", "err");
            }
          }}><Icon name="copy" size={13} /></button>}
      </article>)}
      {request && <p role="status">{progress}</p>}
      {error && <div role="alert">{error}</div>}
    </div>
    {source && <div className="chat-attached"><Quote source={source} />
      <button type="button" disabled={!!request} onClick={() => useChat.setState({ source: null })}>移除引用</button>
    </div>}
    <form onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea ref={input} rows={2} aria-label="输入问题" placeholder={request ? "可以先写下一个问题…" : "输入问题或对选区的要求…"}
        value={draft}
        onChange={e => useChat.setState({ draft: e.target.value })}
        onKeyDown={e => {
          if (!canSend || e.key !== "Enter" || e.shiftKey || e.altKey) return;
          // WebKit can report keyCode 229 when Enter confirms an IME candidate.
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          e.preventDefault();
          if (!e.repeat) void send();
        }} />
      {request ? <button type="button" onClick={() => void stop()}>停止</button>
          : <button type="submit" title="回车发送，Shift + 回车换行" disabled={!canSend}>发送</button>}
    </form>
  </section>;
}
