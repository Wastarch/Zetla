import { useEffect, useMemo, useState } from "react";
import { configApi } from "@/ipc/invoke";
import type { ProjectEntry } from "@/types";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { workspacePathKey } from "./workspaceModel";

interface RecentWorkspace { path: string; lastOpened: string | null }
interface History {
  entries: RecentWorkspace[];
  record: (path: string, previousPath?: string) => void;
}

export const useRecentWorkspaces = create<History>()(persist((set) => {
  // Older installations only remembered the last workspace, without a timestamp.
  const last = localStorage.getItem("zetla.workspace.last");
  return {
    entries: last ? [{ path: last, lastOpened: null }] : [],
    record: (path, previousPath) => set(state => ({
      entries: [{ path, lastOpened: new Date().toISOString() },
        ...state.entries.filter(e => workspacePathKey(e.path) !== workspacePathKey(path) && (!previousPath || workspacePathKey(e.path) !== workspacePathKey(previousPath)))].slice(0, 40),
    })),
  };
}, { name: "zetla.workspace.history", partialize: state => ({ entries: state.entries }) }));

export type RecentEntry = ProjectEntry & { workspace?: boolean };

export function useRecentEntries(projects: ProjectEntry[], visible = true) {
  const history = useRecentWorkspaces(s => s.entries);
  const [recovered, setRecovered] = useState<[string, string | null][]>([]);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    void configApi.recentWorkspaceManifests().then(rows => {
      if (active) setRecovered(rows);
    }).catch(e => console.warn("[recent_workspace_manifests]", e));
    return () => { active = false; };
  }, [visible, projects, history]);
  return useMemo(() => {
    const unique = new Map<string, RecentWorkspace>();
    for (const entry of [...history, ...recovered.map(([path, lastOpened]) => ({ path, lastOpened }))]) {
      const key = workspacePathKey(entry.path);
      const known = unique.get(key);
      if (!known || (Date.parse(entry.lastOpened ?? "") || 0) > (Date.parse(known.lastOpened ?? "") || 0)) unique.set(key, entry);
    }
    const rows: RecentEntry[] = [...unique.values()].map(e => ({
      ...e, name: e.path.split(/[\\/]/).pop()!.replace(/\.zetla-workspace$/i, ""),
      pinned: false, archived: false, workspace: true,
    }));
    const entries: RecentEntry[] = [...rows, ...projects.filter(p => !p.archived)];
    return entries.sort((a, b) => Number(!!b.workspace) - Number(!!a.workspace) ||
      Number(b.pinned) - Number(a.pinned) || (Date.parse(b.lastOpened ?? "") || 0) - (Date.parse(a.lastOpened ?? "") || 0));
  }, [history, recovered, projects]);
}
