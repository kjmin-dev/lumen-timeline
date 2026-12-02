import { mkdir, open, rename, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, normalize, sep } from "node:path";
import type { LiveApi, ObjectStore } from "./api.ts";

/** A store over a directory, as the recorder writes it in development. */
export function directoryStore(root: string): ObjectStore {
  const base = normalize(root + sep);
  const pathOf = (key: string): string => {
    const path = normalize(join(base, key));
    if (!path.startsWith(base)) throw new RangeError("A key outside the store: " + key);
    return path;
  };
  return {
    async get(key, range) {
      const path = pathOf(key);
      let size: number;
      try {
        size = (await stat(path)).size;
      } catch {
        return null;
      }
      const offset = Math.min(size, range?.offset ?? 0);
      const length = Math.max(0, Math.min(size - offset, range?.length ?? size - offset));
      const bytes = new Uint8Array(length);
      if (length) {
        const file = await open(path, "r");
        try {
          await file.read(bytes, 0, length, offset);
        } finally {
          await file.close();
        }
      }
      return { bytes, size };
    },
    async put(key, bytes) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path + ".partial", bytes);
      await rename(path + ".partial", path);
    },
  };
}

/**
 * Serves the API from a Node `http` server: answers requests under `/api/`
 * and returns `false` for any other, which the caller serves itself.
 */
export function nodeHandler(
  api: LiveApi,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
    if (!url.pathname.startsWith("/api/")) return false;
    const chunks: Uint8Array[] = [];
    if (req.method === "POST") for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (typeof value === "string") headers.set(name, value);
    const body = chunks.length ? Buffer.concat(chunks) : null;
    const response = await api.fetch(
      new Request(url, { method: req.method ?? "GET", headers, ...(body ? { body } : {}) }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(req.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
    return true;
  };
}
