// Run with node --experimental-strip-types scripts/chat-send.test.ts
import assert from "node:assert/strict";
import { mockIPC } from "@tauri-apps/api/mocks";
import { canSendChat, useChat } from "../src/modules/chat/useChat.ts";

Object.assign(globalThis, { window: { crypto: globalThis.crypto } });
const calls: unknown[] = [];
mockIPC((command, args) => {
  assert.equal(command, "ask_chat");
  calls.push(args);
  return "收到";
});

const chat = useChat.getState;
useChat.setState({ draft: "你好", agent: "codex", available: ["codex"] });
for (const blocked of [{ draft: " " }, { agent: null }, { checking: true }, { request: "pending" }]) {
  assert.equal(canSendChat({ ...chat(), ...blocked }), false);
}
assert.equal(chat().root, null);
assert.equal(canSendChat(chat()), true);
await chat().send();
assert.equal(calls.length, 1);
assert.equal(chat().messages.at(-1)?.text, "收到");
assert.equal(canSendChat(chat()), false);
console.log("聊天发送条件及无项目发送测试通过");

const recent = [{ role: "user" as const, text: "上一问" }, { role: "assistant" as const, text: "上一答" }];
const older = [{ role: "user" as const, text: "旧".repeat(20_000) }, { role: "assistant" as const, text: "旧回答" }];
for (const count of [20, 20_000]) {
  const text = "中🙂".repeat(count);
  useChat.setState({ agent: "kimi", draft: "请润色", messages: [...older, ...recent],
    source: { file: "main.tex", localPath: "/private/main.tex", ranges: [{ firstLine: 1, lastLine: 2, text }] } });
  await chat().send();
  const { prompt } = calls.at(-1) as { prompt: string };
  const payload = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
  assert.deepEqual(payload.slice(0, -1), count === 20 ? recent : []);
  assert.equal(payload.at(-1).source.ranges[0].text, text);
  assert.equal(payload.at(-1).text, "请润色");
  assert.equal(payload.at(-1).source.localPath, undefined);
  assert.equal(chat().messages.length, 6);
}
console.log("历史预算和超长中文选区测试通过");
