import assert from "node:assert/strict";
import { articleFor } from "../src/project/workspaceModel.ts";

Object.assign(globalThis, { __TAURI_PLATFORM__: "darwin" });
const ws = { path: "/papers/all.zetla-workspace", articles: ["/papers/A", "/papers/B", "/papers/A/reply"] };
assert.equal(articleFor(ws, "/papers/A/main.tex"), "/papers/A");
assert.equal(articleFor(ws, "/papers/B/main.tex"), "/papers/B");
assert.equal(articleFor(ws, "/papers/AB/main.tex"), null);
assert.equal(articleFor(ws, "/papers/a/main.tex"), null);
assert.equal(articleFor(ws, "/papers/A/reply/main.tex"), "/papers/A/reply");
Object.assign(globalThis, { __TAURI_PLATFORM__: "win32" });
assert.equal(articleFor({ ...ws, articles: ["D:\\Papers\\A"] }, "d:/papers/a/main.tex"), "D:\\Papers\\A");
console.log("工作区文章路径归属测试通过");
const mixed = { ...ws, materials: ["/papers/A/assets", "/papers/shared"] };
assert.equal(articleFor(mixed, "/papers/A/assets/figure.png"), null);
assert.equal(articleFor(mixed, "/papers/shared/notes.tex"), null);
