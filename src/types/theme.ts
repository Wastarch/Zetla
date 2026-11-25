// N3 · 主题包元数据与注册表类型（与方案 v2 §3.1 的 schema v1 对齐）。

export type ThemeMode = "light" | "dark";

/** 主题包 theme.json 的最小契约；导入校验（N4）在此之上做更多检查。 */
export interface ThemeManifest {
  schemaVersion: number;
  id: string;
  name: string;
  author?: string;
  version: string;
  modes: ThemeMode[];
}

/** 运行时的统一主题描述：内置包与用户导入包同构。 */
export interface ThemeDescriptor extends ThemeManifest {
  source: "builtin" | "user";
  /** theme.css 全文，由 applyTheme 注入 <style data-zetla-theme> */
  css: string;
  removable: boolean;
}

/** N1 的 DEFAULT_STYLE_THEME 与注册表共用同一常量，避免两处漂移。 */
export const DEFAULT_THEME_ID = "zetla";

/** 主题 ID 规则：3.4 V1（与 Rust config.rs 的校验一致） */
export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
