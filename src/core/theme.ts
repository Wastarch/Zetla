// N1 · 主题应用内核（雏形）：把「风格 ID + 亮暗模式」落到 DOM 与主题 CSS。
// 后续 N3 ThemeRegistry 通过 registerThemeCss 注入内置/导入主题，applyTheme 接口不变。
import zetlaThemeCss from "@/styles/themes/zetla/theme.css?inline";
import { DEFAULT_STYLE_THEME, type EffectiveTheme } from "@/types/settings";

/** 主题变更事件：applyTheme 每次成功后触发一次（CM6 / xterm / 其他消费者订阅） */
export const THEME_CHANGE_EVENT = "zetla:theme-change";

export interface ThemeChangeDetail {
  styleTheme: string;
  mode: EffectiveTheme;
}

/** 风格 ID 规则（与主题包校验一致；N1 只识别内置 zetla，N3 扩注册表） */
const STYLE_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const themeCss = new Map<string, string>([[DEFAULT_STYLE_THEME, zetlaThemeCss]]);
let styleEl: HTMLStyleElement | null = null;

/** N3 ThemeRegistry 用：注册主题 CSS；重复注册以最后为准 */
export function registerThemeCss(id: string, css: string): void {
  if (STYLE_ID_RE.test(id)) themeCss.set(id, css);
}

/** 剔除非法/未知 ID，回退默认风格（N3 接入用户主题后扩展已知集合） */
export function resolveStyleTheme(id: string | undefined | null): string {
  return id && STYLE_ID_RE.test(id) && themeCss.has(id) ? id : DEFAULT_STYLE_THEME;
}

/**
 * 应用主题：注入主题 CSS（位于 zetla.css 之后）并写双属性，最后广播一次事件。
 * 只操作 DOM 属性，不改 React 状态；设置 store 负责持久化。
 */
export function applyTheme(styleTheme: string | undefined | null, mode: EffectiveTheme): string {
  const id = resolveStyleTheme(styleTheme);
  const root = document.documentElement;
  const css = themeCss.get(id) ?? "";

  const changed = root.dataset.theme !== id || root.dataset.mode !== mode || styleEl?.textContent !== css;
  if (!styleEl || !styleEl.isConnected) {
    styleEl = document.createElement("style");
    styleEl.id = "zetla-theme-css";
    styleEl.dataset.zetlaTheme = "true";
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== css) styleEl.textContent = css;

  root.dataset.theme = id;
  root.dataset.mode = mode;
  // 仅在真正变化时广播一次（StrictMode 下 effect 双跑不产生重复事件/重复 CM6 重建）
  if (changed) {
    window.dispatchEvent(
      new CustomEvent<ThemeChangeDetail>(THEME_CHANGE_EVENT, {
        detail: { styleTheme: id, mode },
      }),
    );
  }
  return id;
}

/** 订阅主题变更；返回取消订阅函数 */
export function onThemeChange(cb: (detail: ThemeChangeDetail) => void): () => void {
  const handler = (e: Event) => cb((e as CustomEvent<ThemeChangeDetail>).detail);
  window.addEventListener(THEME_CHANGE_EVENT, handler);
  return () => window.removeEventListener(THEME_CHANGE_EVENT, handler);
}
