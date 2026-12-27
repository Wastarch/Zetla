import { Fragment, useState, type MouseEvent } from "react";
import { Menu } from "@tauri-apps/api/menu";
import { useBuffersStore } from "@/editor/useBuffers";
import { projectApi } from "@/ipc/invoke";
import { Icon } from "@/ui/Icon";
import type { ProjectNode } from "@/types/project";
import { ProjectTree } from "./ProjectTree";
import { activateArticle, useWorkspace, workspaceAction, workspaceName } from "./workspace";
import { base, notify, useProjectStore } from "./useProject";
import "./workspaceTree.css";

function MaterialFiles({ nodes }: { nodes: ProjectNode[] }) {
  return <div className="ws-children">{nodes.map(node => node.type === "dir" ?
    <details key={node.path}><summary><Icon name="folder" />{node.name}</summary>
      <MaterialFiles nodes={node.children ?? []} /></details> :
    <button className="ws-row" key={node.path} title={node.path}
      onClick={() => {
        if (/\.(tex|sty|cls|bib|md|txt|csv|json|ya?ml|pdf|png|jpe?g|gif|webp|svg)$/i.test(node.name)) {
          void useBuffersStore.getState().openFiles([node.path]);
        } else {
          void useProjectStore.getState().revealInExplorer(node.path);
        }
      }}>
      <Icon name="file" />{node.name}
    </button>)}</div>;
}

export function WorkspacePanel() {
  const { current, busy } = useWorkspace();
  const root = useProjectStore(s => s.root);
  const [folded, setFolded] = useState(false);
  const [hiddenArticle, setHiddenArticle] = useState<string | null>(null);
  const [materials, setMaterials] = useState<Record<string, ProjectNode[]>>({});
  if (!current) return null;
  const ws = current;
  const entries = [...ws.articles, ...(ws.materials ?? [])].sort((a,b) => base(a).localeCompare(base(b)));

  async function contextMenu(e: MouseEvent, path?: string) {
    e.preventDefault();
    if (busy) return;
    try {
      const menu = await Menu.new({ items: path ? [
        { text: ws.articles.includes(path) ? "转为素材" : "转为文章", action: () => void workspaceAction("role", path) },
        { text: "从工作区移除", action: () => void workspaceAction("remove", path) },
      ] : [
        { text: "添加文章…", action: () => void workspaceAction("add") },
        { text: "添加素材…", action: () => void workspaceAction("addMaterial") },
        { text: "关闭工作区", action: () => void workspaceAction("close") },
      ] });
      try { await menu.popup(); } finally { await menu.close(); }
    } catch (error) { notify(String(error), "err"); }
  }

  async function toggleMaterial(path: string) {
    if (materials[path]) {
      setMaterials(prev => { const next = { ...prev }; delete next[path]; return next; });
      return;
    }
    try {
      const tree = await projectApi.scanProject(path);
      setMaterials(prev => ({ ...prev, [path]: tree.nodes }));
    } catch (error) { notify(String(error), "err"); }
  }

  return <div className="ws-tree" aria-label="工作区资源管理器">
    <button className="ws-row ws-root" aria-expanded={!folded} onClick={() => setFolded(!folded)}
      title={ws.path} onContextMenu={e => void contextMenu(e)}>
      <Icon name="chev" size={12} /><Icon name="folder" />{workspaceName(ws)}
    </button>
    {!folded && <div className="ws-children">{entries.map(p => {
      const article = ws.articles.includes(p);
      const active = article && root === p;
      const expanded = article ? active && hiddenArticle !== p : !!materials[p];
      const label = article ? "文章项目" : "素材目录";
      return <Fragment key={p}>
        <button className={`ws-row ws-member ${article ? "ws-article" : "ws-material"}${active ? " is-current" : ""}`}
          aria-label={`${label} · ${base(p)}`} aria-expanded={expanded} title={`${label} · ${p}`}
          onContextMenu={e => void contextMenu(e,p)}
          onClick={() => {
            if (!article) { void toggleMaterial(p); return; }
            setHiddenArticle(expanded ? p : null);
            if (!active) void activateArticle(p);
          }}>
          <Icon name="chev" size={12} /><Icon name="folder" className="ic ws-folder" />{base(p)}
        </button>
        {expanded && (article ? <ProjectTree embedded /> : <MaterialFiles nodes={materials[p]} />)}
      </Fragment>;
    })}</div>}
  </div>;
}
