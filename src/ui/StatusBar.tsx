// M0-6 · 全局状态栏（对齐 mockup UI.html .statusbar）
// 左：状态点 + 编译文案 + 进度条 + 流程步骤 chip（编译中，如 XeLaTeX（1/4））+ 日志；
// 右（.right 组）：行/列 · 文档语言 · 当前文件/脏 · 编码 · 换行
// 2026-11-05 精简：移除「引擎」「TeX 发行版」「设置」三个状态栏入口（仅去掉入口，功能不删）。
//   替代入口：菜单「设置 → 偏好设置」(Ctrl+,) /「设置 → 项目设置…」、「帮助 → TeX 环境检测…」、
//   以及偏好设置 → 编译设置里的引擎选择；环境自动检测与编译前预检照常运行。
// M0-13 前移：光标位置从编辑器内部状态行上提到此处
// M0-9：编译文案按钮触发编译/取消、日志按钮开合面板
// M1-14j：文档语言 chip 不再写死 LaTeX——按扩展名识别（langByExt），点击可手动切换/恢复自动
// M2：编译文案按钮右键 / 长按打开共用的流程菜单（标签栏 ▾ 同款）
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/ui/Icon";
import { InsertCtxMenu, type CtxAction } from "@/ui/InsertCtxMenu";
import { RecipeMenu } from "@/compile/RecipeMenu";
import { useCurrentRecipe } from "@/compile/recipePicker";
import { formatStepChip, stepChipTitle } from "@/compile/recipeUtils";
import { useAppStore } from "@/core/store";
import { useBuffersStore } from "@/editor/useBuffers";
import { base, extOf, useProjectStore } from "@/project/useProject";
import { cancelCompile, effectiveEngine, startCompile } from "@/compile/useCompile";
import { useSettingsStore } from "@/core/settings";
import { LANG_META, LANG_ORDER, isKnownExt, langLabel, langOf } from "@/editor/langByExt";
import { useLangOverride } from "@/editor/langOverride";
// Zotero 联动 · P0：状态栏连接灯 + 全局自检运行时（模块级单例，重复挂载无副作用）
import { startZoteroRuntime, useZoteroStore } from "@/modules/zotero/useZoteroStore";
import { startZoteroSyncRuntime } from "@/modules/zotero/zoteroRuntime";
import { formatCheckedAt, stateTone, statusLabel } from "@/modules/zotero/zoteroDiagnostics";
// Git 客户端集成 · G3：分支 chip 独立组件（仅 git 模块启用 + 有仓库时渲染）
import GitBranchChip from "@/modules/git/GitBranchChip";

const DOT_CLASS: Record<string, string> = {
  running: "run",
  ok: "ok",
  error: "err",
};

export function StatusBar() {
  const compileStatus = useAppStore((s) => s.compileStatus);
  // M2：当前 Recipe 步骤（进度条旁 XeLaTeX（1/4）），仅编译中显示
  const compileStep = useAppStore((s) => s.compileStep);
  const active = useBuffersStore((s) =>
    s.activePath ? s.buffers.find((b) => b.path === s.activePath) ?? null : null,
  );
  const cursor = useBuffersStore((s) => s.cursor);
  const logVisible = useAppStore((s) => s.logVisible);
  const toggleLog = useAppStore((s) => s.toggleLog);
  const tree = useProjectStore((s) => s.tree);
  const hasMain = !!tree?.mainFile;
  // 生效引擎仍用于流程菜单（内置流程按引擎展开），只是不再在状态栏展示
  // M1-3：设置页显式引擎覆盖项目 config（"auto" 时跟随项目）
  const engineSetting = useSettingsStore((s) => s.settings.build.engine);
  const defaultRecipe = useSettingsStore((s) => s.settings.build.defaultRecipe);
  const currentRecipe = useCurrentRecipe();
  const flowLabel = currentRecipe ?? defaultRecipe ?? "内置 latexmk（默认）";
  const activeEngine = tree ? effectiveEngine(engineSetting, tree.engine) : null;

  // Zotero 联动 · P0：StatusBar 是常驻组件，在这里启动一次全局自检运行时
  // （模块级单例，StrictMode 假卸载不会重复注册；关闭联动时不自动发请求）
  useEffect(() => {
    startZoteroRuntime();
    startZoteroSyncRuntime();
  }, []);
  const zoteroEnabled = useSettingsStore((s) => s.settings.zotero?.enabled ?? false);
  const zoteroHealth = useZoteroStore((s) => s.health);
  const zoteroChecking = useZoteroStore((s) => s.checking);
  const zoteroLastGood = useZoteroStore((s) => s.lastGoodAt);
  const zoteroLabel = statusLabel(zoteroHealth, zoteroEnabled, zoteroChecking);
  const zoteroTone =
    zoteroChecking || !zoteroEnabled || !zoteroHealth
      ? "muted"
      : stateTone(zoteroHealth.state);

  const running = compileStatus === "running";
  const statusText =
    compileStatus === "idle"
      ? "待编译"
      : compileStatus === "running"
        ? "编译中…"
        : compileStatus === "ok"
          ? "编译通过"
          : compileStatus === "error"
            ? "编译失败"
            : "已取消";
  const dirty = !!active && active.content !== active.savedContent;

  // M2：编译按钮右键 / 长按 → 打开共用的流程菜单（标签栏 ▾ 同款）；
  // 当前流程选择由 RecipeMenu 写入 localStorage，本组件只负责触发位置
  const [recipeMenu, setRecipeMenu] = useState<{ x: number; y: number } | null>(null);
  const holdTimer = useRef<number | undefined>(undefined);
  const longPressed = useRef(false);
  const clearHold = () => {
    if (holdTimer.current !== undefined) {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = undefined;
    }
  };
  const openRecipeMenu = (x: number, y: number) => setRecipeMenu({ x, y });
  useEffect(() => () => clearHold(), []);

  // M1-14j：文档语言 = 手动指定 ?? 按扩展名识别；点击 chip 切换/恢复自动
  const [langMenu, setLangMenu] = useState<{ x: number; y: number } | null>(null);
  const setLang = useLangOverride((s) => s.setLang);
  const langOverride = useLangOverride((s) => (active ? s.byPath[active.path] ?? null : null));
  const detected = active ? langOf(active.path) : "latex";
  const lang = langOverride ?? detected;
  const ext = active ? extOf(active.path) : "";
  const langTitle = active
    ? [
        langLabel(lang),
        langOverride ? "手动指定" : "按扩展名自动识别",
        ext ? `.${ext}` : "无扩展名",
        isKnownExt(active.path) ? "" : "该扩展名未收录，按纯文本渲染",
        "点击切换文档语言",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <footer className="statusbar">
      {/* 编译状态（占位） */}
      <span className="stat-ico">
        <span className={`dot ${DOT_CLASS[compileStatus] ?? ""}`} />
      </span>
      <button
        type="button"
        className="sbtn"
        disabled={!running && !hasMain}
        title={
          running
            ? `取消编译 · 当前流程：${flowLabel} · 右键/长按或标签栏 ▾ 可切换`
            : hasMain
              ? `开始编译 (Ctrl+B) · 当前流程：${flowLabel} · 右键/长按或标签栏 ▾ 可切换`
              : `未打开项目或未识别主文件 · 当前流程：${flowLabel}`
        }
        onClick={() => {
          // 长按已弹出菜单，随后的 click 不再触发普通编译
          if (longPressed.current) {
            longPressed.current = false;
            return;
          }
          void (running ? cancelCompile() : startCompile());
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          clearHold();
          openRecipeMenu(e.clientX, e.clientY);
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          longPressed.current = false;
          const rect = e.currentTarget.getBoundingClientRect();
          clearHold();
          holdTimer.current = window.setTimeout(() => {
            longPressed.current = true;
            holdTimer.current = undefined;
            openRecipeMenu(rect.left, rect.top);
          }, 480);
        }}
        onPointerUp={clearHold}
        onPointerLeave={clearHold}
        onPointerCancel={clearHold}
      >
        {statusText}
      </button>
      <div className={running ? "bar-progress on" : "bar-progress"}>
        <i />
      </div>
      {running && compileStep && (
        <span className="compile-step" title={stepChipTitle(compileStep)}>
          {formatStepChip(
            compileStep.tool,
            compileStep.index,
            compileStep.total,
            compileStep.rerun,
          )}
        </span>
      )}

      <span className="divider" />
      <button
        type="button"
        className={logVisible ? "sbtn on" : "sbtn"}
        title={logVisible ? "收起编译日志" : "打开编译日志"}
        onClick={toggleLog}
      >
        <Icon name="terminal" />
        日志
      </button>

      {/* Git 客户端集成 · G3：分支 chip（模块启用 + git 可用 + 有仓库时才渲染） */}
      <GitBranchChip />

      {/* Zotero 联动 · P0 连接灯：仅在启用时占位，点击直达设置页 */}
      {zoteroEnabled && zoteroLabel && (
        <>
          <span className="divider" />
          <button
            type="button"
            className={`sbtn zotero-lamp zotero-${zoteroTone}`}
            title={[
              zoteroLabel,
              zoteroHealth?.message ?? "",
              zoteroLastGood ? `上次连接 ${formatCheckedAt(zoteroLastGood)}（离线时沿用缓存 .bib）` : "",
              "点击打开「偏好设置 → Zotero 联动」",
            ]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => useAppStore.getState().openSettings("zotero")}
          >
            <span className="zotero-dot" />
            {zoteroLabel}
          </button>
        </>
      )}

      {/* 右侧：光标 / 语言 / 文件 / 编码 / 换行 */}
      {active && (
        <>
          <span className="divider" />
          <div className="sbtn right caret-info" title="光标位置">
            行 {cursor.line}，列 {cursor.col}
          </div>
          <button
            type="button"
            className={langOverride ? "sbtn on" : "sbtn"}
            title={langTitle}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setLangMenu({ x: r.left, y: r.top });
            }}
          >
            {langLabel(lang)}
          </button>
          <span className="divider" />
          <button
            type="button"
            className="sbtn"
            disabled
            title={active.path}
          >
            <span className="sfile">{base(active.path)}</span>
            {dirty && <span className="sdirty">● 未保存</span>}
          </button>
          <button type="button" className="sbtn" disabled title="文件编码">
            {active.encoding.toUpperCase()}
          </button>
          <button type="button" className="sbtn" disabled title="换行符">
            {active.eol === "crlf" ? "CRLF" : "LF"}
          </button>
        </>
      )}
      {/* M2：编译流程选择菜单（右键 / 长按触发；与标签栏 ▾ 共用同一组件与同一份当前流程） */}
      {recipeMenu && (
        <RecipeMenu
          x={recipeMenu.x}
          y={recipeMenu.y}
          engine={activeEngine ?? "xelatex"}
          onClose={() => setRecipeMenu(null)}
        />
      )}
      {/* M1-14j：文档语言切换菜单（复用项目树右键菜单样式；视口夹取由 InsertCtxMenu 负责） */}
      {langMenu && active && (
        <InsertCtxMenu
          x={langMenu.x}
          y={langMenu.y}
          onClose={() => setLangMenu(null)}
          actions={[
            ...LANG_ORDER.map<CtxAction>((id) => ({
              label:
                id === detected ? `${LANG_META[id].label}（自动识别）` : LANG_META[id].label,
              hint: LANG_META[id].desc,
              primary: id === lang,
              // 选中「自动识别」即清除手动覆盖，避免与扩展名冲突
              onClick: () => setLang(active.path, id === detected ? null : id),
            })),
            ...(langOverride
              ? [
                  {
                    label: "恢复自动识别",
                    hint: `清除手动指定，按 ${ext ? `.${ext}` : "扩展名"} 重新识别`,
                    onClick: () => setLang(active.path, null),
                  },
                ]
              : []),
          ]}
        />
      )}
    </footer>
  );
}

export default StatusBar;
