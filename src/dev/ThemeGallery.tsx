// N7 · DEV only 主题画廊：仅在 import.meta.env.DEV && ?gallery 下由 main.tsx 动态挂载。
// 生产构建常量折叠后不会生成该 chunk；本页不写设置、不改项目状态，只调用 applyTheme 预览。
// 展示 2 内置主题 × 3 模式（light/dark/auto）= 6 种组合，覆盖全部 kit 原语。
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, listThemes } from "@/core/theme";
import {
  ActivityRail,
  Button,
  DialogShell,
  MenuItem,
  Panel,
  TreeRow,
} from "@/ui/kit";
import type { EffectiveTheme } from "@/types/settings";
import "./themeGallery.css";

type GalleryMode = "light" | "dark" | "auto";
const MODES: GalleryMode[] = ["light", "dark", "auto"];

function resolveMode(mode: GalleryMode): EffectiveTheme {
  if (mode !== "auto") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function ThemeGallery() {
  const themes = listThemes().filter((t) => t.source === "builtin");
  const [themeId, setThemeId] = useState(themes[0]?.id ?? "zetla");
  const [mode, setMode] = useState<GalleryMode>("light");
  const [modalOpen, setModalOpen] = useState(false);
  const [view, setView] = useState("explorer");

  function choose(id: string, nextMode: GalleryMode) {
    setThemeId(id);
    setMode(nextMode);
    applyTheme(id, resolveMode(nextMode));
  }

  const railItems = [
    { id: "explorer", icon: "folder", label: "资源管理器", hint: "Ctrl+B 1" },
    { id: "search", icon: "search", label: "搜索", hint: "Ctrl+Shift+F" },
    { id: "math", icon: "formula", label: "公式", hint: "Ctrl+B 3" },
    { id: "references", icon: "bib", label: "引用", hint: "Ctrl+B 4" },
  ].map((it) => ({
    ...it,
    active: view === it.id,
    onSelect: () => setView(it.id),
  }));

  return (
    <div className="gallery">
      <h1>Zetla 主题画廊</h1>
      <div className="sub">
        DEV only · ?gallery · 当前：{themeId} / {mode}（2 内置主题 × 3 模式 = 6 种组合）
      </div>

      <section>
        <h2>主题 × 模式</h2>
        <div className="row">
          {themes.flatMap((t) =>
            MODES.map((m) => (
              <button
                key={`${t.id}-${m}`}
                type="button"
                className={`combo${themeId === t.id && mode === m ? " active" : ""}`}
                onClick={() => choose(t.id, m)}
              >
                {t.name}
                <span className="mode">{m}</span>
              </button>
            )),
          )}
        </div>
      </section>

      <section>
        <h2>Button · 六种变体</h2>
        <div className="row">
          <Button>默认</Button>
          <Button variant="primary">强调</Button>
          <Button variant="danger">危险</Button>
          <Button variant="ghost">幽灵</Button>
          <Button variant="icon" title="图标按钮">
            +
          </Button>
          <Button variant="mini">迷你</Button>
        </div>
      </section>

      <section>
        <h2>MenuItem · 普通 / 选中 / 禁用 / 原生禁用</h2>
        <div className="row">
          <MenuItem icon="folder" onSelect={() => undefined}>
            打开项目
          </MenuItem>
          <MenuItem icon="search" active onSelect={() => undefined}>
            选中项
          </MenuItem>
          <MenuItem disabled title="置灰但保留提示">
            置灰项
          </MenuItem>
          <MenuItem nativeDisabled shortcut="Ctrl+S">
            原生禁用
          </MenuItem>
        </div>
      </section>

      <section className="cols">
        <div>
          <h2>ActivityRail · 统一图标注册</h2>
          <div className="rail-wrap">
            <ActivityRail
              items={railItems}
              footerItems={[{
                id: "toggle",
                icon: "panel-left",
                label: "折叠侧栏",
                onSelect: () => setView(""),
              }]}
            />
            <div className="hint">当前视图：{view || "—"}</div>
          </div>
        </div>
        <div>
          <h2>TreeRow · 缩进 / 选中</h2>
          <div className="tree-sample">
            <TreeRow depth={0}>项目根目录</TreeRow>
            <TreeRow depth={1} selected>
              main.tex（选中）
            </TreeRow>
            <TreeRow depth={2}>figures/diagram.tikz</TreeRow>
          </div>
        </div>
      </section>

      <section>
        <h2>DialogShell · 入场动画</h2>
        <div className="row">
          <Button variant="primary" onClick={() => setModalOpen(true)}>
            打开模态示例
          </Button>
          <span className="hint">入场时长 = 当前主题的 --motion-duration-base</span>
        </div>
        <DialogShell
          embedded
          head={<strong>embedded 形态（设置页 Tab 同款，无遮罩）</strong>}
          footer={<Button>确定</Button>}
        >
          <div>头部 / 主体 / 底部三段结构，宽度随容器。</div>
        </DialogShell>
        {modalOpen && (
          <DialogShell
            label="画廊示例弹窗"
            head={<strong>模态示例</strong>}
            footer={<Button onClick={() => setModalOpen(false)}>关闭</Button>}
          >
            <div>只有 transform / opacity 入场，不触发重排。</div>
          </DialogShell>
        )}
      </section>

      <section>
        <h2>Panel · 凹槽与入场</h2>
        <Panel className="logpanel sample-panel">
          <div>Panel 外壳（.logpanel），光影与动画完全由主题令牌决定。</div>
        </Panel>
      </section>
    </div>
  );
}

/** 由 main.tsx 在 DEV && ?gallery 时调用；不参与正式 App 渲染树。 */
export function mountThemeGallery(el: HTMLElement) {
  createRoot(el).render(<ThemeGallery />);
}

export default ThemeGallery;
