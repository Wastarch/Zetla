import { defineConfig } from "vite";
// @ts-expect-error Node types are not installed for the frontend project.
import { readdirSync, readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
// @ts-expect-error Node types are not installed for the frontend project.
import { fileURLToPath, URL } from "node:url";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [
    react(),
    {
      name: "pdfjs-font-resources",
      apply: "build",
      generateBundle() {
        // PDF.js requests individual maps/fonts by their original names at runtime.
        for (const dir of ["cmaps", "standard_fonts"]) {
          const source = new URL(`./node_modules/pdfjs-dist/${dir}/`, import.meta.url);
          for (const file of readdirSync(source)) {
            this.emitFile({
              type: "asset",
              fileName: `pdfjs/${dir}/${file}`,
              source: readFileSync(new URL(file, source)),
            });
          }
        }
      },
    },
  ],

  // Tauri 在 dev/build 钩子中注入目标平台；直接运行 Vite 时回退到宿主平台。
  define: {
    __TAURI_PLATFORM__: JSON.stringify(process.env.TAURI_ENV_PLATFORM ?? process.platform),
  },

  // MuPDF.js 自身用了顶层 await，worker 必须以 ES module 输出（调用处本来就是 type:"module"）
  worker: {
    format: "es",
  },

  // 与 tsconfig paths 对齐："@/*" -> "src/*"
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
