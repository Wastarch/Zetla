import { useRecentWorkspaces } from "./recentWorkspaces";
import { memberFor, articleFor, useWorkspace, workspacePathKey as key, type Workspace } from "./workspaceModel";
export { articleFor, useWorkspace } from "./workspaceModel";
import { message, open, save } from "@tauri-apps/plugin-dialog";
import { dirname, resolve } from "@tauri-apps/api/path";
import { projectApi } from "@/ipc/invoke";
import { useAppStore } from "@/core/store";
import { useBuffersStore } from "@/editor/useBuffers";
import { base, notify, useProjectStore } from "./useProject";

const filters = [{ name: "Zetla 工作区", extensions: ["zetla-workspace"] }];
const lastFiles = new Map<string, string>();
const lastKey = "zetla.workspace.last";

function rememberWorkspace(ws: Workspace) {
  const buffers = useBuffersStore.getState();
  localStorage.setItem("zetla.tabs:" + ws.path, JSON.stringify({
    files: buffers.buffers.filter(b => memberFor(ws, b.path)).map(b => b.path),
    active: buffers.activePath,
  }));
}

function select(ws: Workspace | null) {
  const previous = useWorkspace.getState().current;
  if (previous && previous.path !== ws?.path) rememberWorkspace(previous);
  useWorkspace.setState({ current: ws });
  if (ws) {
    localStorage.setItem(lastKey, ws.path);
    useAppStore.getState().setSidebarView("explorer");
  } else localStorage.removeItem(lastKey);
}

async function write(ws: Workspace) {
  const dir = await dirname(ws.path);
  const paths = (roots: string[]) => roots.map(root => key(root) === key(dir) ? "." :
    key(root).startsWith(key(dir) + "/") ? root.slice(dir.replace(/[\\/]$/, "").length + 1).replace(/\\/g, "/") : root);
  await projectApi.writeFile(ws.path, JSON.stringify({ version: 2, articles: paths(ws.articles), materials: paths(ws.materials ?? []) }, null, 2) + "\n");
  select(ws);
}

async function read(path: string) {
  const data = JSON.parse((await projectApi.readFile(path)).content);
  const valid = (v: unknown): v is string[] => Array.isArray(v) && v.every(p => typeof p === "string" && p.length > 0);
  if (![1, 2].includes(data?.version) || !valid(data.articles) || (data.version === 2 && !valid(data.materials))) throw Error("无效的 Zetla 工作区文件");
  const dir = await dirname(path);
  const load = async (items: string[]) => {
    const roots = await Promise.all(items.map(p => resolve(dir, p)));
    return [...new Map(roots.map(p => [key(p), p])).values()];
  };
  const articles = await load(data.articles);
  const materials = (await load(data.version === 1 ? [] : data.materials)).filter(p => !articles.some(a => key(a) === key(p)));
  return { path, articles, materials };
}

export async function openWorkspaceArticle(ws: Workspace, previousFile?: string | null) {
  const buffers = useBuffersStore.getState();
  const source = previousFile && /\.tex$/i.test(previousFile) &&
    buffers.buffers.some(b => b.path === previousFile) ? previousFile : undefined;
  const preferred = articleFor(ws, source ?? null);
  const remembered = localStorage.getItem("zetla.article:" + ws.path);
  const candidates = new Set([preferred, remembered, ...ws.articles]);
  for (const root of candidates) {
    if (!root || !ws.articles.includes(root)) continue;
    await activateArticle(root, preferred === root ? source : undefined);
    const project = useProjectStore.getState();
    if (project.root !== root) continue;
    const active = useBuffersStore.getState().activePath;
    if (articleFor(ws, active) === root && active && /\.tex$/i.test(active)) return;
    if (project.tree?.mainFile) {
      await useBuffersStore.getState().openFiles([project.tree.mainFile]);
      if (useBuffersStore.getState().activePath === project.tree.mainFile) return;
    }
  }
  if (!ws.articles.length && previousFile && buffers.buffers.some(b => b.path === previousFile)) {
    buffers.setActive(previousFile);
  } else {
    useBuffersStore.setState({ activePath: null });
  }
}

export async function restoreWorkspace() {
  const path = localStorage.getItem(lastKey);
  if (path) {
    try { select(await read(path)); useRecentWorkspaces.getState().record(path); }
    catch (e) { select(null); notify(String(e), "err"); }
  }
}

export async function workspaceAction(action: "create" | "open" | "add" | "openFolder" | "folder" | "role" | "addMaterial" | "remove" | "close", article?: string) {
  if (useWorkspace.getState().busy) return;
  useWorkspace.setState({ busy: true });
  try {
    const ws = useWorkspace.getState().current;
    const project = useProjectStore.getState();
    if (action === "create") {
      const path = await save({ title: "新建工作区", defaultPath: "文章.zetla-workspace", filters });
      if (path) {
        await write({ path, articles: project.root ? [project.root] : [] });
        useRecentWorkspaces.getState().record(path);
      }
    } else if (action === "open" || action === "folder" || action === "openFolder") {
      let path: string | null;
      if (action !== "open") {
        const root = action === "openFolder" ? article : await open({ title: "选择工作区文件夹", directory: true });
        if (!root) return;
        const found = await projectApi.workspaceFolders(root);
        if (!found.exists && action === "openFolder") {
          const yes = "作为工作区打开";
          const no = "作为普通项目打开";
          const choice = await message(
            `“${base(root)}”没有工作区清单。要将它作为工作区打开，分别管理里面的文章和素材吗？`,
            { title: "打开文件夹", buttons: { yes, no, cancel: "取消" } },
          );
          if (choice === no || choice === "No") {
            await project.openProject(root);
            if (useProjectStore.getState().root === root) select(null);
            return;
          }
          if (choice !== yes && choice !== "Yes") return;
        }
        path = found.manifest;
        if (!found.exists) await write({ path, articles: found.articles, materials: found.materials });
      } else path = article ?? await open({ title: "打开工作区", filters });
      if (path) {
        const next = await read(path);
        select(next);
        const tabs = JSON.parse(localStorage.getItem("zetla.tabs:" + path) ?? "null");
        const files: string[] = Array.isArray(tabs?.files)
          ? tabs.files.filter((p: unknown) => typeof p === "string" && memberFor(next, p)) : [];
        if (files.length) await useBuffersStore.getState().openFiles(files);
        const active = files.includes(tabs?.active) ? tabs.active : undefined;
        await openWorkspaceArticle(next, active);
        useRecentWorkspaces.getState().record(path);
      }
    } else if ((action === "add" || action === "addMaterial") && ws) {
      const root = await open({ title: action === "add" ? "添加已有文章" : "添加素材文件夹", directory: true });
      if (!root) return;
      if (![...ws.articles, ...(ws.materials ?? [])].some(p => key(p) === key(root))) {
        const field = action === "add" ? "articles" : "materials";
        await write({ ...ws, [field]: [...(ws[field] ?? []), root] });
      }
      if (action === "add") await activateArticle(root);
    } else if (action === "role" && ws && article) {
      const toMaterial = ws.articles.includes(article);
      await write({ ...ws,
        articles: toMaterial ? ws.articles.filter(p => p !== article) : [...ws.articles, article],
        materials: toMaterial ? [...(ws.materials ?? []), article] : ws.materials?.filter(p => p !== article),
      });
      if (toMaterial && project.root === article) {
        const next = ws.articles.find(p => p !== article);
        if (next) await activateArticle(next);
      }
    } else if (action === "remove" && ws) {
      await write({ ...ws, articles: ws.articles.filter(p => p !== article), materials: ws.materials?.filter(p => p !== article) });
    } else if (action === "close") select(null);
  } catch (e) { notify(String(e), "err"); }
  finally { useWorkspace.setState({ busy: false }); }
}

export async function activateArticle(root: string, file?: string) {
  const ws = useWorkspace.getState().current;
  if (!ws?.articles.includes(root)) return;
  const project = useProjectStore.getState();
  const buffers = useBuffersStore.getState();
  if (project.root && articleFor(ws, buffers.activePath) === project.root && buffers.activePath) {
    lastFiles.set(project.root, buffers.activePath);
  }
  const remembered = lastFiles.get(root);
  const target = file ?? (remembered && buffers.buffers.some(b => b.path === remembered) ? remembered : undefined) ?? buffers.buffers.find(b => articleFor(ws, b.path) === root)?.path;
  if (root !== project.root) await project.openProject(root, { keepTabs: true, target });
  else if (target) buffers.setActive(target);
  else if (project.tree?.mainFile) await buffers.openFiles([project.tree.mainFile]);
  if (useProjectStore.getState().root === root) localStorage.setItem("zetla.article:" + ws.path, root);
}

export function workspaceName(ws: Workspace) { return base(ws.path).replace(/\.zetla-workspace$/i, ""); }
