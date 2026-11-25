// N3 · 内置主题包收集：新增主题只需在 src/styles/themes/ 下加一个文件夹。
// 两个 glob 必须都在本文件，供验收清单 A-N3-2 静态检查。
import type { ThemeDescriptor, ThemeManifest, ThemeMode } from "@/types/theme";

const cssModules = import.meta.glob("./*/theme.css", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

const jsonModules = import.meta.glob("./*/theme.json", {
  eager: true,
  import: "default",
}) as Record<string, ThemeManifest>;

function dirOf(path: string): string {
  return path.replace(/\/theme\.(css|json)$/, "");
}

function toModes(raw: ThemeManifest["modes"]): ThemeMode[] {
  return (raw ?? []).filter((m): m is ThemeMode => m === "light" || m === "dark");
}

/** 只登记 schemaVersion=1 且 id/name/CSS 齐全的包；其余交给 N4 的导入校验给提示。 */
export const builtinThemes: ThemeDescriptor[] = Object.entries(jsonModules)
  .filter(([, manifest]) => manifest?.schemaVersion === 1 && !!manifest.id && !!manifest.name)
  .map(([jsonPath, manifest]) => {
    const css = cssModules[`${dirOf(jsonPath)}/theme.css`] ?? "";
    return {
      schemaVersion: 1,
      id: manifest.id,
      name: manifest.name,
      author: manifest.author,
      version: manifest.version ?? "",
      modes: toModes(manifest.modes),
      source: "builtin" as const,
      css,
      removable: false,
    };
  })
  .filter((t) => t.css.length > 0);
