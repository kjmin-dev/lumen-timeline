// Builds the live examples with Vite into examples/live/dist. The packages
// resolve through their public exports to dist, so build them first:
//   npm run build && node examples/live/build.mjs
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
export const pages = ["edge", "live", "growth", "holes", "demo"];

export async function buildPages() {
  await build({
    root: here,
    base: "./",
    logLevel: "warn",
    build: {
      outDir: "dist",
      emptyOutDir: true,
      target: "es2024",
      sourcemap: true,
      chunkSizeWarningLimit: 4096,
      rollupOptions: {
        input: Object.fromEntries(pages.map((page) => [page, here + page + ".html"])),
      },
    },
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await buildPages();
