import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { brotliCompressSync, gzipSync, constants } from "node:zlib";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const API_TARGET = process.env.KERNEL_API ?? "http://127.0.0.1:8787";

export default defineConfig(({ command }) => {
  const environmentLabel = command === "serve" ? "开发版" : "生产版";
  return {
    root: "web",
    plugins: [
      react(),
      {
        name: "starforge-environment-title",
        transformIndexHtml(html) {
          return html.replace("__STARFORGE_PAGE_TITLE__", `星火内核 · ${environmentLabel} | STARFORGE KERNEL`);
        },
      },
      {
        name: "starforge-precompressed-chunks",
        async writeBundle() {
          if (command !== "build") return;
          const dir = join(process.cwd(), "dist", "web", "assets");
          try { await readdir(dir); } catch { return; }
          for (const name of await readdir(dir)) {
            if (!/\.(js|css)$/.test(name)) continue;
            const bytes=await readFile(join(dir,name));
            await writeFile(join(dir,`${name}.br`),brotliCompressSync(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:9}}));
            await writeFile(join(dir,`${name}.gz`),gzipSync(bytes,{level:9}));
          }
        },
      },
    ],
    server: {
      host: "127.0.0.1",
      // 固定本机工作台地址，禁止 Vite 在端口被占用时静默漂移到 5174/5229，
      // 否则书签和历史任务里的链接会表现为“系统无法访问”。
      port: 4173,
      strictPort: true,
      proxy: {
        "/api": { target: API_TARGET, changeOrigin: true },
      },
    },
    build: { outDir: "../dist/web", emptyOutDir: true },
  };
});
