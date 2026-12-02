// Serves the built live examples (examples/live/dist) and, when given a
// handler, the live API under /api/. Usage: node examples/live/server.mjs
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = fileURLToPath(new URL("./dist/", import.meta.url));
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

/** `api(req, res, url)` answers /api/ requests; it returns false for a path it does not know. */
export async function serve({ port = 0, api } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/") && api) {
      try {
        if ((await api(req, res, url)) !== false) return;
      } catch (error) {
        console.error("live API:", url.pathname + url.search, error);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(String(error?.stack ?? error));
        return;
      }
    }
    const path = url.pathname === "/" ? "/edge.html" : url.pathname;
    const file = normalize(dist + decodeURIComponent(path));
    if (!file.startsWith(dist) || !types[extname(file)]) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = await readFile(file);
      res.writeHead(200, {
        "Content-Type": types[extname(file)],
        "Content-Length": data.length,
        // Cross-origin isolation gives the player's audio a SharedArrayBuffer ring.
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "credentialless",
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    url: "http://127.0.0.1:" + server.address().port,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log((await serve({ port: Number(process.env.PORT ?? 4174) })).url);
}
