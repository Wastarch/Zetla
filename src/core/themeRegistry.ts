// N3 · ThemeRegistry 纯逻辑核心：不碰 DOM / store / IPC，便于纯逻辑脚本自检。
// 内置包由 src/styles/themes/index.ts（import.meta.glob）收集后 setBuiltinThemes 注入；
// 用户包由 N4 的导入命令扫描后 setUserThemes 注入。两条来源共用同一注册表。
import {
  DEFAULT_THEME_ID,
  THEME_ID_RE,
  type ThemeDescriptor,
} from "../types/theme.ts";

export type ThemeFallbackReason = "empty" | "invalid" | "missing";

export interface ThemeFallback {
  reason: ThemeFallbackReason;
  requested: string;
  resolved: string;
}

export interface ThemeResolution {
  /** 实际可用的主题 ID（永远是注册表中存在的 id） */
  id: string;
  /** 请求 id 无效/缺失时非空，供 UI 提示 */
  fallback: ThemeFallback | null;
}

interface Registry {
  builtin: ThemeDescriptor[];
  user: ThemeDescriptor[];
}

let registry: Registry = { builtin: [], user: [] };

/** 仅供纯逻辑测试复位，业务代码不要调用 */
export function resetThemeRegistry(): void {
  registry = { builtin: [], user: [] };
}

/** 内置主题：注入时过滤非法 id；相同 id 取前者，避免重复块 */
export function setBuiltinThemes(list: ThemeDescriptor[]): void {
  const seen = new Set<string>();
  const builtin = list.filter((t) => {
    if (!isValidThemeId(t.id) || seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
  registry = { builtin, user: registry.user.filter((t) => !seen.has(t.id)) };
}

/** 用户主题：与内置 id 冲突时丢弃用户包（内置优先，防注入顺序漂移） */
export function setUserThemes(list: ThemeDescriptor[]): void {
  const builtinIds = new Set(registry.builtin.map((t) => t.id));
  const seen = new Set<string>();
  const user = list.filter((t) => {
    if (!isValidThemeId(t.id) || builtinIds.has(t.id) || seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
  registry = { builtin: registry.builtin, user };
}

/** 内置在前、用户在后；调用点负责渲染顺序（同特异性下后者 CSS 注入更晚） */
export function listThemes(): ThemeDescriptor[] {
  return [...registry.builtin, ...registry.user];
}

export function findTheme(id: string): ThemeDescriptor | undefined {
  return listThemes().find((t) => t.id === id);
}

export function isValidThemeId(id: unknown): id is string {
  return typeof id === "string" && THEME_ID_RE.test(id);
}

/**
 * 解析风格主题 id：不存在/非法/空值一律回退默认并给出 reason。
 * 这是"提示 + 配置修复"的唯一判定源；DOM 写入由 applyTheme 负责。
 */
export function resolveActiveTheme(id: string | null | undefined): ThemeResolution {
  const requested = typeof id === "string" ? id.trim() : "";
  if (!requested) return fallbackResult("empty", requested);
  if (!isValidThemeId(requested)) return fallbackResult("invalid", requested);
  if (!findTheme(requested)) return fallbackResult("missing", requested);
  return { id: requested, fallback: null };
}

function fallbackResult(
  reason: ThemeFallbackReason,
  requested: string,
): ThemeResolution {
  return {
    id: DEFAULT_THEME_ID,
    fallback: { reason, requested, resolved: DEFAULT_THEME_ID },
  };
}
