import { create } from "zustand";

export interface Workspace { path: string; articles: string[]; materials?: string[] }
export const useWorkspace = create<{ current: Workspace | null; selectedArticle: string | null; busy: boolean }>(() => ({ current: null, selectedArticle: null, busy: false }));
export function workspacePathKey(path: string) {
  const clean = path.replace(/\\/g, "/").replace(/\/$/, "");
  return __TAURI_PLATFORM__ === "win32" ? clean.toLowerCase() : clean;
}

export function memberFor(ws: Workspace | null, file: string | null) {
  if (!ws || !file) return null;
  const path = workspacePathKey(file);
  return [...ws.articles, ...(ws.materials ?? [])].filter(root => path === workspacePathKey(root) || path.startsWith(workspacePathKey(root) + "/"))
    .sort((a, b) => b.length - a.length)[0] ?? null;
}

export function articleFor(ws: Workspace | null, file: string | null) {
  const member = memberFor(ws, file);
  return member && ws?.articles.includes(member) ? member : null;
}
