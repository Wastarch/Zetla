// N3 · 主题应用内核：ThemeRegistry（内置/用户同构）+ DOM 写入 + 变更/回退事件。
// 纯判定逻辑在 core/themeRegistry.ts（可被 node 单测直接 import）；本文件只做浏览器侧接线。
import { builtinThemes } from "@/styles/themes/index";
import { themeApi } from "@/ipc/invoke";
import {
  findTheme,
  isValidThemeId,
  listThemes as listFromRegistry,
  resolveActiveTheme as resolveFromRegistry,
  setBuiltinThemes,
  setUserThemes,
  type ThemeResolution,
} from "@/core/themeRegistry";
import type { EffectiveTheme } from "@/types/settings";
import type { ThemeDescriptor } from "@/types/theme";

setBuiltinThemes(builtinThemes);

/** 主题变更事件：applyTheme 每次成功后触发一次（CM6 / xterm / 其他消费者订阅） */
export const THEME_CHANGE_EVENT = "zetla:theme-change";
/** 用户主题列表变化（导入/移除/启动扫描完成）；设置页据此刷新下拉 */
export const THEMES_CHANGED_EVENT = "zetla:themes-changed";
/** 主题缺失/非法回退事件：only-once per requested id，供全局 toast 订阅 */
export const THEME_FALLBACK_EVENT = "zetla:theme-fallback";
/** 注入的主题 <style> 选择器：反复 apply 不得叠加多个节点 */
export const THEME_STYLE_SELECTOR = "style[data-zetla-theme]";

export interface ThemeChangeDetail {
  styleTheme: string;
  mode: EffectiveTheme;
}

export interface ThemeFallbackDetail {
  requested: string;
  fallbackId: string;
  reason: string;
}

let styleEl: HTMLStyleElement | null = null;
let lastFallbackRequest: string | null = null;

/** 注册表查询：内置在前，用户在后（N4 注入后自动可见） */
export function listThemes(): ThemeDescriptor[] {
  return listFromRegistry();
}

/** 内置主题 id 列表，供 Rust 端复核导入/移除时的内置冲突 */
export function builtinThemeIds(): string[] {
  return listThemes()
    .filter((t) => t.source === "builtin")
    .map((t) => t.id);
}

/**
 * N4：从 config_dir/Zetla/themes 重新扫描用户包并刷新注册表。
 * 非 Tauri 预览环境 IPC 会失败，此时保留内置主题即可，不能让主题功能整体崩掉。
 * 返回刷新后的完整列表（内置在前），并广播一次列表变化事件。
 */
export async function reloadUserThemes(): Promise<ThemeDescriptor[]> {
  let users: ThemeDescriptor[] = [];
  try {
    users = await themeApi.listUserThemes();
  } catch (e) {
    console.warn("[theme] 用户主题扫描失败，仅使用内置主题", e);
  }
  setUserThemes(users);
  window.dispatchEvent(new Event(THEMES_CHANGED_EVENT));
  return listThemes();
}

/** 兼容 N1 的按 CSS 注册入口；N4 会改用 setUserThemes(完整 descriptor) */
export function registerThemeCss(id: string, css: string): void {
  if (!isValidThemeId(id)) return;
  const others = listThemes().filter((t) => t.source === "user" && t.id !== id);
  setUserThemes([
    ...others,
    {
      schemaVersion: 1,
      id,
      name: id,
      version: "1.0.0",
      modes: ["light", "dark"],
      source: "user",
      css,
      removable: true,
    },
  ]);
}

/** 只解析 id，不写 DOM；设置页/测试可用 */
export function resolveActiveTheme(
  id: string | null | undefined,
): ThemeResolution {
  return resolveFromRegistry(id);
}

/** N1 兼容别名：只取解析后的 id */
export function resolveStyleTheme(id: string | undefined | null): string {
  return resolveActiveTheme(id).id;
}

/**
 * 应用主题：注入主题 CSS（位于 zetla.css 之后）并写双属性，最后广播一次事件。
 * 只操作 DOM 属性，不改 React 状态；设置 store 负责持久化与回退修复。
 */
export function applyTheme(
  styleTheme: string | undefined | null,
  mode: EffectiveTheme,
): string {
  const requested = typeof styleTheme === "string" ? styleTheme.trim() : "";
  const resolved = resolveActiveTheme(requested);
  const id = resolved.id;
  const root = document.documentElement;
  const css = findTheme(id)?.css ?? "";

  const changed =
    root.dataset.theme !== id ||
    root.dataset.mode !== mode ||
    styleEl?.textContent !== css;
  if (!styleEl || !styleEl.isConnected) {
    styleEl = document.createElement("style");
    styleEl.id = "zetla-theme-css";
    styleEl.dataset.zetlaTheme = "true";
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== css) styleEl.textContent = css;

  root.dataset.theme = id;
  root.dataset.mode = mode;

  // 同一个非法 id 只提示一次；用户改成别的 id 后可再次提示
  if (resolved.fallback && lastFallbackRequest !== requested) {
    lastFallbackRequest = requested;
    window.dispatchEvent(
      new CustomEvent<ThemeFallbackDetail>(THEME_FALLBACK_EVENT, {
        detail: {
          requested: resolved.fallback.requested,
          fallbackId: id,
          reason: resolved.fallback.reason,
        },
      }),
    );
  } else if (!resolved.fallback) {
    lastFallbackRequest = null;
  }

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

/** 订阅主题回退提示；返回取消订阅函数 */
export function onThemeFallback(cb: (detail: ThemeFallbackDetail) => void): () => void {
  const handler = (e: Event) => cb((e as CustomEvent<ThemeFallbackDetail>).detail);
  window.addEventListener(THEME_FALLBACK_EVENT, handler);
  return () => window.removeEventListener(THEME_FALLBACK_EVENT, handler);
}
