// Git 工作台 · U0：仓库状态单源（zustand）。
// 背景：改造前 GitSCMView / GitBranchChip 各自拉 status/identity/branches，一次改盘会打出多个 git 进程。
// 现在 detect / status / identity / branches / refs 分槽存这里，组件只读槽位 + ensure/reload。
// 刷新口径：
//   · ensure(name)  懒加载——未加载过才拉（分节数据不预取，避免无谓子进程）
//   · reload(name)  强制重拉某一槽
//   · refresh()     重拉所有「已加载过」的槽（懒加载语义不被破坏）
//   · git:mutated   由 initGitRepoBridge() 去抖 150ms 后调 refresh()，按槽隔离失败
import { create } from "zustand";
import { bus } from "@/core/bus";
import { BusEvents } from "@/ipc/events";
import { useWorkspace } from "@/project/workspaceModel";
import { useGitWorkbenchStore } from "./gitWorkbenchStore";
import { useProjectStore } from "@/project/useProject";
import { detectGit, gitApi, gitErrorText } from "../gitClient";
import { publishGitMutation } from "../gitMutations";
import { parseBranches } from "../branchModel";
import { parseRefs, type GitRefItem } from "../refModel";
import { statusSnapshot } from "../statusModel";
import { numstatMaps, type NumstatMaps } from "./changesModel.ts";
import { parseBranchList, type GitBranchRow } from "../branchListModel.ts";
import { parseRemotes, type GitRemoteRow } from "../remoteModel.ts";
import { parseStashList, type GitStashRow } from "../stashModel.ts";
import type {
  GitBranchItem,
  GitDetect,
  GitIdentity,
  GitMutatedPayload,
  GitStatusSnapshot,
  GitSyncPreview,
} from "@/types/git";

export type GitSlotName =
  | "status"
  | "identity"
  | "branches"
  | "refs"
  | "numstat"
  | "branchList"
  | "remotes"
  | "stashes"
  | "syncPreview";

export interface GitSlot<T> {
  data: T | null;
  error: string | null;
  /** E0：Rust 结构化错误种类；"not-repo" 表示尚未初始化（中性状态） */
  errorKind: string | null;
  loading: boolean;
  /** 是否拉取过一次（懒加载判据；refresh 只重拉 loaded 的槽） */
  loaded: boolean;
}

interface SlotMap {
  status: GitSlot<GitStatusSnapshot>;
  identity: GitSlot<GitIdentity>;
  branches: GitSlot<GitBranchItem[]>;
  refs: GitSlot<GitRefItem[]>;
  /** U1：两侧 numstat 原文合并后的按路径索引（暂存 / 工作区） */
  numstat: GitSlot<NumstatMaps>;
  /** U3：分支富列表（本地 + 远程；tip/upstream/↑↓/时间/摘要） */
  branchList: GitSlot<GitBranchRow[]>;
  /** U3：远程列表（URL/默认分支/跟踪分支数） */
  remotes: GitSlot<GitRemoteRow[]>;
  /** U3：储藏列表 */
  stashes: GitSlot<GitStashRow[]>;
  /** U3：同步预检（无 upstream 时 data 仍在，upstream=null） */
  syncPreview: GitSlot<GitSyncPreview>;
}

export interface GitRepoState extends SlotMap {
  root: string | null;
  detect: GitDetect | null;
  detecting: boolean;
  /** 项目根变化时调用：清空全部槽位，避免旧仓库数据闪现 */
  setRoot: (root: string | null) => void;
  /** Git 能力探测（进程内缓存；force=重新检测） */
  runDetect: (force?: boolean) => Promise<void>;
  /** E1：初始化仓库并自动刷新状态/身份 */
  initRepo: () => Promise<void>;
  ensure: (name: GitSlotName) => Promise<void>;
  reload: (name: GitSlotName) => Promise<void>;
  refresh: () => void;
}

const SLOT_NAMES: readonly GitSlotName[] = [
  "status",
  "identity",
  "branches",
  "refs",
  "numstat",
  "branchList",
  "remotes",
  "stashes",
  "syncPreview",
];

/** 每槽请求令牌：换项目 / 连续刷新时丢弃过期回执 */
const tokens: Record<GitSlotName, number> = {
  status: 0,
  identity: 0,
  branches: 0,
  refs: 0,
  numstat: 0,
  branchList: 0,
  remotes: 0,
  stashes: 0,
  syncPreview: 0,
};

function emptySlot<T>(): GitSlot<T> {
  return { data: null, error: null, errorKind: null, loading: false, loaded: false };
}

const loaders: {
  [K in GitSlotName]: (root: string) => Promise<NonNullable<SlotMap[K]["data"]>>;
} = {
  status: async (root) => statusSnapshot(await gitApi.status(root)),
  identity: (root) => gitApi.identity(root),
  branches: async (root) => parseBranches((await gitApi.branches(root)).raw),
  refs: async (root) => parseRefs((await gitApi.refs(root)).raw),
  numstat: async (root) => {
    // 一次改盘只发两侧两个 git 进程；任一失败整槽失败，不会显示半套统计
    const [staged, worktree] = await Promise.all([
      gitApi.numstat(root, true),
      gitApi.numstat(root, false),
    ]);
    return numstatMaps(staged.raw, worktree.raw);
  },
  branchList: async (root) => parseBranchList((await gitApi.branchList(root)).raw),
  remotes: async (root) => parseRemotes(await gitApi.remotes(root)),
  stashes: async (root) => parseStashList((await gitApi.stashList(root)).raw),
  syncPreview: (root) => gitApi.syncPreview(root),
};

function patchSlot(name: GitSlotName, next: Partial<GitSlot<unknown>>): void {
  useGitRepoStore.setState(
    (s) => ({ ...s, [name]: { ...s[name], ...next } }) as unknown as GitRepoState,
  );
}

async function load(name: GitSlotName, force: boolean): Promise<void> {
  const { root, detect } = useGitRepoStore.getState();
  if (!root || !detect?.available) return;
  const cur = useGitRepoStore.getState()[name];
  if (!force && (cur.loaded || cur.loading)) return;
  const token = ++tokens[name];
  patchSlot(name, { loading: true });
  try {
    const data = await loaders[name](root);
    // 过期回执（期间换项目 / 又有新请求）直接丢弃，绝不覆盖新数据
    if (token !== tokens[name] || useGitRepoStore.getState().root !== root) return;
    patchSlot(name, { data, error: null, errorKind: null, loading: false, loaded: true });
  } catch (err) {
    if (token !== tokens[name] || useGitRepoStore.getState().root !== root) return;
    const kind = (err as { kind?: unknown } | null)?.kind;
    patchSlot(name, {
      data: null,
      error: gitErrorText(err),
      errorKind: typeof kind === "string" ? kind : null,
      loading: false,
      loaded: true,
    });
  }
}

export const useGitRepoStore = create<GitRepoState>((set, get) => ({
  root: null,
  detect: null,
  detecting: false,
  status: emptySlot<GitStatusSnapshot>(),
  identity: emptySlot<GitIdentity>(),
  branches: emptySlot<GitBranchItem[]>(),
  refs: emptySlot<GitRefItem[]>(),
  numstat: emptySlot<NumstatMaps>(),
  branchList: emptySlot<GitBranchRow[]>(),
  remotes: emptySlot<GitRemoteRow[]>(),
  stashes: emptySlot<GitStashRow[]>(),
  syncPreview: emptySlot<GitSyncPreview>(),

  setRoot: (root) => {
    if (get().root === root) return;
    for (const name of SLOT_NAMES) tokens[name]++;
    set({
      root,
      status: emptySlot<GitStatusSnapshot>(),
      identity: emptySlot<GitIdentity>(),
      branches: emptySlot<GitBranchItem[]>(),
      refs: emptySlot<GitRefItem[]>(),
      numstat: emptySlot<NumstatMaps>(),
      branchList: emptySlot<GitBranchRow[]>(),
      remotes: emptySlot<GitRemoteRow[]>(),
      stashes: emptySlot<GitStashRow[]>(),
      syncPreview: emptySlot<GitSyncPreview>(),
    });
  },

  runDetect: async (force) => {
    if (!force && get().detect) return;
    if (get().detecting) return; // 连续点击不叠加探测进程
    set({ detecting: true });
    const d = await detectGit(force);
    set({ detect: d, detecting: false });
    // 重新检测成功后必须重拉状态：否则侧栏停在「未检测到 Git」的旧错误态
    if (d.available && get().root) void load("status", true);
  },

  initRepo: async () => {
    const root = get().root;
    if (!root) return;
    const result = await gitApi.init(root);
    publishGitMutation(root, "init", result);
    await Promise.all([load("status", true), load("identity", true)]);
  },

  ensure: (name) => load(name, false),
  reload: (name) => load(name, true),

  refresh: () => {
    const s = get();
    for (const name of SLOT_NAMES) {
      if (s[name].loaded) void load(name, true);
    }
  },
}));

// ── 事件桥：全局只挂一次（GitSCMView / GitBranchChip / GitPageTab 挂载时调 initGitRepoBridge）──

const REFRESH_DEBOUNCE_MS = 150;
let bridgeStarted = false;
let refreshTimer: number | undefined;

/** 订阅项目根与 git:mutated。重复调用无副作用；监听器随应用存活（只写 store） */
export function initGitRepoBridge(): void {
  if (bridgeStarted) return;
  bridgeStarted = true;

  let candidate: string | null = null;
  let generation = 0;
  const update = () => {
    const { current, selectedArticle } = useWorkspace.getState();
    const directory = current
      ? selectedArticle ?? current.path.slice(0, Math.max(current.path.lastIndexOf("/"), current.path.lastIndexOf("\\")) + 1)
      : useProjectStore.getState().root;
    if (directory === candidate) return;
    candidate = directory;
    const version = ++generation;
    useGitRepoStore.getState().setRoot(null);
    useGitWorkbenchStore.setState({ selection: null, historyTarget: null });
    if (!directory) return;
    // Outside a repository, status and initialization operate on the selected directory.
    void gitApi.repositoryRoot(directory).catch(() => directory).then(root => {
      if (version === generation) useGitRepoStore.getState().setRoot(root);
    });
  };
  update();
  useProjectStore.subscribe((s, prev) => { if (s.root !== prev.root) update(); });
  useWorkspace.subscribe((s, prev) => {
    if (s.current !== prev.current || s.selectedArticle !== prev.selectedArticle) update();
  });

  bus.on(BusEvents.gitMutated, (raw) => {
    const payload = raw as GitMutatedPayload | undefined;
    const root = useGitRepoStore.getState().root;
    if (payload?.root && root && payload.root !== root) return;
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      refreshTimer = undefined;
      useGitRepoStore.getState().refresh();
    }, REFRESH_DEBOUNCE_MS);
  });
}
