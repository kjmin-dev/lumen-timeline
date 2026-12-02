import {
  isFragment,
  parseIndexLines,
  parseManifest,
  type FragmentEntry,
  type IndexEntry,
} from "@lumen-timeline/live";
import { ClipError, buildClip } from "./clip.ts";

/** An object, or the part of it a range asked for, with the size of the whole. */
export interface StoredObject {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly size: number;
}

/**
 * Where the recorder writes and the API reads: a directory in development and
 * an R2 or S3-compatible bucket in the demo. Keys are `/`-separated paths.
 */
export interface ObjectStore {
  /** The object, or `length` bytes of it from `offset` (to its end without one), or `null`. */
  get(
    key: string,
    range?: { readonly offset: number; readonly length?: number },
  ): Promise<StoredObject | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
}

export interface LiveApiOptions {
  readonly store: ObjectStore;
  /**
   * The longest an index request may wait for entries after the one it names,
   * in milliseconds. 0, the default, answers at once, as a Worker must.
   */
  readonly maxWait?: number | undefined;
  /** Names a new clip. Defaults to a random UUID. */
  readonly clipId?: (() => string) | undefined;
}

export interface LiveApi {
  fetch(request: Request): Promise<Response>;
}

const NAME = /^[A-Za-z0-9._-]+$/;
const OBJECT = /^(media|peaks|clips)\/[A-Za-z0-9._/-]+$/;
const types: { readonly [extension: string]: string } = {
  mp4: "video/mp4",
  m4s: "video/iso.segment",
  f32: "application/octet-stream",
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });

/** Parses a single `bytes=` range against an object of `size` bytes. */
function parseRange(
  header: string | null,
  size: number,
): { offset: number; length: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, first = "", last = ""] = match;
  if (!first && !last) return "invalid";
  if (!first) {
    const length = Math.min(size, Number(last));
    return { offset: size - length, length };
  }
  const offset = Number(first);
  const end = last ? Math.min(size - 1, Number(last)) : size - 1;
  if (offset > end || offset >= size) return "invalid";
  return { offset, length: end - offset + 1 };
}

/**
 * The live timeline's HTTP side, as a fetch handler that runs in Node and in a
 * Worker alike. Under `/api/recordings/<name>/`: `manifest.json`; `index`,
 * whose `after` names the last entry the client holds and whose `wait` holds
 * the answer until a newer one exists; the media, peaks and clip objects, with
 * byte ranges; and `POST clips`, which cuts a clip at keyframes.
 */
export function createLiveApi(options: LiveApiOptions): LiveApi {
  const { store } = options;
  const maxWait = options.maxWait ?? 0;
  const clipId = options.clipId ?? (() => crypto.randomUUID());
  // Each recording's index as read so far: the bytes read and their entries.
  const indexes = new Map<string, { size: number; tail: string; entries: IndexEntry[] }>();

  // One read of a recording's index at a time: two that started from the same offset would
  // both append what they read, and the next would skip as much.
  const reading = new Map<string, Promise<IndexEntry[]>>();
  function readIndex(name: string): Promise<IndexEntry[]> {
    const previous = reading.get(name) ?? Promise.resolve([]);
    const next = previous.catch(() => []).then(() => readMore(name));
    reading.set(name, next);
    return next;
  }

  async function readMore(name: string): Promise<IndexEntry[]> {
    let cached = indexes.get(name);
    if (!cached) {
      cached = { size: 0, tail: "", entries: [] };
      indexes.set(name, cached);
    }
    const found = await store.get(name + "/index.jsonl", { offset: cached.size });
    if (found && found.bytes.length) {
      cached.size += found.bytes.length;
      const text = cached.tail + new TextDecoder().decode(found.bytes);
      const cut = text.lastIndexOf("\n") + 1;
      cached.tail = text.slice(cut);
      cached.entries.push(...parseIndexLines(text.slice(0, cut)));
    }
    return cached.entries;
  }

  async function manifestOf(name: string) {
    const found = await store.get(name + "/manifest.json");
    if (!found) return null;
    const parsed: unknown = JSON.parse(new TextDecoder().decode(found.bytes));
    return parseManifest(parsed);
  }

  async function index(name: string, url: URL): Promise<Response> {
    const after = Number(url.searchParams.get("after") ?? -1);
    const wait = Math.min(maxWait, Math.max(0, Number(url.searchParams.get("wait") ?? 0)));
    if (!Number.isSafeInteger(after) || !Number.isFinite(wait))
      return json(400, { error: "Bad query" });
    const until = Date.now() + wait;
    for (;;) {
      const entries = await readIndex(name);
      // Entries are appended in sequence order, so the newer ones are a suffix.
      let first = entries.length;
      while (first > 0 && (entries[first - 1]?.seq ?? -1) > after) first--;
      const fresh = entries.slice(first);
      if (fresh.length || Date.now() >= until)
        return json(200, { entries: fresh, last: entries.at(-1)?.seq ?? -1 });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function object(name: string, key: string, request: Request): Promise<Response> {
    const whole = await store.get(name + "/" + key, { offset: 0, length: 0 });
    if (!whole) return new Response(null, { status: 404 });
    const range = parseRange(request.headers.get("Range"), whole.size);
    if (range === "invalid")
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": "bytes */" + whole.size },
      });
    const found = await store.get(name + "/" + key, range ?? undefined);
    if (!found) return new Response(null, { status: 404 });
    const extension = key.slice(key.lastIndexOf(".") + 1);
    const headers: Record<string, string> = {
      "Content-Type": types[extension] ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Length": String(found.bytes.length),
      "Access-Control-Allow-Origin": "*",
      // A fragment never changes once written; a peaks page changes while it fills.
      "Cache-Control": extension === "f32" ? "no-store" : "public, max-age=31536000, immutable",
    };
    if (range)
      headers["Content-Range"] =
        `bytes ${range.offset}-${range.offset + range.length - 1}/${whole.size}`;
    return new Response(found.bytes, { status: range ? 206 : 200, headers });
  }

  async function clip(name: string, request: Request, url: URL): Promise<Response> {
    const body: unknown = await request.json().catch(() => null);
    const start: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "start") : undefined;
    const end: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "end") : undefined;
    if (typeof start !== "number" || typeof end !== "number")
      return json(400, { error: "Expected { start, end } in microseconds from tick zero" });
    const manifest = await manifestOf(name);
    if (!manifest) return json(404, { error: "No such recording" });
    const fragments: FragmentEntry[] = (await readIndex(name)).filter(isFragment);
    const read = async (key: string): Promise<Uint8Array> => {
      const found = await store.get(name + "/" + key);
      if (!found) throw new ClipError(410, "A fragment of the range is no longer stored");
      return found.bytes;
    };
    try {
      const cut = await buildClip(manifest, fragments, read, { start, end });
      const id = clipId();
      const key = "clips/" + id + ".mp4";
      await store.put(name + "/" + key, cut.bytes);
      return json(201, {
        id,
        key,
        url: url.pathname.replace(/clips\/?$/, "") + key,
        start: cut.start,
        end: cut.end,
        duration: cut.end - cut.start,
        fragments: cut.fragments,
        audioOffset: cut.audioOffset,
        size: cut.bytes.length,
      });
    } catch (error) {
      if (error instanceof ClipError) return json(error.status, { error: error.message });
      throw error;
    }
  }

  return {
    async fetch(request) {
      const url = new URL(request.url);
      const match = /^\/api\/recordings\/([^/]+)\/(.+)$/.exec(url.pathname);
      const name = match?.[1] ? decodeURIComponent(match[1]) : undefined;
      const rest = match?.[2];
      if (!name || !rest || !NAME.test(name)) return json(404, { error: "Not found" });
      if (request.method === "POST" && rest === "clips") return clip(name, request, url);
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, POST" } });
      if (rest === "manifest.json") {
        const manifest = await manifestOf(name);
        return manifest ? json(200, manifest) : json(404, { error: "No such recording" });
      }
      if (rest === "index") return index(name, url);
      if (OBJECT.test(rest) && !rest.includes("..")) return object(name, rest, request);
      return json(404, { error: "Not found" });
    },
  };
}
